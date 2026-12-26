/**
 * Test Explorer: CircuitTwin suites (`ct/suite.yaml`, `*.suite.yaml`) and test matrices
 * (`*.matrix.json`, `*.matrix.yaml`, `*.matrix.yml`), run on this computer by `ct test run` and
 * `ct test matrix run`.
 *
 * A suite's cases are read from the file. What only `ct` can expand (the cells of a matrix, the
 * cases of a suite's own `matrix` section) is asked from `ct ... --list` before the first run.
 * Every result comes from the report `ct` prints; a test without a result is never shown as passed.
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as ct from './ct';
import { DebugProvider } from './debug';

type TestKind = 'suite' | 'matrix';

/** A suite or matrix file: what a top-level item of the test tree stands for. */
interface TestFile {
  kind: TestKind;
  path: string;
  /** The text the item was made from. */
  content: string;
  /** Whether the item's children are all the cases the file expands to. */
  isListed: boolean;
}

/** One case or cell of a report. */
interface Outcome {
  id: string;
  verdict: string;
  reason: string;
  console: Array<[string, string]>;
  durationMs?: number;
}

const SUITE_GLOB = '**/*suite*.{yaml,yml}';
const MATRIX_GLOB = '**/*.matrix.{json,yaml,yml}';
const EXCLUDE_GLOB = '**/{node_modules,target,target-*,.git,.circuittwin}/**';
/** Long suites and matrices are normal; the stop button ends a run earlier. */
const TEST_LIMIT_MS = 60 * 60 * 1000;
/** Marks the items that can be debugged: the cases of a suite. */
const DEBUGGABLE = new vscode.TestTag('circuittwin.case');

export class CircuitTwinTestController implements vscode.Disposable {
  private readonly controller = vscode.tests.createTestController('circuittwin', 'CircuitTwin');
  private readonly files = new Map<string, TestFile>();
  private readonly disposables: vscode.Disposable[] = [this.controller];

  constructor(private readonly debugProvider: DebugProvider) {
    this.controller.resolveHandler = (item) => (item ? undefined : this.discoverAll());
    this.controller.refreshHandler = () => this.discoverAll();
    this.controller.createRunProfile(
      'Run with CircuitTwin',
      vscode.TestRunProfileKind.Run,
      (request, token) => this.run(request, token),
      true
    );
    this.controller.createRunProfile(
      'Debug on CircuitTwin Board',
      vscode.TestRunProfileKind.Debug,
      (request, token) => this.debug(request, token),
      true,
      DEBUGGABLE
    );
    for (const glob of [SUITE_GLOB, MATRIX_GLOB]) {
      const watcher = vscode.workspace.createFileSystemWatcher(glob);
      this.disposables.push(
        watcher,
        watcher.onDidCreate((uri) => this.updateFile(uri)),
        watcher.onDidChange((uri) => this.updateFile(uri)),
        watcher.onDidDelete((uri) => this.removeFile(fileItemId(uri)))
      );
    }
    void this.discoverAll();
  }

  dispose(): void {
    this.disposables.forEach((d) => d.dispose());
    this.files.clear();
  }

  async discoverAll(): Promise<void> {
    const found = await Promise.all([
      vscode.workspace.findFiles(SUITE_GLOB, EXCLUDE_GLOB, 200),
      vscode.workspace.findFiles(MATRIX_GLOB, EXCLUDE_GLOB, 200),
    ]);
    const uris = found.flat();
    uris.forEach((uri) => this.updateFile(uri));
    const present = new Set(uris.map(fileItemId));
    for (const id of [...this.files.keys()]) {
      if (!present.has(id)) {
        this.removeFile(id);
      }
    }
  }

  /** Read a file and add, replace or remove its item. */
  private updateFile(uri: vscode.Uri): void {
    const id = fileItemId(uri);
    const content = readText(uri.fsPath);
    const kind: TestKind = /\.matrix\.(json|ya?ml)$/i.test(uri.fsPath) ? 'matrix' : 'suite';
    if (content === undefined || excluded(uri) || (kind === 'suite' && !isSuite(uri.fsPath, content))) {
      this.removeFile(id);
      return;
    }
    if (this.files.get(id)?.content === content) {
      return;
    }
    const item = this.controller.createTestItem(id, vscode.workspace.asRelativePath(uri, false), uri);
    const cases = kind === 'suite' ? suiteCases(content) : [];
    cases.forEach((c) => this.addCase(item, kind, c.id, c.line));
    const isListed = cases.length > 0 && !/^matrix\s*:/m.test(content);
    this.files.set(id, { kind, path: uri.fsPath, content, isListed });
    this.controller.items.add(item);
  }

