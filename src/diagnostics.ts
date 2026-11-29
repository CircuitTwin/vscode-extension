/**
 * Diagnostics / Problems panel integration for CircuitTwin validation output,
 * `ct.toml` schema checks, CAD board imports, simulation runs, and fault matrices.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as ct from './ct';

export interface DiagnosticCounts {
  errors: number;
  warnings: number;
}

export class DiagnosticsManager implements vscode.Disposable {
  private readonly collection = vscode.languages.createDiagnosticCollection('circuittwin');

  dispose(): void {
    this.collection.dispose();
  }

  clear(uri?: vscode.Uri): void {
    if (uri) {
      this.collection.delete(uri);
    } else {
      this.collection.clear();
    }
  }

  counts(): DiagnosticCounts {
    let errors = 0;
    let warnings = 0;
    this.collection.forEach((_uri, diags) => {
      for (const d of diags) {
        if (d.severity === vscode.DiagnosticSeverity.Error) {
          errors++;
        } else if (d.severity === vscode.DiagnosticSeverity.Warning) {
          warnings++;
        }
      }
    });
    return { errors, warnings };
  }

  setFileDiagnostics(filePath: string, diagnostics: vscode.Diagnostic[]): void {
    this.collection.set(vscode.Uri.file(filePath), diagnostics);
  }

  /** Map `ct board import --json` diagnostics, unmapped pins, and missing twins to Problems. */
  applyImportResult(sourcePath: string, payload: ct.Json, outDir?: string): number {
    const report = ct.object(payload, 'report') ?? payload;
    const diags: vscode.Diagnostic[] = [];

    const reportDiags = Array.isArray(report['diagnostics']) ? (report['diagnostics'] as unknown[]) : [];
    for (const raw of reportDiags) {
      if (typeof raw !== 'object' || raw === null) {
        continue;
      }
      const d = raw as ct.Json;
      const sevText = ct.string(d, 'severity').toLowerCase();
      const sev =
        sevText === 'error'
          ? vscode.DiagnosticSeverity.Error
          : sevText === 'info'
            ? vscode.DiagnosticSeverity.Information
            : vscode.DiagnosticSeverity.Warning;
      const code = ct.string(d, 'code') || 'import.diagnostic';
      const subject = ct.string(d, 'subject');
      const msg = ct.string(d, 'message');
      if (!msg) {
        continue;
      }
      const diag = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), subject ? `${subject}: ${msg}` : msg, sev);
      diag.source = 'CircuitTwin Import';
      diag.code = code;
      diags.push(diag);
    }

    const generation = Array.isArray(report['generation']) ? (report['generation'] as unknown[]) : [];
    for (const raw of generation) {
      if (typeof raw !== 'object' || raw === null) {
        continue;
      }
      const g = raw as ct.Json;
      const part = ct.string(g, 'part') || 'part';
      const detail = ct.string(g, 'detail') || 'requires twin generation';
      const diag = new vscode.Diagnostic(
        new vscode.Range(0, 0, 0, 1),
        `Needs twin for ${part}: ${detail}`,
        vscode.DiagnosticSeverity.Warning
      );
      diag.source = 'CircuitTwin Import';
      diag.code = 'import.needs-twin';
      diags.push(diag);
    }

    const unmapped = Array.isArray(report['unmappedPins']) ? (report['unmappedPins'] as unknown[]) : [];
    for (const raw of unmapped.slice(0, 30)) {
      if (typeof raw !== 'object' || raw === null) {
        continue;
      }
      const pin = raw as ct.Json;
      const refdes = ct.string(pin, 'refdes') || '?';
      const pad = ct.string(pin, 'pad') || '?';
      const net = ct.string(pin, 'net') || '?';
      const reason = ct.string(pin, 'reason') || 'pin did not map';
      const diag = new vscode.Diagnostic(
        new vscode.Range(0, 0, 0, 1),
        `Unmapped pin ${refdes}.${pad} on net ${net}: ${reason}`,
        vscode.DiagnosticSeverity.Information
      );
      diag.source = 'CircuitTwin Import';
      diag.code = 'import.unmapped-pin';
      diags.push(diag);
    }

    const mcu = ct.object(report, 'microcontroller');
    if (mcu && !ct.string(mcu, 'twinId')) {
      const reason = ct.string(mcu, 'reason') || 'No microcontroller twin found for imported design.';
      const diag = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), reason, vscode.DiagnosticSeverity.Error);
      diag.source = 'CircuitTwin Import';
      diag.code = 'import.missing-mcu';
      diags.push(diag);
    }

    const target = resolveAnchorFile(sourcePath, outDir);
    this.collection.set(vscode.Uri.file(target), diags);
    return diags.length;
  }

  /** Map `ct run --json` issues, failed assertions, and unmodelled accesses to Problems. */
  applyRunResult(anchorPath: string, result: ct.Json): number {
    const diags: vscode.Diagnostic[] = [];
    const errorText = ct.string(result, 'error');
    if (errorText) {
      const diag = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), errorText, vscode.DiagnosticSeverity.Error);
      diag.source = 'CircuitTwin Run';
      diag.code = 'run.error';
      diags.push(diag);
    }

    const assertions = Array.isArray(result['assertions']) ? (result['assertions'] as unknown[]) : [];
    for (const raw of assertions) {
      if (typeof raw !== 'object' || raw === null) {
        continue;
      }
      const a = raw as ct.Json;
      if (a['passed'] === false) {
        const msg = ct.string(a, 'message') || 'Assertion failed';
        const diag = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), msg, vscode.DiagnosticSeverity.Error);
        diag.source = 'CircuitTwin Run';
        diag.code = 'run.assertion';
        diags.push(diag);
      }
    }

    const issues = Array.isArray(result['issues']) ? (result['issues'] as unknown[]) : [];
    for (const raw of issues.slice(0, 100)) {
      if (typeof raw !== 'object' || raw === null) {
        continue;
      }
      const issue = raw as ct.Json;
      const sevText = ct.string(issue, 'severity').toLowerCase();
      const sev =
        sevText === 'error'
          ? vscode.DiagnosticSeverity.Error
          : sevText === 'info'
            ? vscode.DiagnosticSeverity.Information
            : vscode.DiagnosticSeverity.Warning;
      const code = ct.string(issue, 'code') || 'run.issue';
      const msg = ct.string(issue, 'message') || code;
      const ctx = ct.object(issue, 'context');
      const periph = ct.string(ctx, 'peripheral');
      const reg = ct.string(ctx, 'registerName');
      const prefix = [periph, reg].filter(Boolean).join('.');
      const diag = new vscode.Diagnostic(
        new vscode.Range(0, 0, 0, 1),
        prefix ? `[${prefix}] ${msg}` : msg,
        sev
      );
      diag.source = 'CircuitTwin Run';
      diag.code = code;
      diags.push(diag);
    }

    const note = ct.object(result, 'verdictNote');
    if (note && ct.string(note, 'reason')) {
      const diag = new vscode.Diagnostic(
        new vscode.Range(0, 0, 0, 1),
        ct.string(note, 'reason'),
        vscode.DiagnosticSeverity.Warning
      );
      diag.source = 'CircuitTwin Run';
      diag.code = 'run.unmodelled';
      diags.push(diag);
    }

    this.collection.set(vscode.Uri.file(anchorPath), diags);
    return diags.length;
  }

  /** Map `ct test matrix run` failures, flaky items, and SARIF findings to Problems. */
  applyMatrixResult(matrixPath: string, reportJson: ct.Json | undefined, sarifJson: ct.Json | undefined): number {
    const diags: vscode.Diagnostic[] = [];
    const text = fs.existsSync(matrixPath) ? fs.readFileSync(matrixPath, 'utf8') : '';

    if (sarifJson && Array.isArray(sarifJson['runs'])) {
      for (const rawRun of sarifJson['runs'] as unknown[]) {
        if (typeof rawRun !== 'object' || rawRun === null) {
          continue;
        }
        const runObj = rawRun as ct.Json;
        const results = Array.isArray(runObj['results']) ? (runObj['results'] as unknown[]) : [];
        for (const rawRes of results) {
          if (typeof rawRes !== 'object' || rawRes === null) {
            continue;
          }
          const r = rawRes as ct.Json;
          const level = ct.string(r, 'level').toLowerCase();
          const sev =
            level === 'error'
              ? vscode.DiagnosticSeverity.Error
              : level === 'note'
                ? vscode.DiagnosticSeverity.Information
                : vscode.DiagnosticSeverity.Warning;
          const msgObj = ct.object(r, 'message');
          const msg = ct.string(msgObj, 'text') || ct.string(r, 'ruleId') || 'Matrix failure';
          const diag = new vscode.Diagnostic(new vscode.Range(0, 0, 0, 1), msg, sev);
          diag.source = 'CircuitTwin Matrix';
          diag.code = ct.string(r, 'ruleId') || 'matrix.finding';
          diags.push(diag);
        }
      }
    }

    if (reportJson && diags.length === 0) {
      const groups = Array.isArray(reportJson['groups']) ? (reportJson['groups'] as unknown[]) : [];
      for (const rawGroup of groups) {
        if (typeof rawGroup !== 'object' || rawGroup === null) {
          continue;
        }
        const g = rawGroup as ct.Json;
        const check = ct.string(g, 'check') || ct.string(g, 'id') || 'Matrix cell failure';
        const lineIdx = findLineContaining(text, ct.string(g, 'id'));
        const diag = new vscode.Diagnostic(
          new vscode.Range(lineIdx, 0, lineIdx, 1),
          `${ct.string(g, 'id')} (${ct.string(g, 'cells')} cells): ${check}`,
          vscode.DiagnosticSeverity.Error
        );
        diag.source = 'CircuitTwin Matrix';
        diag.code = ct.string(g, 'verdict') || 'matrix.group';
        diags.push(diag);
      }

      const flaky = Array.isArray(reportJson['flaky']) ? (reportJson['flaky'] as unknown[]) : [];
      for (const rawFlaky of flaky) {
        if (typeof rawFlaky !== 'object' || rawFlaky === null) {
          continue;
        }
        const f = rawFlaky as ct.Json;
        const diag = new vscode.Diagnostic(
          new vscode.Range(0, 0, 0, 1),
          `Determinism bug (${ct.string(f, 'identity')}): non-identical cached vs recheck verdict`,
          vscode.DiagnosticSeverity.Error
        );
        diag.source = 'CircuitTwin Matrix';
        diag.code = 'matrix.determinism';
        diags.push(diag);
      }
    }

    this.collection.set(vscode.Uri.file(matrixPath), diags);
    return diags.length;
  }
}

function resolveAnchorFile(sourcePath: string, outDir?: string): string {
  try {
    if (fs.existsSync(sourcePath) && fs.statSync(sourcePath).isDirectory()) {
      const files = fs.readdirSync(sourcePath).filter((f) => /\.(kicad_sch|kicad_pcb|net|toml|json|csv)$/i.test(f));
      if (files.length > 0) {
        return path.join(sourcePath, files[0]);
      }
      if (outDir && fs.existsSync(outDir)) {
        const reports = fs.readdirSync(outDir).filter((f) => f.endsWith('.import.json'));
        if (reports.length > 0) {
          return path.join(outDir, reports[0]);
        }
      }
    }
  } catch {
    // Fall back to sourcePath
  }
  return sourcePath;
}

function findLineContaining(text: string, needle: string): number {
  if (!text || !needle) {
    return 0;
  }
  const lines = text.split(/\r?\n/);
  const idx = lines.findIndex((l) => l.includes(needle));
  return idx >= 0 ? idx : 0;
}
