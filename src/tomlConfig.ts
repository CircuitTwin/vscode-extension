/**
 * Lightweight `ct.toml` parser, schema validator, and editor IntelliSense provider.
 * Implements schema validation directly against the bundled `schemas/ct.toml.schema.json`
 * contract so users get instant Problems diagnostics and completions without third-party
 * TOML extensions.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';

export interface CtTomlConfig {
  filePath: string;
  project?: { name?: string; board?: string; target_mcu?: string; server?: string };
  board?: { id?: string; path?: string; cad_source?: string; import_out?: string };
  firmware?: { elf?: string; build_task?: string };
  run?: {
    mode?: 'local' | 'cloud';
    max_ms?: number;
    timing?: 'functional' | 'cycle-approximate';
    unmodelled?: 'allow' | 'behavioural' | 'strict';
    vcd?: string;
    trace?: string;
    errata?: string;
  };
  test?: { suite?: string; matrix?: string; out_dir?: string; workers?: number };
  mcp?: { server_name?: string; allow_cloud?: boolean };
}

type SchemaFieldSpec = {
  type: 'string' | 'integer' | 'boolean';
  enumValues?: readonly string[];
  min?: number;
  max?: number;
  uri?: boolean;
  description: string;
};

const SCHEMA_SECTIONS: Record<string, Record<string, SchemaFieldSpec>> = {
  project: {
    name: { type: 'string', description: 'Human-readable firmware project name.' },
    board: { type: 'string', description: 'Default built-in or imported CircuitTwin board ID.' },
    target_mcu: { type: 'string', description: 'Target MCU part number (e.g. STM32F767ZI, RP2040).' },
    server: { type: 'string', uri: true, description: 'CircuitTwin server URL (https://app.circuittwin.ai).' },
  },
  board: {
    id: { type: 'string', description: 'CircuitTwin board identifier.' },
    path: { type: 'string', description: 'Path to a ct.board/1 JSON document relative to ct.toml.' },
    cad_source: { type: 'string', description: 'Path to KiCad/Altium/ODB++/IPC-2581 board file or folder.' },
    import_out: { type: 'string', description: 'Output directory for imported board documents.' },
  },
  firmware: {
    elf: { type: 'string', description: 'Path to compiled firmware ELF/HEX image.' },
    build_task: { type: 'string', description: 'VS Code task label run before simulation.' },
  },
  run: {
    mode: { type: 'string', enumValues: ['local', 'cloud'], description: 'Execution backend: local or cloud.' },
    max_ms: { type: 'integer', min: 1, max: 600000, description: 'Virtual time budget in milliseconds (1..600000).' },
    timing: { type: 'string', enumValues: ['functional', 'cycle-approximate'], description: 'CPU timing model.' },
    unmodelled: {
      type: 'string',
      enumValues: ['allow', 'behavioural', 'strict'],
      description: 'Policy for unmodelled peripheral accesses.',
    },
    vcd: { type: 'string', description: 'Optional VCD waveform output path.' },
    trace: { type: 'string', description: 'Optional instruction trace output path.' },
    errata: { type: 'string', description: 'Errata toggle: off, rev:<label>, or ids:<id>,...' },
  },
  test: {
    suite: { type: 'string', description: 'Default ct.test-suite/1 YAML/JSON file.' },
    matrix: { type: 'string', description: 'Default ct.test-matrix/1 fault-matrix YAML/JSON file.' },
    out_dir: { type: 'string', description: 'Output directory for JUnit, SARIF, JSON, and Markdown reports.' },
    workers: { type: 'integer', min: 1, max: 256, description: 'Local parallel worker threads.' },
  },
  mcp: {
    server_name: { type: 'string', description: 'MCP entry name in .vscode/mcp.json or .cursor/mcp.json.' },
    allow_cloud: { type: 'boolean', description: 'Enable hosted cloud MCP tools beside local tools.' },
  },
};

interface ParsedValue {
  kind: 'string' | 'integer' | 'boolean' | 'invalid';
  value: string | number | boolean;
  error?: string;
}

function stripComment(line: string): string {
  let inSingle = false;
  let inDouble = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (ch === "'" && !inDouble) {
      inSingle = !inSingle;
    } else if (ch === '"' && !inSingle) {
      let backslashes = 0;
      for (let k = i - 1; k >= 0 && line[k] === '\\'; k--) {
        backslashes++;
      }
      if (backslashes % 2 === 0) {
        inDouble = !inDouble;
      }
    } else if (ch === '#' && !inSingle && !inDouble) {
      return line.slice(0, i);
    }
  }
  return line;
}

function parseScalar(raw: string): ParsedValue {
  const s = raw.trim();
  if ((s.startsWith('"') && s.endsWith('"')) || (s.startsWith("'") && s.endsWith("'"))) {
    return { kind: 'string', value: s.slice(1, -1) };
  }
  if (s === 'true' || s === 'false') {
    return { kind: 'boolean', value: s === 'true' };
  }
  if (/^[+-]?\d+$/.test(s)) {
    const n = Number(s);
    if (!Number.isSafeInteger(n)) {
      return { kind: 'invalid', value: s, error: `Integer out of range: ${s}` };
    }
    return { kind: 'integer', value: n };
  }
  return { kind: 'invalid', value: s, error: `Expected quoted string, integer, or boolean; found "${s}"` };
}

export function validateAndParseToml(
  text: string,
  filePath: string
): { config: CtTomlConfig; diagnostics: vscode.Diagnostic[] } {
  const diagnostics: vscode.Diagnostic[] = [];
  const root: Record<string, Record<string, unknown>> = {};
  let currentSection = '';
  const lines = text.split(/\r?\n/);

  for (let idx = 0; idx < lines.length; idx++) {
    const cleaned = stripComment(lines[idx]).trim();
    if (!cleaned) {
      continue;
    }
    if (cleaned.startsWith('[')) {
      const match = /^\[([A-Za-z0-9_]+)\]$/.exec(cleaned);
      if (!match) {
        const d = new vscode.Diagnostic(
          new vscode.Range(idx, 0, idx, lines[idx].length),
          `Invalid section header "${cleaned}". Expected [section].`,
          vscode.DiagnosticSeverity.Error
        );
        d.source = 'CircuitTwin ct.toml';
        diagnostics.push(d);
        continue;
      }
      currentSection = match[1];
      if (!SCHEMA_SECTIONS[currentSection]) {
        const d = new vscode.Diagnostic(
          new vscode.Range(idx, 0, idx, lines[idx].length),
          `Unknown ct.toml section [${currentSection}]. Allowed sections: ${Object.keys(SCHEMA_SECTIONS).join(', ')}.`,
          vscode.DiagnosticSeverity.Warning
        );
        d.source = 'CircuitTwin ct.toml';
        d.code = 'ct-toml.unknown-section';
        diagnostics.push(d);
      } else {
        root[currentSection] = root[currentSection] ?? {};
      }
      continue;
    }

    const eq = cleaned.indexOf('=');
    if (eq <= 0) {
      const d = new vscode.Diagnostic(
        new vscode.Range(idx, 0, idx, lines[idx].length),
        'Expected key = value inside a [section].',
        vscode.DiagnosticSeverity.Error
      );
      d.source = 'CircuitTwin ct.toml';
      diagnostics.push(d);
      continue;
    }

    const key = cleaned.slice(0, eq).trim();
    const rawVal = cleaned.slice(eq + 1).trim();
    if (!currentSection) {
      const d = new vscode.Diagnostic(
        new vscode.Range(idx, 0, idx, lines[idx].length),
        `Key "${key}" must appear inside a [section] (e.g. [project] or [run]).`,
        vscode.DiagnosticSeverity.Error
      );
      d.source = 'CircuitTwin ct.toml';
      diagnostics.push(d);
      continue;
    }

    const parsed = parseScalar(rawVal);
    if (parsed.kind === 'invalid') {
      const d = new vscode.Diagnostic(
        new vscode.Range(idx, 0, idx, lines[idx].length),
        parsed.error ?? `Invalid TOML value for ${currentSection}.${key}`,
        vscode.DiagnosticSeverity.Error
      );
      d.source = 'CircuitTwin ct.toml';
      diagnostics.push(d);
      continue;
    }

    const sectionSpec = SCHEMA_SECTIONS[currentSection];
    if (!sectionSpec) {
      continue;
    }
    const spec = sectionSpec[key];
    if (!spec) {
      const d = new vscode.Diagnostic(
        new vscode.Range(idx, 0, idx, lines[idx].length),
        `Unknown key "${key}" in [${currentSection}]. Valid keys: ${Object.keys(sectionSpec).join(', ')}.`,
        vscode.DiagnosticSeverity.Warning
      );
      d.source = 'CircuitTwin ct.toml';
      d.code = 'ct-toml.unknown-key';
      diagnostics.push(d);
      continue;
    }

    if (parsed.kind !== spec.type) {
      const d = new vscode.Diagnostic(
        new vscode.Range(idx, 0, idx, lines[idx].length),
        `${currentSection}.${key} expects ${spec.type}, got ${parsed.kind}.`,
        vscode.DiagnosticSeverity.Error
      );
      d.source = 'CircuitTwin ct.toml';
      diagnostics.push(d);
      continue;
    }

    if (spec.enumValues && !spec.enumValues.includes(String(parsed.value))) {
      const d = new vscode.Diagnostic(
        new vscode.Range(idx, 0, idx, lines[idx].length),
        `${currentSection}.${key} must be one of: ${spec.enumValues.join(', ')}.`,
        vscode.DiagnosticSeverity.Error
      );
      d.source = 'CircuitTwin ct.toml';
      diagnostics.push(continueVal(d));
      continue;
    }

    if (spec.type === 'integer') {
      const num = parsed.value as number;
      if ((spec.min !== undefined && num < spec.min) || (spec.max !== undefined && num > spec.max)) {
        const d = new vscode.Diagnostic(
          new vscode.Range(idx, 0, idx, lines[idx].length),
          `${currentSection}.${key} (${num}) must be between ${spec.min ?? '-inf'} and ${spec.max ?? '+inf'}.`,
          vscode.DiagnosticSeverity.Error
        );
        d.source = 'CircuitTwin ct.toml';
        diagnostics.push(d);
        continue;
      }
    }

    if (spec.uri && !/^https?:\/\/\S+$/.test(String(parsed.value))) {
      const d = new vscode.Diagnostic(
        new vscode.Range(idx, 0, idx, lines[idx].length),
        `${currentSection}.${key} must be an http:// or https:// URL.`,
        vscode.DiagnosticSeverity.Error
      );
      d.source = 'CircuitTwin ct.toml';
      diagnostics.push(d);
      continue;
    }

    root[currentSection][key] = parsed.value;
  }

  return {
    config: { filePath, ...(root as Omit<CtTomlConfig, 'filePath'>) },
    diagnostics,
  };
}

function continueVal(d: vscode.Diagnostic): vscode.Diagnostic {
  return d;
}

/** Load workspace `ct.toml` if present in the first workspace folder. */
export function loadWorkspaceConfig(): CtTomlConfig | undefined {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    return undefined;
  }
  const tomlPath = path.join(folder.uri.fsPath, 'ct.toml');
  if (!fs.existsSync(tomlPath)) {
    return undefined;
  }
  try {
    const raw = fs.readFileSync(tomlPath, 'utf8');
    return validateAndParseToml(raw, tomlPath).config;
  } catch {
    return undefined;
  }
}

