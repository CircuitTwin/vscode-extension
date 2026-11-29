/**
 * Live Board View webview panel showing the active workspace board, MCU,
 * imported components/nets, latest local/hosted simulation verdict, and
 * one-click actions. Follows docs/agents/evidence.md E-4 copy rules.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as ct from './ct';
import * as tomlConfig from './tomlConfig';

export interface LastRunSummary {
  board: string;
  firmware: string;
  verdict: string;
  instructions: string;
  virtualTimeNs: string;
  mode: 'local' | 'cloud';
  consolePreview: string;
}

interface LoadedBoardDetails {
  id: string;
  name: string;
  mcuPart: string;
  sourceFile?: string;
  devices: Array<{ name: string; part: string; interface: string }>;
  wires: Array<{ from: string; to: string }>;
}

export class BoardViewManager implements vscode.Disposable {
  private panel: vscode.WebviewPanel | undefined;
  private lastRun: LastRunSummary | undefined;

  dispose(): void {
    this.panel?.dispose();
    this.panel = undefined;
  }

  recordRun(summary: LastRunSummary): void {
    this.lastRun = summary;
    if (this.panel) {
      this.render();
    }
  }

  async open(): Promise<void> {
    if (this.panel) {
      this.panel.reveal(vscode.ViewColumn.Beside);
      this.render();
      return;
    }
    this.panel = vscode.window.createWebviewPanel(
      'circuittwin.boardView',
      'CircuitTwin: Live Board View',
      vscode.ViewColumn.Beside,
      { enableScripts: true, retainContextWhenHidden: true }
    );
    this.panel.onDidDispose(() => {
      this.panel = undefined;
    });
    this.panel.webview.onDidReceiveMessage((msg: { command?: string }) => {
      switch (msg.command) {
        case 'runSimulation':
          void vscode.commands.executeCommand('circuittwin.runSimulation');
          break;
        case 'runFaultMatrix':
          void vscode.commands.executeCommand('circuittwin.runFaultMatrix');
          break;
        case 'importBoard':
          void vscode.commands.executeCommand('circuittwin.importBoard');
          break;
        case 'connectMcp':
          void vscode.commands.executeCommand('circuittwin.connectMcp');
          break;
        case 'openWebApp': {
          const settings = vscode.workspace.getConfiguration('circuittwin');
          const server =
            settings.get<string>('server', '').trim().replace(/\/+$/, '') || 'https://app.circuittwin.ai';
          const cfgBoard = settings.get<string>('board', '').trim();
          const url =
            cfgBoard && !cfgBoard.endsWith('.json')
              ? `${server}/app/boards/${encodeURIComponent(cfgBoard)}`
              : `${server}/app`;
          void vscode.env.openExternal(vscode.Uri.parse(url));
          break;
        }
        case 'refresh':
          this.render();
          break;
      }
    });
    this.render();
  }

  render(): void {
    if (!this.panel) {
      return;
    }
    const details = loadBoardDetails();
    const nonce = crypto.randomBytes(16).toString('hex');
    const cspSource = this.panel.webview.cspSource;
    const toml = tomlConfig.loadWorkspaceConfig();

    const devicesRows =
      details.devices.length > 0
        ? details.devices
            .map(
              (d) =>
                `<tr><td><code>${esc(d.name)}</code></td><td>${esc(d.part)}</td><td>${esc(d.interface)}</td></tr>`
            )
            .join('')
        : '<tr><td colspan="3" class="muted">No external devices parsed locally yet.</td></tr>';

    const wireRows =
      details.wires.length > 0
        ? details.wires
            .slice(0, 40)
            .map((w) => `<tr><td><code>${esc(w.from)}</code></td><td><code>${esc(w.to)}</code></td></tr>`)
            .join('')
        : '<tr><td colspan="2" class="muted">No local wiring table loaded. Import a KiCad/Altium design or select a workspace board.</td></tr>';

    const runBlock = this.lastRun
      ? `<div class="card">
          <h3>Latest Simulation (${esc(this.lastRun.mode)})</h3>
          <p><strong>Board:</strong> <code>${esc(this.lastRun.board)}</code> &middot; <strong>Firmware:</strong> <code>${esc(
            path.basename(this.lastRun.firmware)
          )}</code></p>
          <p><strong>Verdict:</strong> <code>${esc(this.lastRun.verdict)}</code> &middot; <strong>Instructions:</strong> ${esc(
            this.lastRun.instructions
          )} &middot; <strong>Virtual Time (ns):</strong> ${esc(this.lastRun.virtualTimeNs)}</p>
          ${this.lastRun.consolePreview ? `<pre>${esc(this.lastRun.consolePreview)}</pre>` : ''}
        </div>`
      : `<div class="card muted">No firmware simulation run yet in this window. Click <strong>Run Firmware Simulation</strong> to execute on virtual silicon.</div>`;

    this.panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>CircuitTwin Live Board View</title>
  <style>
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 16px; line-height: 1.45; }
    h1, h2, h3 { margin-top: 0; font-weight: 600; }
    .header { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 12px; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; }
    button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 12px; border-radius: 3px; cursor: pointer; font-size: 12px; }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; margin-bottom: 16px; }
    .card { border: 1px solid var(--vscode-panel-border); border-radius: 4px; padding: 12px; background: var(--vscode-sideBar-background); }
    table { width: 100%; border-collapse: collapse; font-size: 12px; }
    th, td { text-align: left; padding: 5px 6px; border-bottom: 1px solid var(--vscode-panel-border); }
    pre { background: var(--vscode-textBlockQuote-background); padding: 8px; border-radius: 3px; overflow-x: auto; font-size: 12px; }
    code { font-family: var(--vscode-editor-font-family); }
    .muted { opacity: 0.75; }
  </style>
</head>
<body>
  <div class="header">
    <div>
      <h2>${esc(details.name)}</h2>
      <div class="muted">Board ID: <code>${esc(details.id)}</code> &middot; MCU: <code>${esc(details.mcuPart)}</code>${
        details.sourceFile ? ` &middot; Source: <code>${esc(details.sourceFile)}</code>` : ''
      }</div>
    </div>
    <div class="actions">
      <button data-cmd="runSimulation">Run Firmware Simulation</button>
      <button class="secondary" data-cmd="runFaultMatrix">Run Fault Matrix</button>
      <button class="secondary" data-cmd="importBoard">Import KiCad/Altium Board</button>
      <button class="secondary" data-cmd="connectMcp">Connect MCP Server</button>
      <button class="secondary" data-cmd="openWebApp">Open in Web App</button>
      <button class="secondary" data-cmd="refresh">Refresh</button>
    </div>
  </div>

  ${runBlock}

  <div class="grid">
    <div class="card">
      <h3>Board Components (${details.devices.length})</h3>
      <table>
        <thead><tr><th>Ref / Instance</th><th>Part</th><th>Interface</th></tr></thead>
        <tbody>${devicesRows}</tbody>
      </table>
    </div>
    <div class="card">
      <h3>Connected Wires / Nets (${details.wires.length})</h3>
      <table>
        <thead><tr><th>From</th><th>To</th></tr></thead>
        <tbody>${wireRows}</tbody>
      </table>
    </div>
  </div>

  <div class="card">
    <h3>Workspace Config (${toml ? esc(path.basename(toml.filePath)) : 'settings'})</h3>
    <p class="muted">${
      toml
        ? `Target MCU: <code>${esc(toml.project?.target_mcu || details.mcuPart)}</code> &middot; Mode: <code>${esc(
            toml.run?.mode || 'local'
          )}</code> &middot; Budget: <code>${esc(String(toml.run?.max_ms ?? 1000))} ms</code>`
        : 'No ct.toml detected in workspace root; using VS Code circuittwin.* workspace settings.'
    }</p>
  </div>

  <script nonce="${nonce}">
    const vscode = acquireVsCodeApi();
    for (const btn of document.querySelectorAll('button[data-cmd]')) {
      btn.addEventListener('click', () => {
        vscode.postMessage({ command: btn.getAttribute('data-cmd') });
      });
    }
  </script>
</body>
</html>`;
  }
}

function loadBoardDetails(): LoadedBoardDetails {
  const settings = vscode.workspace.getConfiguration('circuittwin');
  const toml = tomlConfig.loadWorkspaceConfig();
  const folder = vscode.workspace.workspaceFolders?.[0];
  const configured = settings.get<string>('board', '').trim() || toml?.board?.id || toml?.project?.board || '';

  let boardJsonPath: string | undefined;
  if (configured.endsWith('.json') && fs.existsSync(configured)) {
    boardJsonPath = configured;
  } else if (toml?.board?.path && folder) {
    const candidate = path.isAbsolute(toml.board.path) ? toml.board.path : path.join(folder.uri.fsPath, toml.board.path);
    if (fs.existsSync(candidate)) {
      boardJsonPath = candidate;
    }
  } else if (folder) {
    const boardsDir = path.join(folder.uri.fsPath, toml?.board?.import_out?.trim() || '.circuittwin/boards');
    if (fs.existsSync(boardsDir)) {
      const files = fs.readdirSync(boardsDir).filter((f) => f.endsWith('.board.json')).sort();
      if (files.length > 0) {
        boardJsonPath = path.join(boardsDir, files[0]);
      }
    }
  }

  if (boardJsonPath) {
    try {
      const doc = JSON.parse(fs.readFileSync(boardJsonPath, 'utf8')) as ct.Json;
      const mcuObj = ct.object(doc, 'mcu');
      const rawDevices = Array.isArray(doc['devices']) ? (doc['devices'] as unknown[]) : [];
      const devices = rawDevices
        .filter((d): d is ct.Json => typeof d === 'object' && d !== null && !Array.isArray(d))
        .map((d) => ({
          name: ct.string(d, 'name') || ct.string(d, 'instance') || '?',
          part: ct.string(d, 'part') || ct.string(d, 'twinId') || '?',
          interface: describeAttachments(d['attachments']),
        }));
      const rawWires = Array.isArray(doc['wires']) ? (doc['wires'] as unknown[]) : [];
      const wires = rawWires
        .filter((w): w is ct.Json => typeof w === 'object' && w !== null && !Array.isArray(w))
        .map((w) => ({
          from: ct.string(w, 'from') || ct.string(w, 'a') || '?',
          to: ct.string(w, 'to') || ct.string(w, 'b') || '?',
        }));
      return {
        id: ct.string(doc, 'id') || configured || path.basename(boardJsonPath, '.board.json'),
        name: ct.string(doc, 'name') || ct.string(doc, 'id') || 'Imported Board',
        mcuPart: ct.string(mcuObj, 'part') || toml?.project?.target_mcu || 'unknown',
        sourceFile: folder ? path.relative(folder.uri.fsPath, boardJsonPath) : boardJsonPath,
        devices,
        wires,
      };
    } catch {
      // Fall back to configured summary below.
    }
  }

  return {
    id: configured || 'unselected',
    name: configured ? `Board ${configured}` : 'No Workspace Board Selected',
    mcuPart: toml?.project?.target_mcu || 'select a board or import CAD',
    devices: [],
    wires: [],
  };
}

function describeAttachments(raw: unknown): string {
  if (!Array.isArray(raw) || raw.length === 0) {
    return '-';
  }
  return raw
    .filter((a): a is ct.Json => typeof a === 'object' && a !== null)
    .map((a) => ct.string(a, 'kind') || ct.string(a, 'bus') || 'bus')
    .join(', ');
}

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
