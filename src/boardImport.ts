/**
 * Import KiCad, Altium, Eagle, EasyEDA, ODB++, IPC-2581, or BOM designs through `ct board import`
 * and publish diagnostics, unmapped pins, and missing twin notices into Problems.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as ct from './ct';
import { DiagnosticsManager } from './diagnostics';
import { StatusBarManager } from './statusBar';
import * as tomlConfig from './tomlConfig';

const CAD_GLOB = '**/*.{kicad_sch,kicad_pcb,net,brd,epro,odb,zip}';

let output: vscode.OutputChannel | undefined;

export async function importBoard(
  diagnostics: DiagnosticsManager,
  statusBar: StatusBarManager,
  onImported?: () => void
): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  const cfg = tomlConfig.loadWorkspaceConfig();

  let inputPath = cfg?.board?.cad_source?.trim();
  if (inputPath && folder && !path.isAbsolute(inputPath)) {
    inputPath = path.join(folder.uri.fsPath, inputPath);
  }
  if (!inputPath || !fs.existsSync(inputPath)) {
    inputPath = await pickCadSource(folder);
  }
  if (!inputPath) {
    return;
  }

  const mode = await vscode.window.showQuickPick(
    [
      { label: 'Local Catalog (ct board import)', value: 'local' as const },
      { label: 'Hosted Workspace (ct board import --server)', value: 'hosted' as const },
    ],
    { placeHolder: 'Import board against local catalog or hosted CircuitTwin workspace?' }
  );
  if (!mode) {
    return;
  }

  const defaultOut = folder
    ? path.join(folder.uri.fsPath, cfg?.board?.import_out?.trim() || '.circuittwin/boards')
    : path.dirname(inputPath);
  fs.mkdirSync(defaultOut, { recursive: true });

  const hostMcu = await vscode.window.showInputBox({
    title: 'Optional Host MCU Override',
    prompt: 'Leave blank to detect from schematic/BOM, or enter MCU part number (e.g. STM32F767ZI)',
    value: cfg?.project?.target_mcu?.trim() || '',
    ignoreFocusOut: true,
  });
  if (hostMcu === undefined) {
    return;
  }

  const args = ['--json', 'board', 'import', inputPath, '--out', defaultOut];
  if (hostMcu.trim()) {
    args.push('--host-mcu', hostMcu.trim());
  }
  if (mode.value === 'hosted') {
    const server =
      vscode.workspace.getConfiguration('circuittwin').get<string>('server', '').trim() ||
      cfg?.project?.server?.trim() ||
      '';
    args.push('--server', server);
  }

  const channel = (output ??= vscode.window.createOutputChannel('CircuitTwin Import'));
  channel.clear();
  channel.appendLine(`> ct ${args.join(' ')}`);
  channel.show(true);

  const execRes = await statusBar.during('Importing board...', () =>
    vscode.window.withProgress(
      {
        location: vscode.ProgressLocation.Notification,
        title: `Importing ${path.basename(inputPath)} with CircuitTwin`,
        cancellable: true,
      },
      (_progress, token) =>
        ct.execLocal(args, {
          cwd: folder?.uri.fsPath,
          token,
          allowNonZeroJson: true,
          timeoutMs: 120_000,
        })
    )
  );

  const payload = execRes.json;
  if (!payload) {
    throw new ct.CtError(execRes.stderr.trim() || `ct board import exited ${execRes.exitCode} without JSON output.`);
  }
  const failure = ct.errorMessage(payload);
  if (failure) {
    channel.appendLine(`[error] ${failure}`);
    throw new ct.CtError(failure);
  }

  const report = ct.object(payload, 'report') ?? payload;
  const design = ct.object(report, 'design');
  const counts = ct.object(report, 'counts');
  const nets = ct.object(report, 'nets');
  const mcu = ct.object(report, 'microcontroller');
  const diagCount = diagnostics.applyImportResult(inputPath, payload, defaultOut);
  statusBar.update();

  channel.appendLine(
    `Design: ${ct.string(design, 'name') || path.basename(inputPath)} (${ct.string(design, 'format') || 'cad'})`
  );
  if (counts) {
    channel.appendLine(
      `Parts: ${ct.string(counts, 'parts')} total, ${ct.string(counts, 'resolved')} resolved, ` +
        `${ct.string(counts, 'needsDatasheet')} need datasheet, ${ct.string(counts, 'unsupported')} unsupported`
    );
  }
  if (nets) {
    channel.appendLine(
      `Nets: ${ct.string(nets, 'total')} total, ${ct.string(nets, 'wires')} wires drawn, ` +
        `${ct.string(nets, 'twinPinsMapped')}/${ct.string(nets, 'twinPins')} twin pins mapped`
    );
  }
  if (mcu) {
    const mcuPart = ct.string(mcu, 'part') || 'none';
    const twinId = ct.string(mcu, 'twinId');
    channel.appendLine(`MCU: ${mcuPart}${twinId ? ` (${twinId})` : ` - ${ct.string(mcu, 'reason')}`}`);
  }
  channel.appendLine(`Diagnostics published to Problems panel: ${diagCount}`);

  const boardObj = ct.object(payload, 'board');
  const boardId = ct.string(boardObj, 'id');
  const stem = boardId || ct.string(design, 'name').replace(/[^A-Za-z0-9._-]+/g, '-').toLowerCase();
  const boardJsonFile = stem ? path.join(defaultOut, `${stem}.board.json`) : '';

  if (boardId && mode.value === 'hosted') {
    const target = folder ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    await vscode.workspace.getConfiguration('circuittwin').update('board', boardId, target);
  } else if (boardJsonFile && fs.existsSync(boardJsonFile)) {
    const target = folder ? vscode.ConfigurationTarget.Workspace : vscode.ConfigurationTarget.Global;
    await vscode.workspace.getConfiguration('circuittwin').update('board', boardJsonFile, target);
  }

  onImported?.();

  if (boardJsonFile && fs.existsSync(boardJsonFile)) {
    const choice = await vscode.window.showInformationMessage(
      `CircuitTwin imported board "${boardId || stem}" (${diagCount} diagnostic(s)).`,
      'Open .board.json',
      'Open Live Board View'
    );
    if (choice === 'Open .board.json') {
      await vscode.window.showTextDocument(vscode.Uri.file(boardJsonFile));
    } else if (choice === 'Open Live Board View') {
      await vscode.commands.executeCommand('circuittwin.openBoardView');
    }
  } else {
    void vscode.window.showWarningMessage(
      `Board import finished with code ${execRes.exitCode}; see Problems panel (${diagCount} item(s)) and CircuitTwin Import output.`
    );
  }
}