  private removeFile(id: string): void {
    this.controller.items.delete(id);
    this.files.delete(id);
  }

  private addCase(file: vscode.TestItem, kind: TestKind, caseId: string, line?: number): vscode.TestItem {
    const item = this.controller.createTestItem(caseItemId(file, caseId), caseId, file.uri);
    if (line !== undefined) {
      item.range = new vscode.Range(line, 0, line, 0);
    }
    if (kind === 'suite') {
      item.tags = [DEBUGGABLE];
    }
    file.children.add(item);
    return item;
  }

  private async run(request: vscode.TestRunRequest, token: vscode.CancellationToken): Promise<void> {
    const run = this.controller.createTestRun(request);
    try {
      for (const [item, cases] of this.selection(request)) {
        if (token.isCancellationRequested) {
          break;
        }
        const file = this.files.get(item.id);
        if (file) {
          await this.runFile(run, item, file, cases, token);
        }
      }
    } finally {
      run.end();
    }
  }

  /** The files a request covers, each with the cases asked for (undefined: all of them). */
  private selection(request: vscode.TestRunRequest): Map<vscode.TestItem, vscode.TestItem[] | undefined> {
    const hidden = new Set((request.exclude ?? []).map((t) => t.id));
    const chosen = new Map<vscode.TestItem, vscode.TestItem[] | undefined>();
    for (const item of request.include ?? itemsOf(this.controller.items)) {
      if (hidden.has(item.id)) {
        continue;
      }
      const file = item.parent ?? item;
      if (item !== file) {
        if (!chosen.has(file)) {
          chosen.set(file, []);
        }
        chosen.get(file)?.push(item);
        continue;
      }
      const cases = itemsOf(file.children);
      const visible = cases.filter((c) => !hidden.has(c.id));
      if (visible.length === cases.length) {
        chosen.set(file, undefined);
      } else if (visible.length > 0) {
        chosen.set(file, visible);
      }
    }
    return chosen;
  }

