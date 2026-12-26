/**
 * Run firmware simulation locally (`ct run`) or on CircuitTwin hosted boards
 * (`ct cloud run start --follow`), streaming console output and updating
 * Diagnostics and Status Bar.
 */
import { ChildProcess } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';
import * as boards from './boards';
import { BoardViewManager } from './boardView';
import * as ct from './ct';
import { DiagnosticsManager } from './diagnostics';
import { StatusBarManager } from './statusBar';
import * as tomlConfig from './tomlConfig';

/** ct is given this long to cancel the run before it is killed. */
const GRACE_MS = 15_000;
/** ct itself ends a local run after ten minutes; this only guards against a ct that hangs. */
const LOCAL_LIMIT_MS = 11 * 60 * 1000;

interface ActiveRun {
  child: ChildProcess;
  runId?: string;
  ended: boolean;
}

export class Runner implements vscode.Disposable {
  private readonly output = vscode.window.createOutputChannel('CircuitTwin Run');
  private active: ActiveRun | undefined;

  constructor(
    private readonly diagnostics?: DiagnosticsManager,
    private readonly statusBar?: StatusBarManager,
    private readonly boardView?: BoardViewManager
  ) {}

  dispose(): void {
    void this.stop();
    this.output.dispose();
  }

  /** Run Firmware Simulation: respects ct.toml [run].mode or prompts Local vs Hosted Cloud. */
  async runSimulation(boardId?: string): Promise<void> {
    const cfg = tomlConfig.loadWorkspaceConfig();
    const configuredMode =
      cfg?.run?.mode ||
      vscode.workspace.getConfiguration('circuittwin').get<string>('executionMode', 'ask');
    let mode: 'local' | 'cloud';
    if (configuredMode === 'local' || configuredMode === 'cloud') {
      mode = configuredMode;
    } else {
      const picked = await vscode.window.showQuickPick(
        [
          { label: 'Local Simulation (ct run)', description: 'Runs on this machine using local catalog or offline licence', value: 'local' as const },
          { label: 'Hosted Board Simulation (ct cloud run)', description: 'Uploads firmware and streams live console from server', value: 'cloud' as const },
        ],
        { placeHolder: 'Select CircuitTwin simulation target' }
      );
      if (!picked) {
        return;
      }
      mode = picked.value;
    }
    if (mode === 'local') {
      await this.runLocal(boardId);
    } else {
      await this.run(boardId);
    }
  }

