/**
 * CircuitTwin Board: run, simulate, import CAD boards, run fault matrices,
 * inspect diagnostics, view live boards, and debug firmware from VS Code,
 * Cursor, and Code Composer Studio 20+ (Theia).
 */
import * as vscode from 'vscode';
import * as boardImport from './boardImport';
import * as boards from './boards';
import { BoardViewManager } from './boardView';
import * as ct from './ct';
import { DebugProvider, TYPE } from './debug';
import { DiagnosticsManager } from './diagnostics';
import * as matrix from './matrix';
import * as mcp from './mcp';
import { Runner } from './run';
import { StatusBarManager, showStatusMenu } from './statusBar';
import * as tomlConfig from './tomlConfig';

export function activate(context: vscode.ExtensionContext): void {
  const diagnostics = new DiagnosticsManager();
  const statusBar = new StatusBarManager(diagnostics);
  const boardView = new BoardViewManager();
  const view = new boards.BoardsView();
  const runner = new Runner(diagnostics, statusBar, boardView);
  const debug = new DebugProvider();

  const validateTomlDoc = (doc: vscode.TextDocument) => {
    const { diagnostics: diags } = tomlConfig.validateAndParseToml(doc.getText(), doc.uri.fsPath);
    diagnostics.setFileDiagnostics(doc.uri.fsPath, diags);
    statusBar.update();
  };

  context.subscriptions.push(
    diagnostics,
    statusBar,
    boardView,
    runner,
    debug,
    tomlConfig.registerTomlSupport(validateTomlDoc),
    vscode.window.registerTreeDataProvider('circuittwin.boards', view),
    vscode.debug.registerDebugConfigurationProvider(TYPE, debug),
    vscode.debug.registerDebugConfigurationProvider(TYPE, debug, vscode.DebugConfigurationProviderTriggerKind.Dynamic),
    vscode.workspace.onDidChangeConfiguration((e) => {
      if (e.affectsConfiguration('circuittwin')) {
        view.refresh();
        void statusBar.refreshCli();
        boardView.render();
      }
    }),
    command('circuittwin.refreshBoards', () => {
      view.refresh();
      void statusBar.refreshCli();
    }),
    command('circuittwin.useBoard', async (node) => {
      const board = boards.fromNode(node);
      if (board) {
        await boards.useForWorkspace(board);
        statusBar.update();
        boardView.render();
      }
    }),
    command('circuittwin.run', (node) => runner.run(boards.fromNode(node)?.id)),
    command('circuittwin.runSimulation', (node) => runner.runSimulation(boards.fromNode(node)?.id)),
    command('circuittwin.stopRun', () => runner.stop()),
    command('circuittwin.debug', (node) => debug.debug(boards.fromNode(node)?.id)),
    command('circuittwin.importBoard', () =>
      boardImport.importBoard(diagnostics, statusBar, () => {
        view.refresh();
        boardView.render();
      })
    ),
    command('circuittwin.runFaultMatrix', () => matrix.runFaultMatrix(diagnostics, statusBar)),
    command('circuittwin.openBoardView', () => boardView.open()),
    command('circuittwin.connectMcp', () => mcp.connect()),
    command('circuittwin.registerMcp', () => mcp.register()),
    command('circuittwin.statusMenu', () => showStatusMenu()),
    command('circuittwin.checkSignIn', async () => {
      const summary = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Window, title: 'Checking CircuitTwin sign-in' },
        () => ct.signInSummary()
      );
      void vscode.window.showInformationMessage(summary);
    }),
    command('circuittwin.signIn', () => signIn(view, statusBar))
  );
}

export function deactivate(): void {}

/** Ask for a server and token, sign in through ct, and keep the server it used. */
async function signIn(view: boards.BoardsView, statusBar: StatusBarManager): Promise<void> {
  const settings = vscode.workspace.getConfiguration('circuittwin');
  const server = await vscode.window.showInputBox({
    title: 'Sign in to CircuitTwin (1/2)',
    prompt: 'CircuitTwin server',
    value: settings.get<string>('server', '').trim() || 'https://app.circuittwin.ai',
    ignoreFocusOut: true,
    validateInput: (v) =>
      /^https?:\/\/\S+$/.test(v.trim()) ? undefined : 'Enter the server URL, for example https://app.circuittwin.ai',
  });
  if (!server) {
    return;
  }
  const token = await vscode.window.showInputBox({
    title: 'Sign in to CircuitTwin (2/2)',
    prompt: 'Personal access token with the runs and gdb scopes (CircuitTwin Settings)',
    password: true,
    ignoreFocusOut: true,
  });
  if (!token?.trim()) {
    return;
  }
  const who = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Signing in to CircuitTwin' },
    () => ct.login(server.trim(), token.trim())
  );
  await settings.update('server', server.trim(), vscode.ConfigurationTarget.Global);
  view.refresh();
  await statusBar.refreshCli();
  void vscode.window.showInformationMessage(`This computer is linked: ${who}`);
}

/** A command whose failures are shown to the user instead of only logged. */
function command(id: string, run: (arg?: unknown) => unknown): vscode.Disposable {
  return vscode.commands.registerCommand(id, async (arg?: unknown) => {
    try {
      await run(arg);
    } catch (e) {
      void vscode.window.showErrorMessage(`CircuitTwin: ${(e as Error).message}`);
    }
  });
}
