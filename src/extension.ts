/**
 * CircuitTwin Board: run, simulate, import CAD boards, run fault matrices,
 * inspect diagnostics, view live boards, and debug firmware from VS Code,
 * Cursor, and Code Composer Studio 20+ (Theia).
 */
import * as fs from 'fs';
import * as path from 'path';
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
import { CircuitTwinTestController } from './testController';
import * as tomlConfig from './tomlConfig';

let watching: vscode.TaskExecution | undefined;

export function activate(context: vscode.ExtensionContext): void {
  boards.keepNamesIn(context.workspaceState);
  const diagnostics = new DiagnosticsManager();
  const statusBar = new StatusBarManager(diagnostics);
  const boardView = new BoardViewManager();
  const view = new boards.BoardsView();
  const runner = new Runner(diagnostics, statusBar, boardView);
  const debug = new DebugProvider();
  const testController = new CircuitTwinTestController(debug);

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
    testController,
    vscode.tasks.onDidEndTask((e) => {
      if (e.execution === watching) {
        watching = undefined;
      }
    }),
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
      void testController.discoverAll();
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
    command('circuittwin.initProject', () => initProject(testController, statusBar)),
    command('circuittwin.watch', () => startWatch()),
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

/**
 * Sign in to CircuitTwin: defaults to RFC 8628 browser device authorization
 * (`ct login --device`), with manual personal access token (PAT) fallback.
 */
async function signIn(view: boards.BoardsView, statusBar: StatusBarManager): Promise<void> {
  const settings = vscode.workspace.getConfiguration('circuittwin');
  const server = await vscode.window.showInputBox({
    title: 'Sign in to CircuitTwin',
    prompt: 'CircuitTwin server URL',
    value: settings.get<string>('server', '').trim() || 'https://app.circuittwin.ai',
    ignoreFocusOut: true,
    validateInput: (v) =>
      /^https?:\/\/\S+$/.test(v.trim()) ? undefined : 'Enter the server URL, for example https://app.circuittwin.ai',
  });
  if (!server) {
    return;
  }
  const normalizedServer = server.trim();

  const method = await vscode.window.showQuickPick(
    [
      {
        label: '$(globe) Sign in with Browser (Device Code)',
        description: 'Recommended — runs ct login --device and opens your browser',
        value: 'device' as const,
      },
      {
        label: '$(key) Sign in with Personal Access Token (PAT)',
        description: 'Manual fallback — paste a ctk_... token from Settings',
        value: 'pat' as const,
      },
    ],
    { title: 'CircuitTwin Sign-In Method', placeHolder: 'Select sign-in method' }
  );
  if (!method) {
    return;
  }

  let who: string | undefined;
  if (method.value === 'device') {
    try {
      who = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: 'Signing in to CircuitTwin via browser device flow...',
          cancellable: true,
        },
        (_progress, cancelToken) =>
          ct.loginDevice(
            normalizedServer,
            (prompt) => {
              const targetUrl = prompt.verificationUriComplete || prompt.verificationUri;
              void vscode.env.openExternal(vscode.Uri.parse(targetUrl));
              void vscode.window
                .showInformationMessage(
                  `CircuitTwin device code: ${prompt.userCode} — approve in your browser at ${prompt.verificationUri}`,
                  'Copy Code',
                  'Open Browser'
                )
                .then((choice) => {
                  if (choice === 'Copy Code') {
                    void vscode.env.clipboard.writeText(prompt.userCode);
                  } else if (choice === 'Open Browser') {
                    void vscode.env.openExternal(vscode.Uri.parse(targetUrl));
                  }
                });
            },
            cancelToken
          )
      );
    } catch (e) {
      const msg = (e as Error).message;
      const fallback = await vscode.window.showWarningMessage(
        `Device sign-in did not complete: ${msg}`,
        'Use Personal Access Token Instead'
      );
      if (fallback !== 'Use Personal Access Token Instead') {
        return;
      }
      who = await signInWithPat(normalizedServer);
    }
  } else {
    who = await signInWithPat(normalizedServer);
  }

  if (!who) {
    return;
  }
  await settings.update('server', normalizedServer, vscode.ConfigurationTarget.Global);
  view.refresh();
  await statusBar.refreshCli();
  void vscode.window.showInformationMessage(`This computer is linked: ${who}`);
}

async function signInWithPat(server: string): Promise<string | undefined> {
  const token = await vscode.window.showInputBox({
    title: 'Sign in to CircuitTwin (Personal Access Token)',
    prompt: 'Personal access token with the runs and gdb scopes (CircuitTwin Settings)',
    password: true,
    ignoreFocusOut: true,
  });
  if (!token?.trim()) {
    return undefined;
  }
  return vscode.window.withProgress(
    { location: vscode.ProgressLocation.Notification, title: 'Signing in to CircuitTwin' },
    () => ct.login(server, token.trim())
  );
}

