/**
 * Soldeck registers its own agent address in an agent tool for this computer's user, so the person
 * never copies a key or runs a command (Settings -> AI agents, "Connect an agent").
 *
 *   Claude Code      claude mcp remove --scope user soldeck
 *                    claude mcp add --transport http --scope user soldeck <url> --header "Authorization: Bearer <key>"
 *   Antigravity CLI  agy mcp remove soldeck
 *                    agy mcp add --header "Authorization: Bearer <key>" soldeck <url>
 *   Codex CLI        codex mcp remove soldeck (only when Codex lists one), then Soldeck appends one
 *                    [mcp_servers.soldeck] table to Codex's config.toml (codex-config.ts), and asks
 *                    `codex mcp get soldeck --json` whether Codex reads it back.
 *
 * Claude Code's user scope lives in the person's own `~/.claude.json` and works in every folder;
 * it is never a project's `.mcp.json`, which is saved to git.
 *
 * This starts programs, so it is strict:
 * - The tool is one of a fixed list. Nothing the browser sends becomes a path, an argument or an
 *   address: the address is the server's own (`ownOrigin`), the key is the one just made.
 * - The program is found on PATH by the server and started with an argument array, never through a
 *   shell. On Windows an npm `.cmd` shim is read to find the real program it starts (an `.exe`, or a
 *   `.js` file run with Node); a shim Soldeck cannot read that way is not used at all.
 * - Before anything starts, the key must have the agent key form and the address must be
 *   `http://127.0.0.1:<port>` or `http://localhost:<port>`.
 * - Each program has a time limit. Its output never goes to the browser (it may hold paths, or with
 *   Codex the headers of other servers); a failure is logged to the terminal, without the key.
 */
import { execFile } from 'node:child_process';
import { accessSync, constants, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { posix, win32 } from 'node:path';
import { AGENT_KEY_PATTERN } from '../../../../packages/core/src/agent-keys';
import {
  AGENT_TOOL_IDS, AGENT_TOOL_LABELS, AGENT_TOOL_SERVER_NAME, type AgentToolId, type AgentToolStatus,
} from '../../../../packages/core/src/agent-tools';
import { appendSoldeckServer, codexConfigFile, CodexConfigError, restoreCodexConfig } from './codex-config';

/** The setup in a tool did not work: a plain sentence for the person, without the key or any path. */
export class AgentToolSetupError extends Error {
  readonly status = 502;
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'AgentToolSetupError';
  }
}

export interface ProgramResult {
  /** The exit code; null when the program could not start, was stopped or ran out of time. */
  code: number | null;
  stdout: string;
  stderr: string;
}

/** Starts one program with an argument array (no shell) and waits for it, within `timeoutMs`. */
export type RunProgram = (file: string, args: readonly string[], options: { cwd: string; timeoutMs: number }) => Promise<ProgramResult>;

/** The program to start for a tool: an executable, and any arguments that come before the tool's own. */
export interface ToolProgram {
  file: string;
  prefix: readonly string[];
}

export type ResolveTool = (tool: AgentToolId) => ToolProgram | null;

export interface AgentToolDependencies {
  resolve: ResolveTool;
  run: RunProgram;
  /** Codex's settings file (codex-config.ts). */
  codexConfigFile: () => string;
  /** Where the programs run: the person's home folder, never a project folder. */
  cwd: () => string;
}

const COMMAND_NAMES: Record<AgentToolId, string> = { 'claude-code': 'claude', codex: 'codex', antigravity: 'agy' };
const TIMEOUT_MS = 30_000;
const ADDRESS = /^http:\/\/(?:127\.0\.0\.1|localhost):(\d{1,5})$/;

/* ------------------------------------------------------------------ */
/* Finding the program                                                 */
/* ------------------------------------------------------------------ */

function isFile(file: string): boolean {
  try {
    return statSync(file).isFile();
  } catch {
    return false;
  }
}

/**
 * The program an npm `.cmd` shim starts, from its text: `"%dp0%\...\x.exe" %*` (Claude Code), or
 * `"%_prog%" "%dp0%\...\x.js" %*` with Node (Codex from npm). Null for anything else. The path must
 * stay inside the shim's folder.
 */