/** Register live validation, completions, and hover tooltips for `ct.toml` files. */
export function registerTomlSupport(validateDoc: (doc: vscode.TextDocument) => void): vscode.Disposable {
  const selector: vscode.DocumentSelector = { pattern: '**/ct.toml' };

  const completion = vscode.languages.registerCompletionItemProvider(selector, {
    provideCompletionItems(doc, position) {
      const before = doc.lineAt(position.line).text.slice(0, position.character).trim();
      const items: vscode.CompletionItem[] = [];
      if (before.startsWith('[') || before === '') {
        for (const sec of Object.keys(SCHEMA_SECTIONS)) {
          const item = new vscode.CompletionItem(`[${sec}]`, vscode.CompletionItemKind.Module);
          item.insertText = before.startsWith('[') ? `${sec}]` : `[${sec}]`;
          items.push(item);
        }
      }
      // Find active section above cursor.
      let sec = '';
      for (let i = position.line; i >= 0; i--) {
        const m = /^\s*\[([A-Za-z0-9_]+)\]\s*$/.exec(doc.lineAt(i).text);
        if (m) {
          sec = m[1];
          break;
        }
      }
      const specMap = SCHEMA_SECTIONS[sec];
      if (specMap) {
        for (const [k, spec] of Object.entries(specMap)) {
          const item = new vscode.CompletionItem(k, vscode.CompletionItemKind.Property);
          item.detail = `${sec}.${k} (${spec.type})`;
          item.documentation = spec.description;
          item.insertText = spec.type === 'string' ? `${k} = ""` : `${k} = `;
          items.push(item);
        }
      }
      return items;
    },
  });

  const hover = vscode.languages.registerHoverProvider(selector, {
    provideHover(doc, position) {
      const range = doc.getWordRangeAtPosition(position, /[A-Za-z0-9_]+/);
      if (!range) {
        return undefined;
      }
      const word = doc.getText(range);
      let sec = '';
      for (let i = position.line; i >= 0; i--) {
        const m = /^\s*\[([A-Za-z0-9_]+)\]\s*$/.exec(doc.lineAt(i).text);
        if (m) {
          sec = m[1];
          break;
        }
      }
      const field = SCHEMA_SECTIONS[sec]?.[word];
      if (field) {
        return new vscode.Hover(`**${sec}.${word}** (\`${field.type}\`)\n\n${field.description}`);
      }
      if (SCHEMA_SECTIONS[word]) {
        return new vscode.Hover(`**[${word}]** — CircuitTwin configuration section`);
      }
      return undefined;
    },
  });

  for (const doc of vscode.workspace.textDocuments) {
    if (path.basename(doc.uri.fsPath) === 'ct.toml') {
      validateDoc(doc);
    }
  }

  return vscode.Disposable.from(
    completion,
    hover,
    vscode.workspace.onDidOpenTextDocument((doc) => {
      if (path.basename(doc.uri.fsPath) === 'ct.toml') {
        validateDoc(doc);
      }
    }),
    vscode.workspace.onDidChangeTextDocument((e) => {
      if (path.basename(e.document.uri.fsPath) === 'ct.toml') {
        validateDoc(e.document);
      }
    }),
    vscode.workspace.onDidSaveTextDocument((doc) => {
      if (path.basename(doc.uri.fsPath) === 'ct.toml') {
        validateDoc(doc);
      }
    })
  );
}
