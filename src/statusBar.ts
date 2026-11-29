/**
 * Status bar indicator for CircuitTwin: active board, `ct` CLI readiness,
 * active run/matrix state, and Problems panel counts.
 */
import * as vscode from 'vscode';
import * as ct from './ct';
import { DiagnosticsManager } from './diagnostics';
import * as tomlConfig from './tomlConfig';

export class StatusBarManager implements vscode.Disposable {
  private readonly item: vscode.StatusBarItem;
  private activityText: string | undefined;
  private cliLabel = 'ct checking...';

  constructor(private readonly diagnostics: DiagnosticsManager) {
    this.item = vscode.window.createStatusBarItem(vscode.StatusBarAlignment.Left, 100);
    this.item.command = 'circuittwin.statusMenu';
    this.update();
    this.item.show();
    void this.refreshCli();
  }

  dispose(): void {
    this.item.dispose();
  }

  async refreshCli(): Promise<void> {
    const info = await ct.probeVersion();
    this.cliLabel = info.found ? info.version || 'ct ready' : 'ct not found';
    this.update();
  }

  setBusy(label: string | undefined): void {
    this.activityText = label;
    this.update();
  }

  update(): void {
    const cfgBoard = vscode.workspace.getConfiguration('circuittwin').get<string>('board', '').trim();
    const toml = tomlConfig.loadWorkspaceConfig();
    const board = cfgBoard || toml?.board?.id || toml?.project?.board || 'no board';
    const counts = this.diagnostics.counts();
    const probSuffix =
      counts.errors > 0
        ? ` | $(error) ${counts.errors}`
        : counts.warnings > 0
          ? ` | $(warning) ${counts.warnings}`
          : '';

    if (this.activityText) {
      this.item.text = `$(sync~spin) CircuitTwin: ${this.activityText}`;
      this.item.tooltip = `Board: ${board}\nCLI: ${this.cliLabel}\nClick for CircuitTwin actions.`;
      return;
    }

    this.item.text = `$(circuit-board) CT: ${board}${probSuffix}`;
    this.item.tooltip = [
      `Active board: ${board}`,
      `CLI: ${this.cliLabel}`,
      `Problems: ${counts.errors} error(s), ${counts.warnings} warning(s)`,
      'Click to run simulation, import CAD, open board view, or configure MCP.',
    ].join('\n');
  }
}

export async function showStatusMenu(): Promise<void> {
  const choice = await vscode.window.showQuickPick(
    [
      { label: '$(play) Run Firmware Simulation', command: 'circuittwin.runSimulation' },
      { label: '$(beaker) Run Fault Matrix', command: 'circuittwin.runFaultMatrix' },
      { label: '$(circuit-board) Import KiCad/Altium Board', command: 'circuittwin.importBoard' },
      { label: '$(preview) Open Live Board View', command: 'circuittwin.openBoardView' },
      { label: '$(plug) Connect MCP Server', command: 'circuittwin.connectMcp' },
      { label: '$(debug-alt) Debug on CircuitTwin Board', command: 'circuittwin.debug' },
      { label: '$(account) Check Sign-in / Licence', command: 'circuittwin.checkSignIn' },
      { label: '$(refresh) Refresh Boards', command: 'circuittwin.refreshBoards' },
    ],
    { placeHolder: 'CircuitTwin Actions' }
  );
  if (choice) {
    await vscode.commands.executeCommand(choice.command);
  }
}