  /** Execute `ct --json run <elf> --board <board>` locally on this workstation. */
  async runLocal(boardId?: string): Promise<void> {
    const folder = vscode.workspace.workspaceFolders?.[0];
    const cfg = tomlConfig.loadWorkspaceConfig();
    const board = await boards.resolveLocal(boardId, cfg);
    if (!board) {
      return;
    }
    if (!(await buildFirst(cfg?.firmware?.build_task))) {
      return;
    }
    const elf = await boards.resolveElf(cfg?.firmware?.elf);
    if (!elf) {
      return;
    }
    if (!fs.existsSync(elf)) {
      throw new ct.CtError(`The firmware ELF does not exist: ${elf}. Build the project first.`);
    }

    const runMs =
      cfg?.run?.max_ms ?? vscode.workspace.getConfiguration('circuittwin').get<number>('runMs', 1000);
    const args = ['--json', 'run', elf, '--board', board, '--max-ms', String(runMs)];
    if (cfg?.run?.timing) {
      args.push('--timing', cfg.run.timing);
    }
    if (cfg?.run?.unmodelled) {
      args.push('--unmodelled', cfg.run.unmodelled);
    }
    if (cfg?.run?.errata) {
      args.push('--errata', cfg.run.errata);
    }
    let vcdPath: string | undefined;
    if (cfg?.run?.vcd && folder) {
      vcdPath = path.isAbsolute(cfg.run.vcd) ? cfg.run.vcd : path.join(folder.uri.fsPath, cfg.run.vcd);
      fs.mkdirSync(path.dirname(vcdPath), { recursive: true });
      args.push('--vcd', vcdPath);
    }
    if (cfg?.run?.trace && folder) {
      const tracePath = path.isAbsolute(cfg.run.trace)
        ? cfg.run.trace
        : path.join(folder.uri.fsPath, cfg.run.trace);
      fs.mkdirSync(path.dirname(tracePath), { recursive: true });
      args.push('--trace', tracePath);
    }
    const frames = folder && path.join(folder.uri.fsPath, '.circuittwin', 'frames');
    if (frames) {
      args.push('--display-png', frames);
    }

    const out = this.output;
    out.clear();
    out.appendLine(`Running local simulation: ct ${args.join(' ')}`);
    out.show(true);
    this.statusBar?.setBusy(`Running ${path.basename(elf)}...`);

    try {
      const res = await vscode.window.withProgress(
        {
          location: vscode.ProgressLocation.Notification,
          title: `Simulating ${path.basename(elf)} on ${boards.displayName(boardId || board)}`,
          cancellable: true,
        },
        (_progress, token) =>
          ct.execLocal(args, {
            cwd: folder?.uri.fsPath,
            token,
            allowNonZeroJson: true,
            timeoutMs: LOCAL_LIMIT_MS,
          })
      );

      // Asked for on every run, so a board without a display needs no message about it.
      const messages = res.stderr.split(/\r?\n/).filter((line) => line && !line.includes('no display controller'));
      messages.forEach((line) => out.appendLine(line));
      const doc = res.json;
      if (!doc) {
        throw new ct.CtError(`ct run exited ${res.exitCode} without JSON output. ${res.stderr.trim()}`);
      }
      const failure = ct.errorMessage(doc);
      if (failure) {
        out.appendLine(`[error] ${failure}`);
        throw new ct.CtError(failure);
      }

      const anchor = cfg?.filePath ?? elf;
      this.diagnostics?.applyRunResult(anchor, doc);

      for (const [port, text] of ct.consoles(doc)) {
        out.appendLine(`--- ${port} ---`);
        out.appendLine(text.trimEnd());
      }

      const stats = ct.object(doc, 'stats');
      const verdictStr = ct.string(doc, 'verdict') || 'unknown';
      const instr = ct.string(stats, 'instructions') || '0';
      const vns = ct.string(stats, 'virtualTimeNs') || '0';
      out.appendLine(`Verdict: ${verdictStr} (${instr} instructions, ${vns} ns virtual)`);

      this.boardView?.recordRun({
        board,
        firmware: elf,
        verdict: verdictStr,
        instructions: instr,
        virtualTimeNs: vns,
        mode: 'local',
        consolePreview: consolePreview(doc),
        vcdPath,
      });

      if (verdictStr === 'pass' || verdictStr === 'completed') {
        void vscode.window.showInformationMessage(`CircuitTwin simulation completed: ${verdictStr} (${instr} insns).`);
      } else {
        void vscode.window.showWarningMessage(
          `CircuitTwin simulation ended with verdict "${verdictStr}". See CircuitTwin Run output and Problems panel.`
        );
      }
    } finally {
      this.statusBar?.setBusy(undefined);
      this.statusBar?.update();
    }
  }

