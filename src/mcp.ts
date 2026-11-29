/**
 * Connect / register the CircuitTwin MCP server for VS Code (`.vscode/mcp.json`)
 * and Cursor (`.cursor/mcp.json`), supporting local stdio (`ct mcp serve`) as well
 * as hosted HTTP (`https://app.circuittwin.ai/mcp`).
 */
import * as fs from 'fs';
import * as path from 'path';
import * as vscode from 'vscode';
import * as ct from './ct';
import * as tomlConfig from './tomlConfig';

export const SERVER_NAME = 'circuittwin-local';

/** Refuse a path that is a symbolic link: writing through it could leave the workspace. */
function refuseSymlink(target: string): void {
  let isLink: boolean;
  try {
    isLink = fs.lstatSync(target).isSymbolicLink();
  } catch {
    return;
  }
  if (isLink) {
    throw new ct.CtError(
      `${target} is a symbolic link; the MCP server is not registered through links. ` +
        `Replace it with a regular ${path.basename(target) === 'mcp.json' ? 'file' : 'folder'} or add the server by hand.`
    );
  }
}

/** Add (or refresh) the local stdio `circuittwin-local` entry in `.vscode/mcp.json`. */
export async function register(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    throw new ct.CtError("Open a folder first: the MCP server is registered in the folder's .vscode/mcp.json.");
  }
  const cfg = tomlConfig.loadWorkspaceConfig();
  const serverKey = cfg?.mcp?.server_name?.trim() || SERVER_NAME;
  const allowCloud = cfg?.mcp?.allow_cloud === true;
  await writeMcpFile(path.join(folder.uri.fsPath, '.vscode'), 'servers', serverKey, {
    type: 'stdio',
    command: ct.executable(),
    args: allowCloud ? ['mcp', 'serve', '--allow-cloud'] : ['mcp', 'serve'],
  });
}

/** Interactive MCP setup for VS Code and Cursor (local stdio or hosted HTTP). */
export async function connect(): Promise<void> {
  const folder = vscode.workspace.workspaceFolders?.[0];
  if (!folder) {
    throw new ct.CtError('Open a workspace folder first to write .vscode/mcp.json or .cursor/mcp.json.');
  }

  const target = await vscode.window.showQuickPick(
    [
      {
        label: 'VS Code Local MCP (.vscode/mcp.json -> ct mcp serve)',
        description: 'Recommended for local simulation and offline workflows',
        editor: 'vscode' as const,
        transport: 'stdio' as const,
      },
      {
        label: 'Cursor Local MCP (.cursor/mcp.json -> ct mcp serve)',
        description: 'Registers circuittwin-local for Cursor Agent',
        editor: 'cursor' as const,
        transport: 'stdio' as const,
      },
      {
        label: 'VS Code + Cursor Local MCP (both)',
        description: 'Writes both .vscode/mcp.json and .cursor/mcp.json',
        editor: 'both' as const,
        transport: 'stdio' as const,
      },
      {
        label: 'Hosted CircuitTwin MCP (https://app.circuittwin.ai/mcp)',
        description: 'HTTP MCP endpoint for hosted workspaces',
        editor: 'vscode' as const,
        transport: 'http' as const,
      },
    ],
    { placeHolder: 'Choose MCP target editor and transport' }
  );
  if (!target) {
    return;
  }

  const cfg = tomlConfig.loadWorkspaceConfig();
  const serverKey = cfg?.mcp?.server_name?.trim() || SERVER_NAME;

  if (target.transport === 'http') {
    const serverOrigin =
      vscode.workspace.getConfiguration('circuittwin').get<string>('server', '').trim().replace(/\/+$/, '') ||
      cfg?.project?.server?.trim().replace(/\/+$/, '') ||
      'https://app.circuittwin.ai';
    const url = `${serverOrigin}/mcp`;
    await writeMcpFile(path.join(folder.uri.fsPath, '.vscode'), 'servers', 'circuittwin', {
      type: 'http',
      url,
    });
    return;
  }

  const command = ct.executable();
  const allowCloud = cfg?.mcp?.allow_cloud === true;
  const args = allowCloud ? ['mcp', 'serve', '--allow-cloud'] : ['mcp', 'serve'];

  if (target.editor === 'vscode' || target.editor === 'both') {
    await writeMcpFile(path.join(folder.uri.fsPath, '.vscode'), 'servers', serverKey, {
      type: 'stdio',
      command,
      args,
    });
  }
  if (target.editor === 'cursor' || target.editor === 'both') {
    await writeMcpFile(path.join(folder.uri.fsPath, '.cursor'), 'mcpServers', serverKey, {
      command,
      args,
    });
  }
}

async function writeMcpFile(
  dir: string,
  rootKey: 'servers' | 'mcpServers',
  serverName: string,
  entry: Record<string, unknown>
): Promise<void> {
  const file = path.join(dir, 'mcp.json');
  refuseSymlink(dir);
  refuseSymlink(file);

  let config: Record<string, unknown> = {};
  if (fs.existsSync(file)) {
    try {
      const parsed: unknown = JSON.parse(fs.readFileSync(file, 'utf8'));
      if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) {
        throw new Error('not an object');
      }
      config = parsed as Record<string, unknown>;
    } catch (e) {
      throw new ct.CtError(
        `${file} is not plain JSON (${(e as Error).message}); add the "${serverName}" server by hand.`
      );
    }
  }

  const existing = config[rootKey];
  if (existing !== undefined && (typeof existing !== 'object' || existing === null || Array.isArray(existing))) {
    throw new ct.CtError(`${file} has a "${rootKey}" value that is not an object.`);
  }
  const map = (existing as Record<string, unknown> | undefined) ?? {};
  map[serverName] = entry;
  config[rootKey] = map;

  fs.mkdirSync(dir, { recursive: true });
  fs.writeFileSync(file, `${JSON.stringify(config, null, 2)}\n`, 'utf8');

  const choice = await vscode.window.showInformationMessage(
    `Registered CircuitTwin MCP server "${serverName}" in ${file}.`,
    'Open file'
  );
  if (choice === 'Open file') {
    await vscode.window.showTextDocument(vscode.Uri.file(file));
  }
}