  private async runFile(
    run: vscode.TestRun,
    item: vscode.TestItem,
    file: TestFile,
    cases: vscode.TestItem[] | undefined,
    token: vscode.CancellationToken
  ): Promise<void> {
    const command = file.kind === 'suite' ? ['test', 'run'] : ['test', 'matrix', 'run'];
    const args = ['--json', ...command, file.path];
    const options: ct.LocalExecOptions = {
      cwd: vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file.path))?.uri.fsPath ?? path.dirname(file.path),
      token,
      allowNonZeroJson: true,
      timeoutMs: TEST_LIMIT_MS,
    };
    // ct cannot run single cells of a matrix: it runs all of them, and all of them get a result.
    const wanted = file.kind === 'suite' ? cases : undefined;
    let started = [item];
    try {
      if (!file.isListed && !wanted) {
        this.listCases(item, file, await ct.execLocal([...args, '--list'], options));
      }
      started = wanted ?? itemsOf(item.children);
      started.forEach((test) => run.started(test));
      if (wanted?.length === 1) {
        args.push('--filter', wanted[0].label);
      }
      run.appendOutput(crlf(`> ct ${args.join(' ')}\n`));
      const result = await ct.execLocal(args, options);
      run.appendOutput(crlf(result.stderr));
      this.report(run, item, file, wanted, result);
    } catch (e) {
      if (!token.isCancellationRequested) {
        const message = new vscode.TestMessage((e as Error).message);
        started.forEach((test) => run.errored(test, message));
      }
    }
  }

  /** Give the item the children `ct ... --list` names, keeping those it already has. */
  private listCases(item: vscode.TestItem, file: TestFile, result: ct.LocalExecResult): void {
    const ids = ct
      .records(result.json, file.kind === 'suite' ? 'cases' : 'cells')
      .map((c) => ct.string(c, 'id') || ct.string(c, 'key'));
    if (ids.length === 0) {
      throw new ct.CtError(whyNoResult(result));
    }
    const known = new Set(ids.map((id) => caseItemId(item, id)));
    itemsOf(item.children)
      .filter((child) => !known.has(child.id))
      .forEach((child) => item.children.delete(child.id));
    ids
      .filter((id) => !item.children.get(caseItemId(item, id)))
      .forEach((id) => this.addCase(item, file.kind, id));
    file.isListed = true;
  }

  /** Show the verdicts of a report. `wanted`: the cases asked for (undefined: the whole file). */
  private report(
    run: vscode.TestRun,
    item: vscode.TestItem,
    file: TestFile,
    wanted: vscode.TestItem[] | undefined,
    result: ct.LocalExecResult
  ): void {
    const outcomes = file.kind === 'suite' ? suiteOutcomes(result.json) : matrixOutcomes(result.json);
    if (outcomes.length === 0) {
      throw new ct.CtError(whyNoResult(result));
    }
    const missing = new Map((wanted ?? itemsOf(item.children)).map((test) => [test.id, test]));
    for (const outcome of outcomes) {
      const id = caseItemId(item, outcome.id);
      const test = missing.get(id) ?? (wanted ? undefined : this.addCase(item, file.kind, outcome.id));
      if (test) {
        show(run, test, outcome);
        missing.delete(id);
      }
    }
    missing.forEach((test) => run.errored(test, new vscode.TestMessage('ct reported no result for this test.')));
    if (result.exitCode !== 0 && missing.size === 0 && outcomes.every((o) => o.verdict === 'pass' || isSkipped(o))) {
      run.failed(item, new vscode.TestMessage(whyNotPassed(result)));
    }
  }

  /** Debug one case of a suite with its own firmware and board, as `ct` resolves them. */
  private async debug(request: vscode.TestRunRequest, token: vscode.CancellationToken): Promise<void> {
    const item = request.include?.[0];
    const file = item?.parent && this.files.get(item.parent.id);
    if (!item || !file) {
      await this.debugProvider.debug();
      return;
    }
    const folder = vscode.workspace.getWorkspaceFolder(vscode.Uri.file(file.path));
    const listed = await ct.execLocal(['--json', 'test', 'run', file.path, '--list', '--filter', item.label], {
      cwd: folder?.uri.fsPath,
      token,
    });
    const found = ct.records(listed.json, 'cases').find((c) => ct.string(c, 'id') === item.label);
    const board = ct.string(ct.object(found, 'board'), 'id');
    const firmware = ct.string(ct.object(found, 'firmware'), 'path');
    await vscode.debug.startDebugging(folder, {
      type: 'circuittwin',
      request: 'launch',
      name: `CircuitTwin: debug ${item.label}`,
      runToEntryPoint: 'main',
      ...(board ? { board } : {}),
      ...(firmware ? { executable: path.resolve(path.dirname(file.path), firmware) } : {}),
    });
  }
}

/** Show one verdict and the console output of its run. */
function show(run: vscode.TestRun, test: vscode.TestItem, outcome: Outcome): void {
  for (const [port, text] of outcome.console) {
    run.appendOutput(crlf(`--- ${test.label}: ${port} ---\n${text}\n`), undefined, test);
  }
  if (outcome.verdict === 'pass') {
    run.passed(test, outcome.durationMs);
    return;
  }
  const text = outcome.reason ? `${outcome.verdict}: ${outcome.reason}` : outcome.verdict;
  if (isSkipped(outcome)) {
    run.appendOutput(crlf(`${test.label}: ${text}\n`), undefined, test);
    run.skipped(test);
    return;
  }
  const message = new vscode.TestMessage(text);
  if (test.uri && test.range) {
    message.location = new vscode.Location(test.uri, test.range);
  }
  if (outcome.verdict === 'error') {
    run.errored(test, message, outcome.durationMs);
  } else {
    run.failed(test, message, outcome.durationMs);
  }
}

/** Whether ct did not run the case: neither a pass nor a failure. */
function isSkipped(outcome: Outcome): boolean {
  return ['skipped', 'not_run', 'unsupported'].includes(outcome.verdict);
}

