/**
 * The extension's only route to CircuitTwin: the `ct` CLI across Windows,
 * macOS, and Linux. `ct` owns sign-in, offline licences, HTTPS policy, and all
 * local/cloud simulation contracts; this module locates `ct`, spawns local or
 * cloud invocations, and parses its JSON output.
 */
import { ChildProcess, spawn } from 'child_process';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import * as vscode from 'vscode';

/** One JSON object printed by ct. */
export type Json = { [key: string]: unknown };

const CALL_LIMIT_MS = 10 * 60 * 1000;
const HOSTED_SERVER = 'https://app.circuittwin.ai';

export class CtError extends Error {}

export interface LocalExecOptions {
  cwd?: string;
  token?: vscode.CancellationToken;
  allowNonZeroJson?: boolean;
  timeoutMs?: number;
}

export interface LocalExecResult {
  exitCode: number | null;
  stdout: string;
  stderr: string;
  json: Json | undefined;
}

export interface CliProbe {
  found: boolean;
  executable?: string;
  version?: string;
  error?: string;
}

/**
 * Default install folder of `ct`:
 * - Windows (`install.ps1`): `%LOCALAPPDATA%\Programs\CircuitTwin`
 * - Linux / macOS (`install.sh`): `~/.local/bin`
 */
export function installDir(): string {
  if (process.platform === 'win32') {
    return path.join(process.env.LOCALAPPDATA ?? os.homedir(), 'Programs', 'CircuitTwin');
  }
  return path.join(os.homedir(), '.local', 'bin');
}

/** Candidate install/dev folders searched before PATH on Windows, macOS, and Linux. */
export function installDirs(): string[] {
  const candidates: string[] = [installDir()];
  const home = os.homedir();

  if (process.platform === 'win32') {
    if (process.env.ProgramFiles) {
      candidates.push(path.join(process.env.ProgramFiles, 'CircuitTwin'));
    }
    candidates.push(path.join(home, '.local', 'bin'));
    candidates.push(path.join(process.env.CARGO_HOME ?? path.join(home, '.cargo'), 'bin'));
  } else if (process.platform === 'darwin') {
    candidates.push('/opt/homebrew/bin', '/usr/local/bin', path.join(home, '.local', 'bin'));
    candidates.push(path.join(process.env.CARGO_HOME ?? path.join(home, '.cargo'), 'bin'));
  } else {
    candidates.push(path.join(home, '.local', 'bin'), '/usr/local/bin', '/usr/bin');
    candidates.push(path.join(process.env.CARGO_HOME ?? path.join(home, '.cargo'), 'bin'));
  }

  const folder = vscode.workspace.workspaceFolders?.[0];
  if (folder) {
    candidates.push(
      path.join(folder.uri.fsPath, '.circuittwin', 'bin'),
      path.join(folder.uri.fsPath, 'target', 'release'),
      path.join(folder.uri.fsPath, 'target', 'debug')
    );
  }

  return [...new Set(candidates)];
}

function expandHome(p: string): string {
  if (p === '~') {
    return os.homedir();
  }
  if (p.startsWith('~/') || p.startsWith('~\\')) {
    return path.join(os.homedir(), p.slice(2));
  }
  return p;
}

function setting<T>(name: string, fallback: T): T {
  return vscode.workspace.getConfiguration('circuittwin').get<T>(name, fallback);
}

/** The configured ct, else an installed ct for Windows/macOS/Linux, else ct on PATH. */
export function executable(): string {
  const exe = process.platform === 'win32' ? 'ct.exe' : 'ct';
  const configuredRaw = setting('ctPath', '').trim();
  if (configuredRaw) {
    const configured = expandHome(configuredRaw);
    if (isFile(configured)) {
      return configured;
    }
    if (process.platform === 'win32' && !configured.toLowerCase().endsWith('.exe')) {
      const withExe = `${configured}.exe`;
      if (isFile(withExe)) {
        return withExe;
      }
    }
    throw new CtError(`The ct executable set in circuittwin.ctPath does not exist: ${configuredRaw}`);
  }
  for (const dir of installDirs()) {
    const installed = path.join(dir, exe);
    if (isFile(installed)) {
      return installed;
    }
  }
  for (const rawDir of (process.env.PATH ?? '').split(path.delimiter)) {
    const dir = rawDir.trim().replace(/^"(.*)"$/, '$1');
    if (!dir) {
      continue;
    }
    const candidate = path.join(dir, exe);
    if (isFile(candidate)) {
      return candidate;
    }
  }
  throw new CtError(
    `The CircuitTwin CLI is not installed (no ${exe} in ${installDirs().join(', ')} or on PATH). ` +
      'Install it from https://circuittwin.ai/docs/cli, or set circuittwin.ctPath.'
  );
}

