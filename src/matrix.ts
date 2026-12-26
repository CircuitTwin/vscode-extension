/**
 * Fault-matrix execution (`ct test matrix run`) with Problems panel integration
 * for SARIF findings and failure groups.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as ct from './ct';
import { DiagnosticsManager } from './diagnostics';
import { StatusBarManager } from './statusBar';
import * as tomlConfig from './tomlConfig';

const MATRIX_GLOB = '**/*matrix*.{yaml,yml,json}';
/** Large matrices take long, hosted ones up to an hour; Cancel ends a run earlier. */
const MATRIX_LIMIT_MS = 65 * 60 * 1000;

let output: vscode.OutputChannel | undefined;

export async function runFaultMatrix(
  diagnostics: DiagnosticsManager,
  statusBar: StatusBarManager
): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  const cfg = tomlConfig.loadWorkspaceConfig();

  let matrixPath = cfg?.test?.matrix?.trim();
  if (matrixPath && folder && !path.isAbsolute(matrixPath)) {
    matrixPath = path.join(folder.uri.fsPath, matrixPath);
  }
  if (!matrixPath || !fs.existsSync(matrixPath)) {
    matrixPath = await pickMatrixFile(folder);
  }
  if (!matrixPath) {
    return;
  }

  const defaultMode = cfg?.run?.mode === 'cloud' ? 'cloud' : 'local';
  const mode = await vscode.window.showQuickPick(
    [
      {
        label: `Local Parallel Workers (ct test matrix run)${defaultMode === 'local' ? ' [default]' : ''}`,
        value: 'local' as const,
      },
      {
        label: `Hosted Cloud Matrix (ct test matrix run --cloud)${defaultMode === 'cloud' ? ' [default]' : ''}`,
        value: 'cloud' as const,
      },
    ],
    { placeHolder: `Execute fault matrix ${path.basename(matrixPath)}` }
  );
  if (!mode) {
    return;
  }

  const outDir = folder
    ? path.join(
        folder.uri.fsPath,
        cfg?.test?.out_dir?.trim() || '.circuittwin/results',
        path.basename(matrixPath).replace(/\.[^.]+$/, '')
      )
    : path.join(path.dirname(matrixPath), '.circuittwin-results');
  fs.mkdirSync(outDir, { recursive: true });

  const args = ['--json', 'test', 'matrix', 'run', matrixPath, '--out', outDir];
  if (mode.value === 'cloud') {
    const server =
      vscode.workspace.getConfiguration('circuittwin').get<string>('server', '').trim() ||
      cfg?.project?.server?.trim() ||
      '';
    args.push('--cloud');
    if (server) {
      args.push('--server', server);
    }
  } else if (cfg?.test?.workers) {
    args.push('--workers', String(cfg.test.workers));
  }

  const channel = (output ??= vscode.window.createOutputChannel('CircuitTwin Matrix'));
  channel.clear();
  channel.appendLine(`> ct ${args.join(' ')}`);
  channel.show(true);

  const execRes = await statusBar.during('Running fault matrix...', () =>
    vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Running fault matrix ${path.basename(matrixPath)}`,
        cancellable: true,
      },
      (_progress, token) =>
        ct.execLocal(args, {
          cwd: folder?.uri.fsPath,
          token,
          allowNonZeroJson: true,
          timeoutMs: MATRIX_LIMIT_MS,
        })
    )
  );

  if (execRes.stderr.trim()) {
    channel.appendLine(execRes.stderr.trim());
  }

  // The files in outDir may be those of an earlier run, so only what ct printed decides.
  const report = execRes.json;
  const failure = report ? ct.errorMessage(report) : `ct ended with exit code ${execRes.exitCode} and no report.`;
  if (failure) {
    channel.appendLine(`[error] ${failure}`);
    throw new ct.CtError(failure);
  }
  const sarifPath = path.join(outDir, 'report.sarif');
  const summaryPath = path.join(outDir, 'summary.md');
  const diagCount = diagnostics.applyMatrixResult(matrixPath, report, readJsonSafe(sarifPath));
  statusBar.update();
  if (fs.existsSync(summaryPath)) {
    channel.appendLine('');
    channel.appendLine(fs.readFileSync(summaryPath, 'utf8'));
  }

  const counts = ct.object(report, 'summary');
  const cells = ct.string(counts, 'cells');
  const passed = ct.string(counts, 'passed');

  if (execRes.exitCode === 0) {
    const btn = await vscode.window.showInformationMessage(
      `Fault matrix passed: ${passed}/${cells} cells passed.`,
      'Open Summary'
    );
    if (btn === 'Open Summary' && fs.existsSync(summaryPath)) {
      await vscode.window.showTextDocument(vscode.Uri.file(summaryPath));
    }
  } else {
    const btn = await vscode.window.showWarningMessage(
      `Fault matrix ${ct.string(report, 'status')}: ${passed}/${cells} cells passed (${diagCount} item(s) in Problems).`,
      'Open Summary',
      'Open SARIF'
    );
    if (btn === 'Open Summary' && fs.existsSync(summaryPath)) {
      await vscode.window.showTextDocument(vscode.Uri.file(summaryPath));
    } else if (btn === 'Open SARIF' && fs.existsSync(sarifPath)) {
      await vscode.window.showTextDocument(vscode.Uri.file(sarifPath));
    }
  }
}

async function pickMatrixFile(folder?: vscode.WorkspaceFolder): Promise<string | undefined> {
  const discovered = await vscode.workspace.findFiles(MATRIX_GLOB, '**/{node_modules,target,target-*}/**', 40);
  if (discovered.length > 0) {
    const picked = await vscode.window.showQuickPick(
      [
        ...discovered.map((u) => ({
          label: path.basename(u.fsPath),
          description: vscode.workspace.asRelativePath(u),
          fsPath: u.fsPath,
        })),
        { label: '$(file) Browse for fault-matrix YAML/JSON...', description: '', fsPath: '__browse__' },
      ],
      { placeHolder: 'Select ct.test-matrix/1 file' }
    );
    if (!picked) {
      return undefined;
    }
    if (picked.fsPath !== '__browse__') {
      return picked.fsPath;
    }
  }

  const uris = await vscode.window.showOpenDialog({
    canSelectFiles: true,
    canSelectFolders: false,
    canSelectMany: false,
    defaultUri: folder?.uri,
    filters: { 'Test Matrix': ['yaml', 'yml', 'json'] },
    openLabel: 'Run Fault Matrix',
  });
  return uris?.[0]?.fsPath;
}

function readJsonSafe(filePath: string): ct.Json | undefined {
  try {
    if (!fs.existsSync(filePath)) {
      return undefined;
    }
    const parsed: unknown = JSON.parse(fs.readFileSync(filePath, 'utf8'));
    return typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)
      ? (parsed as ct.Json)
      : undefined;
  } catch {
    return undefined;
  }
}