async function pickCadSource(folder?: vscode.WorkspaceFolder): Promise<string | undefined> {
  const discovered = await vscode.workspace.findFiles(CAD_GLOB, '**/{node_modules,target,target-*}/**', 50);
  if (discovered.length > 0) {
    const items = [
      ...discovered.map((uri) => ({
        label: path.basename(uri.fsPath),
        description: vscode.workspace.asRelativePath(uri),
        fsPath: uri.fsPath,
      })),
      { label: '$(folder-opened) Browse for file or CAD project folder...', description: '', fsPath: '__browse__' },
    ];
    const picked = await vscode.window.showQuickPick(items, {
      placeHolder: 'Select KiCad, Altium, Eagle, EasyEDA, ODB++, or IPC-2581 board design',
    });
    if (!picked) {
      return undefined;
    }
    if (picked.fsPath !== '__browse__') {
      return picked.fsPath;
    }
  }

  const kind = await vscode.window.showQuickPick(
    [
      { label: 'Select Design File (.kicad_sch, .kicad_pcb, .net, .zip, ...)', openFolder: false },
      { label: 'Select Project Folder (KiCad / Altium / ODB++ folder)', openFolder: true },
    ],
    { placeHolder: 'Import file/archive or CAD project directory?' }
  );
  if (!kind) {
    return undefined;
  }
  const uris = await vscode.window.showOpenDialog({
    canSelectFiles: !kind.openFolder,
    canSelectFolders: kind.openFolder,
    canSelectMany: false,
    defaultUri: folder?.uri,
    openLabel: 'Import Board into CircuitTwin',
  });
  return uris?.[0]?.fsPath;
}