function isFile(p: string): boolean {
  try {
    return fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

/** Non-throwing probe for status bar and diagnostics readiness checks. */
export function probeVersion(): Promise<CliProbe> {
  return new Promise((resolve) => {
    let bin: string;
    try {
      bin = executable();
    } catch (e) {
      resolve({ found: false, error: (e as Error).message });
      return;
    }
    const child = spawn(bin, ['--version'], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    let out = '';
    child.stdout?.setEncoding('utf8').on('data', (d: string) => (out += d));
    const timer = setTimeout(() => {
      child.kill();
      resolve({ found: true, executable: bin, version: 'ct (timeout)' });
    }, 5_000);
    child.on('error', (err) => {
      clearTimeout(timer);
      resolve({ found: false, executable: bin, error: err.message });
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      resolve({
        found: code === 0,
        executable: bin,
        version: out.trim().split(/\r?\n/)[0] || undefined,
      });
    });
  });
}

/** Arguments of `ct cloud [--server S] args...`. */
export function cloudArgs(args: string[]): string[] {
  const server = setting('server', '').trim();
  return ['cloud', ...(server ? ['--server', server] : []), ...args];
}

/** Start a long-running `ct cloud` child; stdin stays open. */
export function start(args: string[]): ChildProcess {
  return spawn(executable(), cloudArgs(args), { stdio: ['pipe', 'pipe', 'pipe'], windowsHide: true });
}

/** Start a local `ct <args...>` child. */
export function startLocal(args: string[], cwd?: string): ChildProcess {
  return spawn(executable(), args, { stdio: ['pipe', 'pipe', 'pipe'], cwd, windowsHide: true });
}

/** How a command line is shown in the output channel. */
export function commandLine(args: string[]): string {
  return ['ct', ...cloudArgs(args)].map((a) => (/\s/.test(a) ? `"${a}"` : a)).join(' ');
}

/** Run any local `ct` subcommand (`ct run`, `ct board import`, `ct test matrix run`, `ct licence`). */
export function execLocal(args: string[], options: LocalExecOptions = {}): Promise<LocalExecResult> {
  const limitMs = options.timeoutMs ?? CALL_LIMIT_MS;
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(executable(), args, {
        stdio: ['ignore', 'pipe', 'pipe'],
        cwd: options.cwd,
        windowsHide: true,
      });
    } catch (e) {
      reject(e);
      return;
    }
    let out = '';
    let err = '';
    child.stdout?.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (err += d));
    const timer = setTimeout(() => cancel(`ct ${args[0] ?? ''} timed out.`), limitMs);
    const cancelled = options.token?.onCancellationRequested(() =>
      cancel(`ct ${args[0] ?? ''} was cancelled.`)
    );
    let failed = false;
    function cancel(message: string) {
      failed = true;
      child.kill();
      reject(new CtError(message));
    }
    child.on('error', (e) => {
      clearTimeout(timer);
      cancelled?.dispose();
      failed = true;
      reject(new CtError(`Cannot start ct: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      cancelled?.dispose();
      if (failed) {
        return;
      }
      const parsed = lastJson(out);
      if (code !== 0 && !options.allowNonZeroJson) {
        const errText = parsed ? errorMessage(parsed) : undefined;
        reject(new CtError(errText || `ct ${args.join(' ')} exited ${code}. ${err.trim()}`));
        return;
      }
      resolve({ exitCode: code, stdout: out, stderr: err, json: parsed });
    });
  });
}

/**
 * Run one `ct cloud` command to completion and return its JSON result. A
 * platform error (`{"error":...}`) becomes a CtError with the server's message.
 */
export function call(args: string[], token?: vscode.CancellationToken): Promise<Json> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(executable(), cloudArgs(args), { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
    } catch (e) {
      reject(e);
      return;
    }
    let out = '';
    let err = '';
    child.stdout?.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (err += d));
    const timer = setTimeout(() => cancel(`ct ${args[0]} timed out.`), CALL_LIMIT_MS);
    const cancelled = token?.onCancellationRequested(() => cancel(`ct ${args[0]} was cancelled.`));
    let failed = false;
    function cancel(message: string) {
      failed = true;
      child.kill();
      reject(new CtError(message));
    }
    child.on('error', (e) => {
      clearTimeout(timer);
      cancelled?.dispose();
      failed = true;
      reject(new CtError(`Cannot start ct: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      cancelled?.dispose();
      if (failed) {
        return;
      }
      const result = lastJson(out);
      if (!result) {
        reject(new CtError(`ct ${args.join(' ')} returned no result (exit ${code}). ${err.trim()}`));
        return;
      }
      const failure = errorMessage(result);
      if (failure) {
        reject(new CtError(failure));
        return;
      }
      resolve(result);
    });
  });
}

function lastJson(text: string): Json | undefined {
  const trimmed = text.trim();
  if (trimmed.startsWith('{') && trimmed.endsWith('}')) {
    const direct = parse(trimmed);
    if (direct) {
      return direct;
    }
  }
  const lines = trimmed.split(/\r?\n/);
  for (let i = lines.length - 1; i >= 0; i--) {
    const value = parse(lines[i]);
    if (value) {
      return value;
    }
  }
  return undefined;
}

/** One JSON object line, or undefined. */
export function parse(line: string): Json | undefined {
  const trimmed = line.trim();
  if (!trimmed.startsWith('{')) {
    return undefined;
  }
  try {
    const value: unknown = JSON.parse(trimmed);
    return isObject(value) ? value : undefined;
  } catch {
    return undefined;
  }
}

function isObject(value: unknown): value is Json {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** The message of a `{"error":{...}}` result, else undefined. */
export function errorMessage(result: Json): string | undefined {
  const error = object(result, 'error');
  if (!error) {
    return undefined;
  }
  const message = string(error, 'message');
  const code = string(error, 'code');
  return (message || 'CircuitTwin request failed') + (code ? ` (${code})` : '');
}

/** A string member, or '' when absent or not a string. */
export function string(value: Json | undefined, name: string): string {
  const member = value?.[name];
  return typeof member === 'string' ? member : typeof member === 'number' ? String(member) : '';
}

export function object(value: Json | undefined, name: string): Json | undefined {
  const member = value?.[name];
  return isObject(member) ? member : undefined;
}

/** The console output of a run result: each port with what it printed. */
export function consoles(result: Json | undefined): Array<[string, string]> {
  return Object.entries(object(result, 'console') ?? {}).filter(
    (entry): entry is [string, string] => typeof entry[1] === 'string' && entry[1].length > 0
  );
}

/** The objects in a list member, or none when it is absent or not a list. */
export function records(value: Json | undefined, name: string): Json[] {
  const member = value?.[name];
  return Array.isArray(member) ? member.filter(isObject) : [];
}

/** Calls `onLine` for every complete line of a stream, and `onEnd` after the last. */
export function lines(stream: NodeJS.ReadableStream | null, onLine: (line: string) => void, onEnd?: () => void) {
  if (!stream) {
    onEnd?.();
    return;
  }
  let buffer = '';
  stream.setEncoding('utf8');
  stream.on('data', (chunk: string) => {
    buffer += chunk;
    let newline: number;
    while ((newline = buffer.indexOf('\n')) >= 0) {
      onLine(buffer.slice(0, newline).replace(/\r$/, ''));
      buffer = buffer.slice(newline + 1);
    }
  });
  stream.on('end', () => {
    if (buffer) {
      onLine(buffer);
    }
    onEnd?.();
  });
}

/** One line describing who ct is signed in as (or offline licence fallback). */
export async function signInSummary(): Promise<string> {
  try {
    const me = await call(['whoami']);
    const user = object(me, 'user');
    const org = object(me, 'organization');
    const who = string(user, 'email') || string(user, 'name');
    const scopes = Array.isArray(me['scopes']) ? me['scopes'].join(', ') : '';
    return `Signed in as ${who} (${string(org, 'name')}). Scopes: ${scopes || 'none'}`;
  } catch (e) {
    try {
      const lic = await execLocal(['--json', 'licence', 'status'], { allowNonZeroJson: true, timeoutMs: 10_000 });
      if (lic.json && lic.json['valid'] === true) {
        return `Offline licence ${string(lic.json, 'licenceId')} (${string(lic.json, 'org')}, ${string(
          lic.json,
          'daysLeft'
        )} days left)`;
      }
    } catch {
      // Ignore offline licence fallback error and report original sign-in message.
    }
    return `Not signed in: ${(e as Error).message}. Use CircuitTwin: Sign In.`;
  }
}

/** The server whose web pages belong to this sign-in: circuittwin.server, else the one ct uses. */
export async function serverUrl(): Promise<string> {
  const configured = setting('server', '').trim() || (process.env.CT_SERVER ?? '').trim();
  const server = configured || string(await signIn(), 'server') || HOSTED_SERVER;
  return server.replace(/\/+$/, '');
}

/** The stored sign-in (`{"server":...,"me":{...}}`), or undefined without one. */
async function signIn(): Promise<Json | undefined> {
  try {
    return (await execLocal(['--json', 'login', '--status'], { timeoutMs: 30_000 })).json;
  } catch {
    return undefined;
  }
}

export interface DeviceLoginPrompt {
  userCode: string;
  verificationUri: string;
  verificationUriComplete?: string;
  expiresIn?: number;
}

/**
 * Link this computer to a CircuitTwin account using RFC 8628 device
 * authorization (`ct --json login --device --server <url>`). Calls `onPrompt`
 * as soon as the CLI emits the user code and verification URL, then resolves
 * once the browser approval finishes.
 */
export function loginDevice(
  server: string,
  onPrompt: (prompt: DeviceLoginPrompt) => void,
  token?: vscode.CancellationToken
): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(executable(), ['--json', 'login', '--device', '--server', server], {
        stdio: ['ignore', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      reject(e);
      return;
    }

    let out = '';
    let err = '';
    let prompted = false;
    let settled = false;
    let textUrl = '';
    let textCode = '';

    const fail = (message: string) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      cancelled?.dispose();
      child.kill();
      reject(new CtError(message));
    };

    const emitPrompt = (prompt: DeviceLoginPrompt) => {
      if (prompted) {
        return;
      }
      prompted = true;
      onPrompt(prompt);
    };

    const inspectLine = (line: string) => {
      const obj = parse(line);
      if (obj) {
        const userCode = string(obj, 'userCode') || string(obj, 'user_code');
        const verificationUri =
          string(obj, 'verificationUri') || string(obj, 'verification_uri') || string(obj, 'url');
        const verificationUriComplete =
          string(obj, 'verificationUriComplete') || string(obj, 'verification_uri_complete') || undefined;
        if (userCode && (verificationUri || verificationUriComplete)) {
          const rawExp = obj['expiresIn'] ?? obj['expires_in'];
          emitPrompt({
            userCode,
            verificationUri: verificationUri || verificationUriComplete || server,
            verificationUriComplete,
            expiresIn: typeof rawExp === 'number' ? rawExp : undefined,
          });
        }
        return;
      }
      const urlMatch = line.match(/https?:\/\/\S+/);
      if (urlMatch) {
        textUrl = urlMatch[0].replace(/[.,)\]]+$/, '');
      }
      const codeMatch = line.match(/\b([A-Z0-9]{4}-[A-Z0-9]{4})\b/);
      if (codeMatch) {
        textCode = codeMatch[1];
      }
      if (textUrl && textCode) {
        emitPrompt({ userCode: textCode, verificationUri: textUrl });
      }
    };

    const timer = setTimeout(() => fail('Device sign-in timed out after 15 minutes.'), 15 * 60_000);
    const cancelled = token?.onCancellationRequested(() => fail('Device sign-in was cancelled.'));

    child.on('error', (e) => fail(`Cannot start ct: ${e.message}`));
    lines(child.stdout, (line) => {
      out += `${line}\n`;
      inspectLine(line);
    });
    lines(child.stderr, (line) => {
      err += `${line}\n`;
      inspectLine(line);
    });

    child.on('close', (code) => {
      if (settled) {
        return;
      }
      settled = true;
      clearTimeout(timer);
      cancelled?.dispose();
      const result = lastJson(out);
      if (!result) {
        reject(new CtError(`ct login --device returned no result (exit ${code}). ${err.trim()}`));
        return;
      }
      const failure = errorMessage(result);
      if (failure) {
        reject(new CtError(failure));
        return;
      }
      if (code !== 0) {
        reject(new CtError(`ct login --device exited ${code}. ${err.trim()}`));
        return;
      }
      const email =
        string(object(object(result, 'me'), 'user'), 'email') ||
        string(object(result, 'user'), 'email') ||
        'authenticated user';
      resolve(`${email} on ${string(result, 'server') || server}`);
    });
  });
}