  async run(boardId?: string): Promise<void> {
    if (this.active) {
      const choice = await vscode.window.showWarningMessage(
        'A CircuitTwin run is in progress.',
        'Stop it and run again'
      );
      if (!choice) {
        return;
      }
      await this.stop();
    }
    const cfg = tomlConfig.loadWorkspaceConfig();
    const board = await boards.resolve(boardId, cfg?.board?.id || cfg?.project?.board);
    if (!board) {
      return;
    }
    if (!(await buildFirst(cfg?.firmware?.build_task))) {
      return;
    }
    const elf = await boards.resolveElf(cfg?.firmware?.elf);
    if (!elf) {
      return;
    }
    if (!fs.existsSync(elf)) {
      throw new ct.CtError(`The firmware ELF does not exist: ${elf}. Build the project first.`);
    }
    const out = this.output;
    out.clear();
    out.appendLine(`Uploading ${elf} ...`);
    out.show(true);
    this.statusBar?.setBusy(`Uploading ${path.basename(elf)}...`);

    let firmwareId: string;
    try {
      const firmware = await vscode.window.withProgress(
        { location: vscode.ProgressLocation.Notification, title: `Uploading ${path.basename(elf)}`, cancellable: true },
        (_progress, token) => ct.call(['firmware', 'upload', elf, '--format', 'elf'], token)
      );
      firmwareId = ct.string(firmware, 'id');
      if (!firmwareId) {
        throw new ct.CtError('The server did not return a firmware id.');
      }
      out.appendLine(`Firmware ${firmwareId} (sha256 ${ct.string(firmware, 'sha256')})`);
    } catch (e) {
      this.statusBar?.setBusy(undefined);
      out.appendLine(`[error] ${(e as Error).message}`);
      throw e;
    }

    const runMs =
      cfg?.run?.max_ms ?? vscode.workspace.getConfiguration('circuittwin').get<number>('runMs', 1000);
    const spec = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'circuittwin-run-')), 'spec.json');
    // The one check a run without a suite can make: the firmware raises no fault.
    fs.writeFileSync(
      spec,
      JSON.stringify({ assertions: [{ kind: 'no_fault' }], limits: { maxVirtualTimeNs: runMs * 1_000_000 } })
    );
    const args = ['run', 'start', '--board', board, '--firmware', firmwareId, '--spec', spec, '--follow'];
    out.appendLine(`Running for ${runMs} ms of virtual time: ${ct.commandLine(args)}`);
    const child = ct.start(args);
    child.stdin?.end();
    const run: ActiveRun = { child, ended: false };
    this.active = run;
    this.statusBar?.setBusy(`Running on ${boards.displayName(board)}...`);
    void vscode.commands.executeCommand('setContext', 'circuittwin.running', true);
    child.on('error', (e) => out.appendLine(`[error] Cannot start ct: ${e.message}`));
    child.on('close', (code) => {
      fs.rmSync(path.dirname(spec), { recursive: true, force: true });
      if (this.active === run) {
        this.active = undefined;
        this.statusBar?.setBusy(undefined);
        void vscode.commands.executeCommand('setContext', 'circuittwin.running', false);
      }
      if (code !== 0 && code !== null) {
        out.appendLine(`ct exited with code ${code}.`);
      }
    });
    ct.lines(child.stderr, (line) => out.appendLine(`[ct] ${line}`));
    ct.lines(child.stdout, (line) => this.show(line, run, board, elf));
  }

  /** Render one line of `ct cloud run start --follow`. */
  private show(line: string, run: ActiveRun, board: string, elf: string): void {
    const out = this.output;
    const value = ct.parse(line);
    if (!value) {
      out.appendLine(line);
      return;
    }
    const error = ct.errorMessage(value);
    if (error) {
      out.appendLine(`[error] ${error}`);
      void vscode.window.showErrorMessage(`CircuitTwin run: ${error}`);
      return;
    }
    const started = ct.object(value, 'started');
    if (started) {
      run.runId = ct.string(started, 'id');
      out.appendLine(`Run ${run.runId} queued.`);
      out.show(true);
      return;
    }
    const event = ct.object(value, 'event');
    if (event) {
      const data = ct.object(event, 'data');
      const kind = ct.string(event, 'kind');
      if (kind === 'console') {
        out.append(ct.string(data, 'text'));
      } else if (kind === 'end') {
        run.ended = true;
        out.appendLine(`\n[end] ${ct.string(data, 'status')}${verdict(data)}`);
      } else {
        out.appendLine(`[${kind}] ${data ? JSON.stringify(data) : ''}`);
      }
      return;
    }
    const result = ct.object(value, 'run');
    if (result) {
      run.ended = true;
      const id = ct.string(result, 'id');
      out.appendLine(
        `Run ${id}: ${ct.string(result, 'status')}${verdict(result)}. Full results: ct cloud run get ${id}`
      );
      void this.recordHosted(result, board, elf);
    }
  }

  /** Give the Board View a finished hosted run and its page on the server. */
  private async recordHosted(run: ct.Json, board: string, elf: string): Promise<void> {
    const report = ct.object(run, 'result');
    const stats = ct.object(report, 'stats');
    this.boardView?.recordRun({
      board,
      firmware: elf,
      verdict: ct.string(run, 'verdict') || ct.string(run, 'status'),
      instructions: ct.string(stats, 'instructions') || '-',
      virtualTimeNs: ct.string(stats, 'virtualTimeNs') || '-',
      mode: 'cloud',
      consolePreview: consolePreview(report),
      runUrl: `${await ct.serverUrl()}/app/runs/${encodeURIComponent(ct.string(run, 'id'))}`,
    });
  }

  /** Cancel the active run on the server, then end ct. */
  async stop(): Promise<void> {
    const run = this.active;
    if (!run) {
      return;
    }
    this.active = undefined;
    this.statusBar?.setBusy(undefined);
    void vscode.commands.executeCommand('setContext', 'circuittwin.running', false);
    if (run.runId && !run.ended) {
      try {
        await ct.call(['run', 'cancel', run.runId]);
        this.output.appendLine(`Run ${run.runId} cancelled.`);
      } catch (e) {
        this.output.appendLine(`Could not cancel run ${run.runId}: ${(e as Error).message}`);
      }
    } else if (!run.runId) {
      this.output.appendLine('Stopped before the server returned a run id; the run, if queued, finishes on the server.');
    }
    const timer = setTimeout(() => run.child.kill(), GRACE_MS);
    run.child.once('close', () => clearTimeout(timer));
    if (run.child.exitCode !== null) {
      clearTimeout(timer);
    }
  }
}

