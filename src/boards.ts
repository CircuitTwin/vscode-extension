/** Boards of the signed-in workspace, the Boards view, and the board/ELF pickers. */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as ct from './ct';
import { CtTomlConfig } from './tomlConfig';

/** A board of the signed-in workspace (`GET /api/v1/boards`). */
export interface Board {
  id: string;
  name: string;
  mcu: string;
}

export function label(board: Board): string {
  return board.mcu ? `${board.name} (${board.mcu})` : board.name;
}

/** Names of the boards chosen in this workspace, whose ids mean nothing to a reader. */
let names: vscode.Memento | undefined;

export function keepNamesIn(state: vscode.Memento): void {
  names = state;
}

/** How a board id or board file is shown. */
export function displayName(board: string): string {
  const id = path.basename(board).replace(/(\.board)?\.json$/, '');
  return names?.get<string>(`board:${id}`) || id;
}

export async function list(token?: vscode.CancellationToken): Promise<Board[]> {
  const result = await ct.call(['board', 'list'], token);
  const records = Array.isArray(result['boards']) ? (result['boards'] as unknown[]) : [];
  const boards: Board[] = [];
  for (const record of records) {
    if (typeof record !== 'object' || record === null) {
      continue;
    }
    const json = record as ct.Json;
    const definition = ct.object(json, 'board');
    const id = ct.string(json, 'id');
    const name = ct.string(definition, 'name');
    if (id) {
      boards.push({ id, name: name || id, mcu: ct.string(ct.object(definition, 'mcu'), 'part') });
    }
  }
  return boards;
}

type Node = { kind: 'status'; text: string; tooltip?: string } | { kind: 'board'; board: Board };

/**
 * The CircuitTwin > Boards view: the account's sign-in state and boards.
 * "Use for Workspace" makes a board the default for Run and Debug.
 */
export class BoardsView implements vscode.TreeDataProvider<Node> {
  private readonly changed = new vscode.EventEmitter<void>();
  readonly onDidChangeTreeData = this.changed.event;
  private nodes: Node[] | undefined;

  refresh(): void {
    this.nodes = undefined;
    this.changed.fire();
  }

  getTreeItem(node: Node): vscode.TreeItem {
    if (node.kind === 'status') {
      const item = new vscode.TreeItem(node.text);
      item.tooltip = node.tooltip ?? node.text;
      item.iconPath = new vscode.ThemeIcon('account');
      if (node.text.startsWith('Not signed in')) {
        item.command = { command: 'circuittwin.signIn', title: 'Sign In' };
      }
      return item;
    }
    const item = new vscode.TreeItem(node.board.name);
    const current = vscode.workspace.getConfiguration('circuittwin').get<string>('board', '');
    item.description = [node.board.mcu, node.board.id === current ? 'workspace board' : '']
      .filter(Boolean)
      .join(' · ');
    item.tooltip = `${label(node.board)}\n${node.board.id}`;
    item.contextValue = 'board';
    item.iconPath = new vscode.ThemeIcon(node.board.id === current ? 'pass-filled' : 'circuit-board');
    return item;
  }

  async getChildren(node?: Node): Promise<Node[]> {
    if (node) {
      return [];
    }
    if (!this.nodes) {
      const [signIn, boards] = await Promise.all([
        ct.signInSummary(),
        list().then(
          (b) => b.map((board): Node => ({ kind: 'board', board })),
          (e: Error): Node[] => [{ kind: 'status', text: `Boards unavailable: ${e.message}` }]
        ),
      ]);
      const status: Node = { kind: 'status', text: signIn.split('. Scopes')[0], tooltip: signIn };
      this.nodes = [status, ...boards];
    }
    return this.nodes;
  }
}

/** The node a view command was invoked on, if it is a board. */
export function fromNode(node: unknown): Board | undefined {
  const value = node as Node | undefined;
  return value?.kind === 'board' ? value.board : undefined;
}