export function shimTarget(text: string, folder: string, nodeFile: string): ToolProgram | null {
  const inside = (relative: string): string | null => {
    const full = win32.resolve(folder, relative.replace(/^[\\/]+/, ''));
    const base = win32.resolve(folder);
    return full.toLowerCase().startsWith(`${base.toLowerCase()}\\`) ? full : null;
  };
  const exe = /^\s*"%dp0%\\([^"%\r\n]+\.exe)"\s+%\*\s*$/im.exec(text);
  if (exe) {
    const file = inside(exe[1]!);
    return file ? { file, prefix: [] } : null;
  }
  const script = /"%_prog%"\s+"%dp0%\\([^"%\r\n]+\.js)"\s+%\*\s*$/im.exec(text);
  if (script) {
    const file = inside(script[1]!);
    return file ? { file: nodeFile, prefix: [file] } : null;
  }
  return null;
}

/**
 * Looks the tool's command up on PATH the way the person's terminal would, and returns what to
 * start without a shell. Null when it is not there, or only as something Soldeck will not start.
 */
export function resolveToolProgram(tool: AgentToolId, env: Readonly<Record<string, string | undefined>> = process.env, platform: NodeJS.Platform = process.platform): ToolProgram | null {
  const name = COMMAND_NAMES[tool];
  const windows = platform === 'win32';
  const path = windows ? win32 : posix;
  const pathValue = (windows ? env.Path ?? env.PATH ?? env.path : env.PATH) ?? '';
  const folders = pathValue.split(windows ? ';' : ':').map(entry => entry.trim().replace(/^"(.*)"$/, '$1')).filter(entry => entry && path.isAbsolute(entry));
  const extensions = windows
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').map(ext => ext.trim().toLowerCase()).filter(ext => ['.com', '.exe', '.bat', '.cmd'].includes(ext))
    : [''];
  for (const folder of folders) {
    for (const extension of extensions) {
      const candidate = path.join(folder, `${name}${extension}`);
      if (!isFile(candidate)) continue;
      if (!windows) {
        try {
          accessSync(candidate, constants.X_OK);
          return { file: candidate, prefix: [] };
        } catch {
          continue;
        }
      }
      if (extension === '.exe' || extension === '.com') return { file: candidate, prefix: [] };
      // A .cmd or .bat file needs a shell; Soldeck starts what it points at instead, or nothing.
      let text: string;
      try {
        if (statSync(candidate).size > 64 * 1024) continue;
        text = readFileSync(candidate, 'utf8');
      } catch {
        continue;
      }
      const localNode = win32.join(folder, 'node.exe');
      const target = shimTarget(text, folder, isFile(localNode) ? localNode : process.execPath);
      if (target && isFile(target.prefix[0] ?? target.file)) return target;
    }
  }
  return null;
}

/* ------------------------------------------------------------------ */
/* Starting it                                                         */
/* ------------------------------------------------------------------ */

/** Starts the program with `execFile` (no shell, hidden window on Windows), with a time limit. */
export const runProgram: RunProgram = (file, args, { cwd, timeoutMs }) => new Promise(resolve => {
  execFile(file, [...args], {
    cwd, timeout: timeoutMs, windowsHide: true, shell: false, maxBuffer: 1024 * 1024, encoding: 'utf8',
  }, (error, stdout, stderr) => {
    const code = error ? (typeof (error as { code?: unknown }).code === 'number' ? (error as { code: number }).code : null) : 0;
    resolve({ code, stdout: String(stdout ?? ''), stderr: String(stderr ?? '') });
  });
});

const realDependencies: AgentToolDependencies = {
  resolve: tool => resolveToolProgram(tool),
  run: runProgram,
  codexConfigFile: () => codexConfigFile(),
  cwd: () => homedir(),
};

const holder = globalThis as typeof globalThis & { __soldeckAgentToolDependencies?: AgentToolDependencies | null; __soldeckAgentToolQueue?: Promise<unknown> };