/**
 * Link this computer to a CircuitTwin account: the token goes to
 * `ct --json login --token-stdin` on standard input, never on a command line.
 * Returns who is signed in, and where.
 */
export function login(server: string, token: string): Promise<string> {
  return new Promise((resolve, reject) => {
    let child: ChildProcess;
    try {
      child = spawn(executable(), ['--json', 'login', '--server', server, '--token-stdin'], {
        stdio: ['pipe', 'pipe', 'pipe'],
        windowsHide: true,
      });
    } catch (e) {
      reject(e);
      return;
    }
    let out = '';
    let err = '';
    child.stdout?.setEncoding('utf8').on('data', (d: string) => (out += d));
    child.stderr?.setEncoding('utf8').on('data', (d: string) => (err += d));
    const timer = setTimeout(() => {
      child.kill();
      reject(new CtError('ct login did not finish.'));
    }, 60_000);
    child.on('error', (e) => {
      clearTimeout(timer);
      reject(new CtError(`Cannot start ct: ${e.message}`));
    });
    child.on('close', (code) => {
      clearTimeout(timer);
      const result = lastJson(out);
      if (!result) {
        reject(new CtError(`ct login returned no result (exit ${code}). ${err.trim()}`));
        return;
      }
      const failure = errorMessage(result);
      if (failure) {
        reject(new CtError(failure));
        return;
      }
      resolve(`${string(object(object(result, 'me'), 'user'), 'email')} on ${string(result, 'server')}`);
    });
    child.stdin?.end(`${token}\n`);
  });
}
