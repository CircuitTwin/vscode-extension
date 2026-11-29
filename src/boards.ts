/** Boards of the signed-in workspace, the Boards view, and the board/ELF pickers. */
import * as path from 'path';
import * as vscode from 'vscode';
import * as ct from './ct';

/** A board of the signed-in workspace (`GET /api/v1/boards`). */
export interface Board {
  id: string;
  name: string;
  mcu: string;
}

export function label(board: Board): string {
  return board.mcu ? `${board.name} (${board.mcu})` : board.name;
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
  await vscode.workspace.getConfiguration('circuittwin').update('board', board.id, target);
  void vscode.window.showInformationMessage(`${label(board)} is now the CircuitTwin board for this workspace.`);
}

/** The given board id, else the workspace's, else one the user picks. */
export async function resolve(given?: string): Promise<string | undefined> {
  const id = given?.trim() || vscode.workspace.getConfiguration('circuittwin').get<string>('board', '').trim();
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