export async function useForWorkspace(board: Board): Promise<void> {
  const target = vscode.workspace.workspaceFolders
    ? vscode.ConfigurationTarget.Workspace
    : vscode.ConfigurationTarget.Global;
  await names?.update(`board:${board.id}`, board.name);
  await vscode.workspace.getConfiguration('circuittwin').update('board', board.id, target);
  void vscode.window.showInformationMessage(`${label(board)} is now the CircuitTwin board for this workspace.`);
}

/**
 * The given board id, else the workspace's, else the one in ct.toml, else one the user picks. A
 * board file is passed over: the server runs only its own boards.
 */
export async function resolve(given?: string, fromToml?: string): Promise<string | undefined> {
  const configured = vscode.workspace.getConfiguration('circuittwin').get<string>('board', '');
  const id = [given, configured, fromToml].map((b) => b?.trim()).find((b) => b && !b.endsWith('.json'));
  if (id) {
    return id;
  }
  const boards = await vscode.window.withProgress(
    { location: vscode.ProgressLocation.Window, title: 'Loading CircuitTwin boards' },
    () => list()
  );
  if (boards.length === 0) {
    throw new ct.CtError('This CircuitTwin account has no boards. Create one in CircuitTwin first.');
  }
  const picked = await vscode.window.showQuickPick(
    boards.map((board) => ({ label: board.name, description: board.mcu, detail: board.id, board })),
    { placeHolder: 'CircuitTwin board', matchOnDetail: true }
  );
  return picked?.board.id;
}

/** The id the server gives a board of the workspace; built-in boards have names instead. */
const RECORD_ID = /^([a-z]+_)?[0-9a-f]{8}-?([0-9a-f]{4}-?){3}[0-9a-f]{12}$/i;

/**
 * The board for a run on this computer: the given one, the workspace's, the one in ct.toml or one
 * the user picks. `ct` runs board files and built-in boards here, so a board of the signed-in
 * workspace is saved under `.circuittwin/boards` first, with the twins it uses.
 */
export async function resolveLocal(given?: string, cfg?: CtTomlConfig): Promise<string | undefined> {
  const configured = vscode.workspace.getConfiguration('circuittwin').get<string>('board', '');
  const board =
    [given, configured, cfg?.board?.path, cfg?.board?.id, cfg?.project?.board].map((b) => b?.trim()).find(Boolean) ??
    (await resolve());
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!board || !RECORD_ID.test(board)) {
    return board;
  }
  if (!folder) {
    throw new ct.CtError('Open a workspace folder to run a board of your CircuitTwin workspace on this computer.');
  }
  const file = path.join(folder.uri.fsPath, '.circuittwin', 'boards', `${board}.board.json`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  try {
    await ct.call(['board', 'get', board, '--out', file]);
  } catch (e) {
    if (!fs.existsSync(file)) {
      throw e;
    }
    void vscode.window.showWarningMessage(`CircuitTwin: using the saved copy of the board. ${(e as Error).message}`);
  }
  return file;
}

/** The given ELF, else circuittwin.executable, else one of the workspace's .elf files. */
export async function resolveElf(given?: string): Promise<string | undefined> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  const configured = given?.trim() || vscode.workspace.getConfiguration('circuittwin').get<string>('executable', '').trim();
  if (configured) {
    const expanded = folder ? configured.replace(/\$\{workspaceFolder\}/g, folder.uri.fsPath) : configured;
    return path.isAbsolute(expanded) || !folder ? expanded : path.join(folder.uri.fsPath, expanded);
  }
  const found = await vscode.workspace.findFiles('**/*.{elf,out,axf}', '**/node_modules/**', 50);
  if (found.length === 0) {
    throw new ct.CtError('No firmware ELF in the workspace. Build the project, or set circuittwin.executable.');
  }
  if (found.length === 1) {
    return found[0].fsPath;
  }
  const picked = await vscode.window.showQuickPick(
    found.map((uri) => ({ label: path.basename(uri.fsPath), description: vscode.workspace.asRelativePath(uri), uri })),
    { placeHolder: 'Firmware ELF' }
  );
  return picked?.uri.fsPath;
}
