/**
 * Live Board View webview panel showing the active workspace board, MCU,
 * imported components/nets, latest local/hosted simulation verdict, and
 * one-click actions. Follows docs/agents/evidence.md E-4 copy rules.
 */
import * as crypto from 'crypto';
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as boards from './boards';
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
  vcdPath?: string;
  runUrl?: string;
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
    const resourceRoots: vscode.Uri[] = (vscode.workspace.workspaceFolders ?? []).map((f) => f.uri);
    this.panel = vscode.window.createWebviewPanel(
      'circuittwin.boardView',
      'CircuitTwin: Live Board View',
      vscode.ViewColumn.Beside,
      {
        enableScripts: true,
        retainContextWhenHidden: true,
        ...(resourceRoots.length > 0 ? { localResourceRoots: resourceRoots } : {}),
      }
    );
    this.panel.onDidDispose(() => {
      this.panel = undefined;
    });
    this.panel.webview.onDidReceiveMessage((msg: { command?: string; path?: string; url?: string }) => {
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
        case 'openVcd': {
          if (msg.path && fs.existsSync(msg.path)) {
            void vscode.commands.executeCommand('vscode.open', vscode.Uri.file(msg.path));
          } else {
            void vscode.window.showWarningMessage('CircuitTwin: VCD waveform file no longer exists on disk.');
          }
          break;
        }
        case 'openRunUrl': {
          if (msg.url && /^https?:\/\//.test(msg.url)) {
            void vscode.env.openExternal(vscode.Uri.parse(msg.url));
          }
          break;
        }
        case 'openWebApp':
          void openWebApp();
          break;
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
    const webview = this.panel.webview;

    const framePaths = discoverFramebuffers();
    const vcdPaths = discoverVcds(this.lastRun);
    const cacheBust = Date.now();

    const frameCards =
      framePaths.length > 0
        ? framePaths
            .map((fp) => {
              const uri = webview.asWebviewUri(vscode.Uri.file(fp)).toString();
              const label = relativeLabel(fp);
              const written = new Date(safeMtime(fp)).toLocaleString();
              return `<figure class="frame-item">
                <figcaption><code>${esc(label)}</code> &middot; ${esc(written)}</figcaption>
                <div class="frame-viewport"><img class="fb-img" src="${esc(uri)}?t=${cacheBust}" alt="${esc(label)}" /></div>
              </figure>`;
            })
            .join('')
        : '<p class="muted">No captured framebuffer PNGs found yet (looked in <code>.circuittwin/frames</code>, <code>.circuittwin/results</code>, and workspace root).</p>';

    const vcdLinks = vcdPaths
      .map(
        (vp) =>
          `<button class="secondary" data-cmd="openVcd" data-path="${esc(vp)}">Open VCD: ${esc(relativeLabel(vp))}</button>`
      )
      .join('');

    const runUrlButton = this.lastRun?.runUrl
      ? `<button class="secondary" data-cmd="openRunUrl" data-url="${esc(this.lastRun.runUrl)}">Open Hosted Run</button>`
      : '';

    const artifactsBlock =
      vcdLinks || runUrlButton
        ? `<div class="card" style="margin-bottom: 14px;">
            <h3>Waveforms &amp; Hosted Links</h3>
            <div class="actions">${runUrlButton}${vcdLinks}</div>
          </div>`
        : '';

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
      ? `<div class="card" style="margin-bottom: 14px;">
          <h3>Latest Simulation (${esc(this.lastRun.mode)})</h3>
          <p><strong>Board:</strong> <code>${esc(boards.displayName(this.lastRun.board))}</code> &middot; <strong>Firmware:</strong> <code>${esc(
            path.basename(this.lastRun.firmware)
          )}</code></p>
          <p><strong>Verdict:</strong> <code>${esc(this.lastRun.verdict)}</code> &middot; <strong>Instructions:</strong> ${esc(
            this.lastRun.instructions
          )} &middot; <strong>Virtual Time (ns):</strong> ${esc(this.lastRun.virtualTimeNs)}</p>
          ${this.lastRun.consolePreview ? `<pre>${esc(this.lastRun.consolePreview)}</pre>` : ''}
        </div>`
      : `<div class="card muted" style="margin-bottom: 14px;">No firmware simulation run yet in this window. Click <strong>Run Firmware Simulation</strong> to execute on virtual silicon.</div>`;

    this.panel.webview.html = `<!DOCTYPE html>
<html lang="en">
<head>
  <meta charset="UTF-8" />
  <meta http-equiv="Content-Security-Policy" content="default-src 'none'; img-src ${cspSource} data:; style-src ${cspSource} 'unsafe-inline'; script-src 'nonce-${nonce}';" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>CircuitTwin Live Board View</title>
  <style>
    body { font-family: var(--vscode-font-family); color: var(--vscode-foreground); background: var(--vscode-editor-background); padding: 16px; line-height: 1.45; }
    h1, h2, h3 { margin-top: 0; font-weight: 600; }
    .header { display: flex; justify-content: space-between; align-items: center; gap: 12px; flex-wrap: wrap; margin-bottom: 16px; border-bottom: 1px solid var(--vscode-panel-border); padding-bottom: 12px; }
    .actions { display: flex; gap: 8px; flex-wrap: wrap; align-items: center; }
    button { background: var(--vscode-button-background); color: var(--vscode-button-foreground); border: none; padding: 6px 12px; border-radius: 3px; cursor: pointer; font-size: 12px; }
    button:hover { background: var(--vscode-button-hoverBackground); }
    button.secondary { background: var(--vscode-button-secondaryBackground); color: var(--vscode-button-secondaryForeground); }
    .grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(280px, 1fr)); gap: 14px; margin-bottom: 16px; }
    .card { border: 1px solid var(--vscode-panel-border); border-radius: 4px; padding: 12px; background: var(--vscode-sideBar-background); }
    .card-head { display: flex; justify-content: space-between; align-items: center; gap: 8px; flex-wrap: wrap; margin-bottom: 8px; }
    .frame-grid { display: grid; grid-template-columns: repeat(auto-fit, minmax(220px, 1fr)); gap: 12px; }
    .frame-item { margin: 0; border: 1px solid var(--vscode-panel-border); border-radius: 4px; padding: 8px; background: var(--vscode-editor-background); }
    .frame-item figcaption { font-size: 11px; margin-bottom: 6px; opacity: 0.85; word-break: break-all; }
    .frame-viewport { overflow: auto; max-height: 360px; text-align: center; background: #0b0f14; padding: 6px; border-radius: 3px; }
    .fb-img { image-rendering: pixelated; max-width: 100%; transform-origin: top center; transition: transform 0.1s ease-out; }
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
      <div class="muted">Board ID: <code>${esc(details.id)}</code>${
        details.mcuPart ? ` &middot; MCU: <code>${esc(details.mcuPart)}</code>` : ''
      }${details.sourceFile ? ` &middot; Source: <code>${esc(details.sourceFile)}</code>` : ''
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
  ${artifactsBlock}

  <div class="card" style="margin-bottom: 14px;">
    <div class="card-head">
      <h3 style="margin: 0;">Framebuffer Previews (${framePaths.length})</h3>
      <div class="actions">
        <button class="secondary" id="zoom-out" title="Zoom out">-</button>
        <span id="zoom-label" class="muted" style="font-size: 12px;">100%</span>
        <button class="secondary" id="zoom-in" title="Zoom in">+</button>
        <button class="secondary" id="zoom-reset" title="Reset zoom">Reset</button>
        <button class="secondary" data-cmd="refresh">Refresh Frames</button>
      </div>
    </div>
    <div class="frame-grid">${frameCards}</div>
  </div>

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
        vscode.postMessage({
          command: btn.getAttribute('data-cmd'),
          path: btn.getAttribute('data-path') || undefined,
          url: btn.getAttribute('data-url') || undefined,
        });
      });
    }
    let zoom = 1;
    const zoomLabel = document.getElementById('zoom-label');
    const applyZoom = () => {
      if (zoomLabel) zoomLabel.textContent = Math.round(zoom * 100) + '%';
      for (const img of document.querySelectorAll('.fb-img')) {
        img.style.transform = 'scale(' + zoom + ')';
      }
    };
    document.getElementById('zoom-in')?.addEventListener('click', () => { zoom = Math.min(4, +(zoom + 0.5).toFixed(1)); applyZoom(); });
    document.getElementById('zoom-out')?.addEventListener('click', () => { zoom = Math.max(0.5, +(zoom - 0.5).toFixed(1)); applyZoom(); });
    document.getElementById('zoom-reset')?.addEventListener('click', () => { zoom = 1; applyZoom(); });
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
    const files = fs.existsSync(boardsDir) ? fs.readdirSync(boardsDir).sort() : [];
    const file = files.find((f) => (configured ? f === `${configured}.board.json` : f.endsWith('.board.json')));
    boardJsonPath = file && path.join(boardsDir, file);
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
        mcuPart: ct.string(mcuObj, 'part') || toml?.project?.target_mcu || '',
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
    name: configured ? boards.displayName(configured) : 'No Workspace Board Selected',
    mcuPart: toml?.project?.target_mcu || (configured ? '' : 'select a board or import CAD'),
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

/** Open the workspace's board, or the start page, in the web app of the signed-in server. */
async function openWebApp(): Promise<void> {
  const server = await ct.serverUrl();
  const board = vscode.workspace.getConfiguration('circuittwin').get<string>('board', '').trim();
  const page = board && !board.endsWith('.json') ? `/app/boards/${encodeURIComponent(board)}` : '/app';
  await vscode.env.openExternal(vscode.Uri.parse(`${server}${page}`));
}

function discoverFramebuffers(): string[] {
  const found = new Set<string>();
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder) {
    const dirs = [
      path.join(folder.uri.fsPath, '.circuittwin', 'frames'),
      path.join(folder.uri.fsPath, '.circuittwin', 'results'),
      folder.uri.fsPath,
    ];
    for (const dir of dirs) {
      for (const file of scanFilesByExt(dir, '.png', dir === folder.uri.fsPath ? 0 : 2)) {
        const base = path.basename(file).toLowerCase();
        if (
          dir !== folder.uri.fsPath ||
          base.includes('frame') ||
          base.includes('display') ||
          base.includes('screen') ||
          base.includes('fb')
        ) {
          found.add(file);
        }
      }
    }
  }
  return [...found]
    .sort((a, b) => safeMtime(b) - safeMtime(a))
    .slice(0, 8);
}

function discoverVcds(lastRun?: LastRunSummary): string[] {
  const found = new Set<string>();
  if (lastRun?.vcdPath && fs.existsSync(lastRun.vcdPath)) {
    found.add(lastRun.vcdPath);
  }
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder) {
    const dirs = [path.join(folder.uri.fsPath, '.circuittwin'), folder.uri.fsPath];
    for (const dir of dirs) {
      for (const file of scanFilesByExt(dir, '.vcd', dir === folder.uri.fsPath ? 0 : 2)) {
        found.add(file);
      }
    }
  }
  return [...found]
    .sort((a, b) => safeMtime(b) - safeMtime(a))
    .slice(0, 6);
}

function scanFilesByExt(dir: string, ext: string, maxDepth: number): string[] {
  if (!fs.existsSync(dir)) {
    return [];
  }
  const results: string[] = [];
  const walk = (current: string, depth: number) => {
    let entries: fs.Dirent[];
    try {
      entries = fs.readdirSync(current, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      if (entry.name === 'node_modules' || entry.name === '.git' || entry.name.startsWith('target')) {
        continue;
      }
      const full = path.join(current, entry.name);
      if (entry.isFile() && entry.name.toLowerCase().endsWith(ext)) {
        results.push(full);
      } else if (entry.isDirectory() && depth < maxDepth) {
        walk(full, depth + 1);
      }
    }
  };
  walk(dir, 0);
  return results;
}

function safeMtime(filePath: string): number {
  try {
    return fs.statSync(filePath).mtimeMs;
  } catch {
    return 0;
  }
}

function relativeLabel(filePath: string): string {
  const folder = vscode.workspace.workspaceFolders?.[0];
  return folder ? path.relative(folder.uri.fsPath, filePath) || path.basename(filePath) : path.basename(filePath);
}

function esc(value: string): string {
  return value
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}
