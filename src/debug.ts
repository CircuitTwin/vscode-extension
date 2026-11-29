/**
 * Debug on CircuitTwin Board: `ct cloud session up` creates a debug session
 * on the chosen board and serves it on a loopback port; then Cortex-Debug
 * (`servertype: external`) connects the user's arm-none-eabi-gdb to it, and
 * `load` programs the virtual flash. Ending the debug session closes ct's
 * standard input, which closes the remote session.
 *
 * Code Composer Studio 20+ cannot take this hand-off itself: its debugger
 * accepts only `ccs-debug` launches over a target configuration (.ccxml), not
 * a remote GDB target, so CCS uses Cortex-Debug from Open VSX as well.
 */
import { ChildProcess } from 'child_process';
import * as vscode from 'vscode';
import * as boards from './boards';
import * as ct from './ct';

export const TYPE = 'circuittwin';
const CORTEX_DEBUG = 'marus25.cortex-debug';
/** Session up waits up to 180 s for the worker; allow for start-up on top. */
const READY_MS = 210_000;
/** ct is given this long to close the session before it is killed. */
const GRACE_MS = 15_000;
const FLUSH_REGISTERS = 'maintenance flush register-cache';
/**
 * Every packet crosses the bridge to the hosted worker and back, which can
 * exceed GDB's default 2 s remote timeout at connect: GDB then pairs a late
 * qSupported reply with its next packet ("Remote replied unexpectedly to
 * 'vMustReplyEmpty'") and the connection fails. Set before `target` runs.
 */
const REMOTE_TIMEOUT_ARGS = ['-iex', 'set remotetimeout 60'];
/** Marks the Cortex-Debug configuration with the ct session it belongs to. */
const SESSION_KEY = 'circuittwinSession';

interface Session {
  child: ChildProcess;
  id: string;
  closed: boolean;
  /** The Cortex-Debug session connected to it, once started. */
  debug?: vscode.DebugSession;
}

export class DebugProvider implements vscode.DebugConfigurationProvider, vscode.Disposable {
  private readonly output = vscode.window.createOutputChannel('CircuitTwin Debug');
  private readonly sessions = new Map<string, Session>();
  private readonly subscriptions: vscode.Disposable[] = [];
  private next = 0;

  constructor() {
    this.subscriptions.push(
      vscode.debug.onDidStartDebugSession((s) => {
        const session = this.sessions.get(s.configuration[SESSION_KEY] as string);
        if (session) {
          session.debug = s;
        }
      }),
      vscode.debug.onDidTerminateDebugSession((s) => {
        const key = s.configuration[SESSION_KEY] as string | undefined;
        if (key) {
          this.close(key);
        }
      })
    );
  }

  dispose(): void {
    for (const key of [...this.sessions.keys()]) {
      this.close(key);
    }
    this.subscriptions.forEach((d) => d.dispose());
    this.output.dispose();
  }

  provideDebugConfigurations(): vscode.DebugConfiguration[] {
    return [{ type: TYPE, request: 'launch', name: 'CircuitTwin: debug on board', runToEntryPoint: 'main' }];
  }

  /** F5 with no launch.json: debug on the workspace's board. */
  resolveDebugConfiguration(
    _folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration
  ): vscode.DebugConfiguration {
    if (!config.type && !config.request && !config.name) {
      return { type: TYPE, request: 'launch', name: 'CircuitTwin: debug on board', runToEntryPoint: 'main' };
    }
    return config;
  }

  /**
   * Starts the remote session, then launches the Cortex-Debug configuration
   * that connects to it. Returning undefined ends this (adapter-less) launch
   * quietly; the Cortex-Debug session is the one the user debugs.
   */
  async resolveDebugConfigurationWithSubstitutedVariables(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
    token?: vscode.CancellationToken
  ): Promise<vscode.DebugConfiguration | undefined> {
    try {
      await this.launch(folder, config, token);
    } catch (e) {
      void vscode.window.showErrorMessage(`CircuitTwin debug: ${(e as Error).message}`);
    }
    return undefined;
  }

