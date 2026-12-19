/**
 * Codex CLI keeps its MCP servers in `config.toml` (in `CODEX_HOME`, else `~/.codex`). Its own
 * `codex mcp add` cannot store a fixed header: it takes the key from an environment variable,
 * which the person would have to set by hand. Codex's documented form for a fixed header is
 *
 *   [mcp_servers.soldeck]
 *   url = "http://127.0.0.1:3000/api/agent/mcp"
 *   http_headers = { "Authorization" = "Bearer soldeck_agent_..." }
 *
 * so Soldeck appends exactly that table, and nothing else, at the end of the file. Every byte that
 * was there stays as it was (comments, order, line endings, a byte order mark). The file is
 * replaced in one step (a new file, then a rename), so Codex reads the old file or the new one,
 * never half of one. Soldeck does not guess: a file that is not text, an existing `soldeck` entry
 * (the caller removes one with `codex mcp remove soldeck` first) or an `mcp_servers` written as one
 * inline table stops it. Removal is left to Codex's own `codex mcp remove soldeck`.
 */
import { randomBytes } from 'node:crypto';
import { chmodSync, mkdirSync, readFileSync, realpathSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join } from 'node:path';

/** Soldeck refused to change Codex's settings file: a plain sentence, without the key. */
export class CodexConfigError extends Error {
  constructor(message: string, options?: { cause?: unknown }) {
    super(message, options);
    this.name = 'CodexConfigError';
  }
}

/** Where Codex reads its settings: `CODEX_HOME/config.toml`, else `~/.codex/config.toml`. */
export function codexConfigFile(env: Readonly<Record<string, string | undefined>> = process.env, home: string = homedir()): string {
  const codexHome = env.CODEX_HOME?.trim();
  if (codexHome) {
    if (!isAbsolute(codexHome)) throw new CodexConfigError('CODEX_HOME is not a full folder path, so Soldeck does not know where Codex keeps its settings.');
    return join(codexHome, 'config.toml');
  }
  return join(home, '.codex', 'config.toml');
}

const SOLDECK_KEY = String.raw`(?:soldeck|"soldeck"|'soldeck')`;
/** `[mcp_servers.soldeck]`, `[mcp_servers.soldeck.x]`, `mcp_servers.soldeck.url = ...`, or `soldeck = {...}` in `[mcp_servers]`. */
const SOLDECK_ENTRY = [
  new RegExp(String.raw`^[ \t]*\[[ \t]*mcp_servers[ \t]*\.[ \t]*${SOLDECK_KEY}[ \t]*[\].]`, 'm'),
  new RegExp(String.raw`^[ \t]*mcp_servers[ \t]*\.[ \t]*${SOLDECK_KEY}[ \t]*[.=]`, 'm'),
  new RegExp(String.raw`^[ \t]*${SOLDECK_KEY}[ \t]*[.=]`, 'm'),
];
/** `mcp_servers = { ... }`: an inline table cannot take another table after it. */
const INLINE_SERVERS = /^[ \t]*mcp_servers[ \t]*=/m;

/** The file's text, or a refusal when it is not UTF-8 text. */
function textOf(bytes: Buffer): string {
  let text: string;
  try {
    text = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch (error) {
    throw new CodexConfigError("Codex's settings file is not plain text, so Soldeck did not change it.", { cause: error });
  }
  if (text.includes('\u0000')) throw new CodexConfigError("Codex's settings file is not plain text, so Soldeck did not change it.");
  return text;
}

/** Whether the text already holds a `soldeck` server entry (in any form Soldeck recognises). */
export function mentionsSoldeckServer(text: string): boolean {
  return SOLDECK_ENTRY.some(pattern => pattern.test(text));
}

/** The table Soldeck appends, in the file's own line endings, starting on a line of its own. */
export function soldeckTable(existing: string, url: string, key: string): string {
  const eol = existing.includes('\r\n') ? '\r\n' : '\n';
  const lines = [
    '[mcp_servers.soldeck]',
    `url = ${JSON.stringify(url)}`,
    `http_headers = { "Authorization" = ${JSON.stringify(`Bearer ${key}`)} }`,
  ];
  const lead = existing.length === 0 || /^\uFEFF?$/.test(existing) ? ''
    : existing.endsWith('\n') ? eol : `${eol}${eol}`;
  return `${lead}${lines.join(eol)}${eol}`;
}

/** What was there before Soldeck appended its table: `null` when there was no file. */
export interface CodexConfigBefore {
  file: string;
  bytes: Buffer | null;
}

/** Writes `bytes` to `file` in one step, keeping `mode` (a new file is private to this user). */
function replaceFile(file: string, bytes: Buffer, mode: number): void {
  const temporary = join(dirname(file), `.config.toml.soldeck-${process.pid}-${randomBytes(6).toString('hex')}.tmp`);
  try {
    writeFileSync(temporary, bytes, { flag: 'wx', mode });
    chmodSync(temporary, mode);
    renameSync(temporary, file);
  } catch (error) {
    try { unlinkSync(temporary); } catch { /* already gone */ }
    throw new CodexConfigError("Soldeck could not save Codex's settings file.", { cause: error });
  }
}

/** The file (its real path, through a link) and what it holds now; none when it does not exist yet. */
function readExisting(configFile: string): { file: string; before: Buffer | null; mode: number } {
  try {
    const file = realpathSync(configFile);
    return { file, before: readFileSync(file), mode: statSync(file).mode & 0o777 };
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') {
      throw new CodexConfigError("Soldeck could not read Codex's settings file.", { cause: error });
    }
    return { file: configFile, before: null, mode: 0o600 };
  }
}

/**
 * Appends Soldeck's table to Codex's settings file and returns what was there before, so the
 * caller can put it back if Codex then cannot read the result. `url` and `key` were checked by the
 * caller (agent-tool-setup.ts); they hold no quote or line break.
 */
export function appendSoldeckServer(configFile: string, url: string, key: string): CodexConfigBefore {
  const { file, before, mode } = readExisting(configFile);
  const text = before ? textOf(before) : '';
  if (mentionsSoldeckServer(text)) {
    throw new CodexConfigError("Codex's settings file still has a soldeck entry that Codex could not remove, so Soldeck did not change it.");
  }
  if (INLINE_SERVERS.test(text)) {
    throw new CodexConfigError("Codex's settings file lists its servers in a form Soldeck does not change, so Soldeck did not change it.");
  }
  const addition = Buffer.from(soldeckTable(text, url, key), 'utf8');
  if (!before) {
    try {
      mkdirSync(dirname(file), { recursive: true, mode: 0o700 });
    } catch (error) {
      throw new CodexConfigError("Soldeck could not make Codex's settings folder.", { cause: error });
    }
  }
  replaceFile(file, before ? Buffer.concat([before, addition]) : addition, mode);
  return { file, bytes: before };
}

/** Puts back what `appendSoldeckServer` found, byte for byte (or removes the file it made). */
export function restoreCodexConfig(before: CodexConfigBefore): void {
  if (before.bytes === null) {
    try {
      unlinkSync(before.file);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw new CodexConfigError("Soldeck could not undo its change to Codex's settings file.", { cause: error });
    }
    return;
  }
  let mode = 0o600;
  try {
    mode = statSync(before.file).mode & 0o777;
  } catch { /* gone: write it back private */ }
  replaceFile(before.file, before.bytes, mode);
}