/** Tests: a fake finder and runner (and Codex file), or null for the real ones. */
export function setAgentToolDependencies(dependencies: AgentToolDependencies | null): void {
  holder.__soldeckAgentToolDependencies = dependencies;
}

function dependencies(): AgentToolDependencies {
  return holder.__soldeckAgentToolDependencies ?? realDependencies;
}

/** One setup or removal at a time in this server: two at once would race on the same settings file. */
function oneAtATime<T>(work: () => Promise<T>): Promise<T> {
  const previous = holder.__soldeckAgentToolQueue ?? Promise.resolve();
  const next = previous.catch(() => undefined).then(work);
  holder.__soldeckAgentToolQueue = next.catch(() => undefined);
  return next;
}

/** Which tools are on this computer, for the dialog. Looks at PATH only; starts nothing. */
export function agentToolStatuses(): AgentToolStatus[] {
  const { resolve } = dependencies();
  return AGENT_TOOL_IDS.map(id => {
    let found: boolean;
    try {
      found = resolve(id) !== null;
    } catch {
      found = false;
    }
    return { id, label: AGENT_TOOL_LABELS[id], found };
  });
}

/* ------------------------------------------------------------------ */
/* Setting up and removing                                             */
/* ------------------------------------------------------------------ */

/** The agent address for `origin`, once both it and the key have the only shapes allowed. */
function checkedUrl(origin: string, key: string): string {
  const match = ADDRESS.exec(origin);
  const port = match ? Number(match[1]) : 0;
  if (!match || port < 1 || port > 65_535) throw new AgentToolSetupError('Soldeck does not know its own address on this computer yet. Reload the page and try again.');
  if (!AGENT_KEY_PATTERN.test(key)) throw new AgentToolSetupError('Soldeck could not set up the agent tool.');
  return `${origin}/api/agent/mcp`;
}

/** The output of a failed program for the terminal: short, and never with the key in it. */
function forTerminal(result: ProgramResult, key?: string): string {
  let text = `${result.stderr}`.trim() || `${result.stdout}`.trim();
  if (key) text = text.split(key).join('[agent key]');
  text = text.replace(/soldeck_agent_[A-Za-z0-9_-]+/g, '[agent key]').replace(/Bearer\s+\S+/gi, 'Bearer [hidden]');
  return text.length > 400 ? `${text.slice(0, 400)}…` : text;
}

function logFailure(tool: AgentToolId, step: string, result: ProgramResult, key?: string): void {
  const how = result.code === null ? 'did not finish (it could not start, or ran out of time)' : `ended with code ${result.code}`;
  console.error(`Soldeck could not ${step} in ${AGENT_TOOL_LABELS[tool]}: the program ${how}. ${forTerminal(result, key)}`.trim());
}

async function start(tool: AgentToolId, args: readonly string[]): Promise<ProgramResult> {
  const deps = dependencies();
  const program = deps.resolve(tool);
  if (!program) return { code: null, stdout: '', stderr: `${COMMAND_NAMES[tool]} was not found on PATH.` };
  return deps.run(program.file, [...program.prefix, ...args], { cwd: deps.cwd(), timeoutMs: TIMEOUT_MS });
}

const failedSetup = (tool: AgentToolId, why = '') => new AgentToolSetupError(
  `Soldeck could not add the connection to ${AGENT_TOOL_LABELS[tool]}${why}, so it removed the new key again. `
  + 'You can choose "Another tool" to set it up by hand.');

const NAME = AGENT_TOOL_SERVER_NAME;

/** Codex: is a `soldeck` server listed (by Codex's own reading of its settings), and at which address. */
async function codexEntry(key?: string): Promise<{ listed: boolean; url: string | null }> {
  const result = await start('codex', ['mcp', 'get', NAME, '--json']);
  if (result.code !== 0) return { listed: false, url: null };
  try {
    const parsed = JSON.parse(result.stdout) as { transport?: { url?: unknown } };
    return { listed: true, url: typeof parsed.transport?.url === 'string' ? parsed.transport.url : null };
  } catch {
    logFailure('codex', 'read the soldeck entry', { ...result, stdout: '', stderr: 'The answer was not JSON.' }, key);
    return { listed: true, url: null };
  }
}