  private async launch(
    folder: vscode.WorkspaceFolder | undefined,
    config: vscode.DebugConfiguration,
    token?: vscode.CancellationToken
  ): Promise<void> {
    if (!vscode.extensions.getExtension(CORTEX_DEBUG)) {
      const choice = await vscode.window.showErrorMessage(
        'Debugging on a CircuitTwin board needs the Cortex-Debug extension (marus25.cortex-debug, on Open VSX and the VS Code Marketplace).',
        'Show Cortex-Debug'
      );
      if (choice) {
        await vscode.commands.executeCommand('workbench.extensions.search', CORTEX_DEBUG);
      }
      return;
    }
    const settings = vscode.workspace.getConfiguration('circuittwin', folder);
    const board = await boards.resolve(config.board as string | undefined);
    if (!board) {
      return;
    }
    const executable = await boards.resolveElf(config.executable as string | undefined);
    if (!executable) {
      return;
    }
    const port = Number(config.port ?? settings.get<number>('gdbPort', 3333));
    const key = `ct-${process.pid}-${++this.next}`;
    const ready = await this.sessionUp(key, board, port, token);
    const gdbPath = (config.gdbPath as string | undefined) || settings.get<string>('gdbPath', '').trim();
    const cortex: vscode.DebugConfiguration = {
      type: 'cortex-debug',
      request: 'launch',
      name: `${config.name} (session ${ready.sessionId})`,
      servertype: 'external',
      gdbTarget: ready.target,
      executable,
      cwd: folder?.uri.fsPath ?? '${workspaceFolder}',
      runToEntryPoint: (config.runToEntryPoint as string | undefined) ?? 'main',
      overrideLaunchCommands: ['monitor reset halt', 'load', 'monitor reset halt', FLUSH_REGISTERS],
      overrideResetCommands: ['monitor reset halt', FLUSH_REGISTERS],
      overrideRestartCommands: ['monitor reset halt', FLUSH_REGISTERS],
      showDevDebugOutput: 'none',
      debuggerArgs: [...REMOTE_TIMEOUT_ARGS, ...((config.debuggerArgs as string[] | undefined) ?? [])],
      [SESSION_KEY]: key,
    };
    for (const name of ['device', 'svdFile', 'preLaunchTask', 'postDebugTask'] as const) {
      if (config[name]) {
        cortex[name] = config[name];
      }
    }
    if (gdbPath) {
      cortex.gdbPath = gdbPath;
    }
    this.output.appendLine(`Session ${ready.sessionId} ready on ${ready.target}. Starting GDB through Cortex-Debug.`);
    let started = false;
    try {
      started = await vscode.debug.startDebugging(folder, cortex);
    } finally {
      if (!started) {
        this.output.appendLine('Cortex-Debug did not start; closing the session.');
        this.close(key);
      }
    }
  }

  /** Start `ct cloud session up` and wait for its `{"ready":{...}}` line. */
  private sessionUp(
    key: string,
    board: string,
    port: number,
    token?: vscode.CancellationToken
  ): Thenable<{ sessionId: string; target: string }> {
    const args = ['session', 'up', '--board', board, '--port', String(port)];
    const out = this.output;
    out.appendLine(`Starting a debug session: ${ct.commandLine(args)}`);
    out.show(true);
    const child = ct.start(args);
    const session: Session = { child, id: '', closed: false };
    this.sessions.set(key, session);
    return vscode.window.withProgress(
      { location: vscode.ProgressLocation.Notification, title: 'Starting the CircuitTwin debug session', cancellable: true },
      (_progress, cancel) =>
        new Promise((resolve, reject) => {
          let settled = false;
          const fail = (message: string) => {
            if (!settled) {
              settled = true;
              clearTimeout(timer);
              this.close(key);
              reject(new ct.CtError(message));
            }
          };
          const timer = setTimeout(() => fail(`The debug session was not ready after ${READY_MS / 1000} s.`), READY_MS);
          cancel.onCancellationRequested(() => fail('Cancelled while waiting for the debug session.'));
          token?.onCancellationRequested(() => fail('Cancelled while waiting for the debug session.'));
          child.on('error', (e) => fail(`Cannot start ct: ${e.message}`));
          ct.lines(child.stderr, (line) => out.appendLine(`[ct] ${line}`));
          ct.lines(
            child.stdout,
            (line) => {
              const value = ct.parse(line);
              if (!value) {
                return;
              }
              const readyInfo = ct.object(value, 'ready');
              const error = ct.errorMessage(value);
              if (readyInfo && !settled) {
                settled = true;
                clearTimeout(timer);
                session.id = ct.string(readyInfo, 'sessionId');
                resolve({
                  sessionId: session.id,
                  target: ct.string(readyInfo, 'target') || `localhost:${ct.string(readyInfo, 'port') || port}`,
                });
              } else if (error) {
                out.appendLine(`[error] ${error}`);
                fail(error);
              } else if (value['reason'] !== undefined) {
                out.appendLine(`Session closed: ${ct.string(value, 'reason')}`);
              }
            },
            // After every line: a server error printed before exit settles first.
            () => {
              fail('ct session up ended before the session was ready.');
              this.ended(key);
            }
          );
        })
    );
  }

  /** ct exited: if the debug session it served is still running, end it. */
  private ended(key: string): void {
    const session = this.sessions.get(key);
    this.sessions.delete(key);
    if (session && !session.closed && session.debug) {
      void vscode.window.showWarningMessage('The CircuitTwin debug session ended on the server.');
      void vscode.debug.stopDebugging(session.debug);
    }
  }

  /** `ct cloud session up` closes its session when standard input closes. */
  private close(key: string): void {
    const session = this.sessions.get(key);
    if (!session || session.closed) {
      return;
    }
    session.closed = true;
    this.output.appendLine(`Closing session ${session.id || '(not ready yet)'}.`);
    session.child.stdin?.end();
    const timer = setTimeout(() => session.child.kill(), GRACE_MS);
    session.child.once('close', () => clearTimeout(timer));
    if (session.child.exitCode !== null) {
      clearTimeout(timer);
    }
  }

  /** Debug on CircuitTwin Board from the command palette or Boards view. */
  async debug(boardId?: string): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    await vscode.debug.startDebugging(folder, {
      type: TYPE,
      request: 'launch',
      name: 'CircuitTwin: debug on board',
      runToEntryPoint: 'main',
      ...(boardId ? { board: boardId } : {}),
    });
  }
}