/** Scaffold `ct/suite.yaml` and optional CI workflow via `ct init`. */
async function initProject(testController: CircuitTwinTestController, statusBar: StatusBarManager): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    throw new ct.CtError('Open a firmware workspace folder before running CircuitTwin: Initialize Workspace.');
  }
  const ciChoice = await vscode.window.showQuickPick(
    [
      { label: 'No CI workflow (suite only)', value: 'none' },
      { label: 'GitHub Actions (.github/workflows/circuittwin.yml)', value: 'github' },
      { label: 'GitLab CI (.gitlab-ci.yml)', value: 'gitlab' },
    ],
    { placeHolder: 'Select CI workflow to scaffold alongside ct/suite.yaml' }
  );
  if (!ciChoice) {
    return;
  }
  const boardOverride = await vscode.window.showInputBox({
    title: 'CircuitTwin Initialize Workspace (Optional Board)',
    prompt: 'Board id override (leave blank to auto-detect from project files)',
    value: '',
  });
  if (boardOverride === undefined) {
    return;
  }
  const args = ['--json', 'init', '--dir', folder.uri.fsPath, '--ci', ciChoice.value];
  if (boardOverride.trim()) {
    args.push('--board', boardOverride.trim());
  }
  const res = await statusBar.during('Initializing workspace...', () =>
    vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Running ct init...', cancellable: true },
      (_progress, token) => ct.execLocal(args, { cwd: folder.uri.fsPath, token, timeoutMs: 60_000 })
    )
  );
  await testController.discoverAll();
  const suitePath = path.join(folder.uri.fsPath, 'ct', 'suite.yaml');
  const summary = ct.string(res.json, 'toolchain')
    ? `Initialized CircuitTwin workspace (${ct.string(res.json, 'toolchain')}).`
    : 'Initialized CircuitTwin workspace (ct/suite.yaml).';
  const open = await vscode.window.showInformationMessage(summary, 'Open ct/suite.yaml');
  if (open === 'Open ct/suite.yaml') {
    await vscode.window.showTextDocument(vscode.Uri.file(suitePath));
  }
}

/** Run `ct watch` as a task in its own terminal; a second call starts it again. */
async function startWatch(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    throw new ct.CtError('Open a firmware workspace folder before running CircuitTwin: Watch.');
  }
  const args = ['watch', ...(await watchTarget(folder.uri.fsPath))];
  const task = new vscode.Task(
    { type: 'process', task: 'ct watch' },
    folder,
    'ct watch',
    'CircuitTwin',
    new vscode.ProcessExecution(ct.executable(), args, { cwd: folder.uri.fsPath })
  );
  task.isBackground = true;
  task.presentationOptions = { reveal: vscode.TaskRevealKind.Always, panel: vscode.TaskPanelKind.Dedicated, clear: true };
  await stopWatch();
  watching = await vscode.tasks.executeTask(task);
}

/** What `ct watch` re-runs: the project's suite, else the firmware on the workspace's board. */
async function watchTarget(folder: string): Promise<string[]> {
  const cfg = tomlConfig.loadWorkspaceConfig();
  const suites = [cfg?.test?.suite, 'ct/suite.yaml', 'ct/suite.yml'].filter((s): s is string => !!s?.trim());
  const suite = suites.map((s) => path.resolve(folder, s)).find((s) => fs.existsSync(s));
  if (suite) {
    // ct watch passes over build folders, so the firmware in them is named file by file.
    const listed = await ct.execLocal(['--json', 'test', 'run', suite, '--list'], { cwd: folder });
    const images = ct.records(listed.json, 'cases').map((c) => ct.string(ct.object(c, 'firmware'), 'path'));
    const files = new Set(images.filter(Boolean).map((image) => path.resolve(path.dirname(suite), image)));
    return ['--suite', suite, '--watch', '.', ...[...files].flatMap((file) => ['--watch', file])];
  }
  const elf = await boards.resolveElf(cfg?.firmware?.elf);
  const board = elf && (await boards.resolveLocal(undefined, cfg));
  if (!elf || !board) {
    throw new ct.CtError('Nothing to watch: choose a firmware ELF and a board, or add ct/suite.yaml.');
  }
  const maxMs =
    cfg?.run?.max_ms ?? vscode.workspace.getConfiguration('circuittwin').get<number>('runMs', 1000);
  return [elf, '--board', board, '--max-ms', String(maxMs)];
}

/** End a running `ct watch` and wait until its terminal is free. */
async function stopWatch(): Promise<void> {
  const running = watching;
  if (!running) {
    return;
  }
  await new Promise<void>((resolve) => {
    const ended = vscode.tasks.onDidEndTask((e) => {
      if (e.execution === running) {
        ended.dispose();
        resolve();
      }
    });
    running.terminate();
  });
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