async function setUpCodex(url: string, key: string): Promise<void> {
  const deps = dependencies();
  if ((await codexEntry(key)).listed) {
    const removed = await start('codex', ['mcp', 'remove', NAME]);
    if (removed.code !== 0 || (await codexEntry(key)).listed) {
      logFailure('codex', 'remove the old soldeck entry', removed, key);
      throw failedSetup('codex', ' (its old soldeck entry could not be removed)');
    }
  }
  let before;
  try {
    before = appendSoldeckServer(deps.codexConfigFile(), url, key);
  } catch (error) {
    if (error instanceof CodexConfigError) {
      console.error(`Soldeck did not change Codex's settings file: ${error.message}${error.cause ? ` (${String((error.cause as Error).message ?? error.cause)})` : ''}`);
      throw new AgentToolSetupError(`${error.message} It removed the new key again. You can choose "Another tool" to set it up by hand.`, { cause: error });
    }
    throw error;
  }
  const check = await codexEntry(key);
  if (check.listed && check.url === url) return;
  console.error('Soldeck added its entry to Codex\'s settings file, but Codex did not read it back as expected. Soldeck put the file back as it was.');
  try {
    restoreCodexConfig(before);
  } catch (error) {
    console.error(`Soldeck could not put Codex's settings file back: ${(error as Error).message}`);
  }
  throw failedSetup('codex');
}

/**
 * Registers Soldeck in `tool` with this key, replacing any `soldeck` entry already there. Throws
 * `AgentToolSetupError` (a plain sentence) when it did not work; the caller revokes the key.
 */
export async function setUpAgentTool(tool: AgentToolId, origin: string, key: string): Promise<void> {
  const url = checkedUrl(origin, key);
  if (!dependencies().resolve(tool)) {
    throw new AgentToolSetupError(`${AGENT_TOOL_LABELS[tool]} was not found on this computer. You can choose "Another tool" to set it up by hand.`);
  }
  return oneAtATime(async () => {
    if (tool === 'codex') return setUpCodex(url, key);
    const header = `Authorization: Bearer ${key}`;
    // An old entry goes first. When there is none this fails, which is fine: the add below then
    // tells whether the tool took the new one (Claude Code refuses to add over an existing name).
    await start(tool, tool === 'claude-code' ? ['mcp', 'remove', '--scope', 'user', NAME] : ['mcp', 'remove', NAME]);
    const added = await start(tool, tool === 'claude-code'
      ? ['mcp', 'add', '--transport', 'http', '--scope', 'user', NAME, url, '--header', header]
      : ['mcp', 'add', '--header', header, NAME, url]);
    if (added.code !== 0) {
      logFailure(tool, 'add the soldeck connection', added, key);
      throw failedSetup(tool);
    }
  });
}

/**
 * Removes Soldeck's registration from `tool` (when its key is revoked). Best effort: false when
 * it may still be there. An entry that is already gone counts as removed.
 */
export function removeAgentTool(tool: AgentToolId): Promise<boolean> {
  return oneAtATime(async () => {
    try {
      if (!dependencies().resolve(tool)) return false;
      if (tool === 'codex') {
        const removed = await start('codex', ['mcp', 'remove', NAME]);
        if (removed.code !== 0) logFailure('codex', 'remove the soldeck connection', removed);
        return !(await codexEntry()).listed;
      }
      const removed = await start(tool, tool === 'claude-code' ? ['mcp', 'remove', '--scope', 'user', NAME] : ['mcp', 'remove', NAME]);
      if (removed.code === 0) return true;
      // Both tools say so plainly when there was nothing to remove.
      if (/no mcp server named|not found/i.test(`${removed.stdout}\n${removed.stderr}`)) return true;
      logFailure(tool, 'remove the soldeck connection', removed);
      return false;
    } catch (error) {
      console.error(`Soldeck could not remove the soldeck connection from ${AGENT_TOOL_LABELS[tool]}: ${(error as Error).message}`);
      return false;
    }
  });
}