/** The results of a `ct test run` report. */
function suiteOutcomes(report: ct.Json | undefined): Outcome[] {
  return ct.records(report, 'results').map((r) => {
    const failed = ct.records(r, 'assertions').filter((a) => a['passed'] === false);
    const reasons = [
      ct.string(r, 'error'),
      ct.string(ct.object(r, 'verdictNote'), 'reason'),
      ...failed.map((a) => ct.string(a, 'message')),
    ];
    const wallMs = ct.object(r, 'stats')?.['wallMs'];
    return {
      id: ct.string(r, 'caseId'),
      verdict: ct.string(r, 'verdict') || 'no verdict',
      reason: reasons.filter(Boolean).join('\n'),
      console: ct.consoles(r),
      durationMs: typeof wallMs === 'number' ? wallMs : undefined,
    };
  });
}

/** The cells of a `ct test matrix run` report. */
function matrixOutcomes(report: ct.Json | undefined): Outcome[] {
  const checks = new Map(ct.records(report, 'groups').map((g) => [ct.string(g, 'id'), ct.string(g, 'check')]));
  return ct.records(report, 'cells').map((c) => ({
    id: ct.string(c, 'key'),
    verdict: ct.string(c, 'verdict') || 'no verdict',
    reason: ct.string(c, 'reason') || (checks.get(ct.string(c, 'group')) ?? ''),
    console: [],
  }));
}

/** Why ct gave no results: its error document, else its messages. */
function whyNoResult(result: ct.LocalExecResult): string {
  return (
    (result.json && ct.errorMessage(result.json)) ||
    result.stderr.trim() ||
    `ct ended with exit code ${result.exitCode} and no results.`
  );
}

/** Why ct counts the file as not passed although none of its tests failed. */
function whyNotPassed(result: ct.LocalExecResult): string {
  const flaky = ct.records(result.json, 'flaky').map((f) => {
    const keys = Array.isArray(f['keys']) ? f['keys'].join(', ') : ct.string(f, 'identity');
    return `Identical inputs gave different results: ${keys}`;
  });
  return flaky.join('\n') || `No test failed, but ct ended with exit code ${result.exitCode}.`;
}

function fileItemId(uri: vscode.Uri): string {
  return `file:${uri.fsPath}`;
}

function caseItemId(file: vscode.TestItem, caseId: string): string {
  return `${file.id}::${caseId}`;
}

function itemsOf(collection: vscode.TestItemCollection): vscode.TestItem[] {
  const items: vscode.TestItem[] = [];
  collection.forEach((item) => items.push(item));
  return items;
}

/** Watchers take no exclude pattern, so what EXCLUDE_GLOB skips is skipped here for them. */
function excluded(uri: vscode.Uri): boolean {
  const folders = vscode.workspace.asRelativePath(uri, false).split(/[\\/]/).slice(0, -1);
  return folders.some((f) => /^(node_modules|target|target-.*|\.git|\.circuittwin)$/.test(f));
}

function isSuite(fsPath: string, content: string): boolean {
  return /[\\/]ct[\\/]suite\.ya?ml$/.test(fsPath) || content.includes('ct.test-suite/1');
}

/** The ids in the `cases` list of a suite with their lines: the `id` key of each list item. */
function suiteCases(content: string): Array<{ id: string; line: number }> {
  const cases: Array<{ id: string; line: number }> = [];
  let inCases = false;
  let dash = -1; // column of the list's dashes
  let key = -1; // column of the current item's keys
  for (const [line, text] of content.split(/\r?\n/).entries()) {
    if (/^[A-Za-z]/.test(text)) {
      inCases = /^cases\s*:/.test(text);
      dash = -1;
      continue;
    }
    const [, indent, bullet, id] = /^(\s*)(-\s+)?(?:id\s*:\s*(.+))?/.exec(text) ?? [];
    if (!inCases || indent === undefined) {
      continue;
    }
    if (bullet && (dash < 0 || indent.length === dash)) {
      dash = indent.length;
      key = dash + bullet.length;
    }
    if (id && indent.length + (bullet?.length ?? 0) === key) {
      cases.push({ id: scalar(id), line });
    }
  }
  return cases;
}

/** A YAML scalar without its quotes or a trailing comment. */
function scalar(text: string): string {
  const quoted = /^(["'])(.*?)\1/.exec(text.trim());
  return quoted ? quoted[2] : text.replace(/\s+#.*$/, '').trim();
}

function readText(file: string): string | undefined {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch {
    return undefined;
  }
}

/** Test output is shown in a terminal, which needs carriage returns. */
function crlf(text: string): string {
  return text.replace(/\r?\n/g, '\r\n');
}