/** The start of a result's console output, for the Board View. */
function consolePreview(result: ct.Json | undefined): string {
  return ct
    .consoles(result)
    .map(([port, text]) => `[${port}]\n${text.trimEnd()}`)
    .join('\n')
    .slice(0, 2000);
}

function verdict(value: ct.Json | undefined): string {
  const v = ct.string(value, 'verdict');
  return v ? `, verdict ${v}` : '';
}

/** Run circuittwin.buildTask (or ct.toml build_task), if set, and wait for it. */
async function buildFirst(tomlTask?: string): Promise<boolean> {
  const name =
    tomlTask?.trim() || vscode.workspace.getConfiguration('circuittwin').get<string>('buildTask', '').trim();
  if (!name) {
    return true;
  }
  const task = (await vscode.tasks.fetchTasks()).find((t) => t.name === name || `${t.source}: ${t.name}` === name);
  if (!task) {
    throw new ct.CtError(`No task named "${name}" (circuittwin.buildTask).`);
  }
  const execution = await vscode.tasks.executeTask(task);
  const exitCode = await new Promise<number | undefined>((resolve) => {
    let code: number | undefined;
    const processEnded = vscode.tasks.onDidEndTaskProcess((e) => {
      if (e.execution === execution) {
        code = e.exitCode;
      }
    });
    const ended = vscode.tasks.onDidEndTask((e) => {
      if (e.execution === execution) {
        processEnded.dispose();
        ended.dispose();
        resolve(code);
      }
    });
  });
  if (exitCode !== 0 && exitCode !== undefined) {
    void vscode.window.showErrorMessage(`The build task "${name}" failed (exit ${exitCode}).`);
    return false;
  }
  return true;
}
