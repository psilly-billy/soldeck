/**
 * Soldeck sets an agent tool up itself (apps/web/src/agent/agent-tool-setup.ts and codex-config.ts):
 * with a fake program runner for Claude Code, Codex CLI and Antigravity CLI, and Codex's settings
 * file as real files in a folder of this test. No real tool is started (tests/process-guard.ts
 * refuses them).
 */
import { chmodSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { AgentToolId } from '../packages/core/src/agent-tools';
import {
  agentToolStatuses, AgentToolSetupError, removeAgentTool, resolveToolProgram, setAgentToolDependencies, setUpAgentTool, shimTarget,
  type ProgramResult,
} from '../apps/web/src/agent/agent-tool-setup';
import {
  appendSoldeckServer, codexConfigFile, CodexConfigError, mentionsSoldeckServer, restoreCodexConfig,
} from '../apps/web/src/agent/codex-config';

const KEY = `soldeck_agent_${'Ab1_-'.repeat(8)}xyz`;
const OLD_KEY = `soldeck_agent_${'Zz9'.repeat(14)}Q`;
const ORIGIN = 'http://127.0.0.1:59999';
const URL = `${ORIGIN}/api/agent/mcp`;
const FILES: Record<AgentToolId, string> = { 'claude-code': '/fake/claude', codex: '/fake/codex', antigravity: '/fake/agy' };

let folder: string;
let config: string;
let calls: { tool: AgentToolId; args: string[]; cwd: string }[];
/** What the fake Claude Code and Antigravity hold: their `soldeck` entry's header, by tool. */
let entries: Map<AgentToolId, { url: string; header: string }>;
/** `${tool} ${subcommand}` that fail, with what the program says. */
let failing: Map<string, ProgramResult>;
let installed: Set<AgentToolId>;
let codexReadsBack: (url: string | null) => string | null;
let errors: string[];

const ok = (stdout = ''): ProgramResult => ({ code: 0, stdout, stderr: '' });
const failed = (stderr: string): ProgramResult => ({ code: 1, stdout: '', stderr });

/** The soldeck table in Codex's file, as the fake Codex reads it. */
function codexUrl(): string | null {
  let text = '';
  try {
    text = readFileSync(config, 'utf8');
  } catch { /* no file */ }
  return /^\[mcp_servers\.soldeck\]\r?\nurl = "([^"]+)"/m.exec(text)?.[1] ?? null;
}

function fakeRun(file: string, args: readonly string[], { cwd }: { cwd: string }): Promise<ProgramResult> {
  const tool = (Object.keys(FILES) as AgentToolId[]).find(id => FILES[id] === file)!;
  calls.push({ tool, args: [...args], cwd });
  const failure = failing.get(`${tool} ${args[1]}`);
  if (failure) return Promise.resolve(failure);
  if (tool === 'codex') {
    if (args[1] === 'get') {
      const url = codexReadsBack(codexUrl());
      return Promise.resolve(url ? ok(JSON.stringify({ name: 'soldeck', transport: { type: 'streamable_http', url, http_headers: { Authorization: `Bearer ${KEY}` } } }))
        : failed("Error: No MCP server named 'soldeck' found."));
    }
    if (args[1] === 'remove') {
      const text = readFileSync(config, 'utf8');
      writeFileSync(config, text.replace(/\r?\n?\[mcp_servers\.soldeck\]\r?\n[^[]*/, '\n'));
      return Promise.resolve(ok("Removed global MCP server 'soldeck'."));
    }
  }
  if (args[1] === 'remove') {
    if (!entries.delete(tool)) {
      return Promise.resolve(failed(tool === 'claude-code' ? 'No MCP server named "soldeck" in user scope' : 'Error: MCP server "soldeck" not found'));
    }
    return Promise.resolve(ok('Removed'));
  }
  if (args[1] === 'add') {
    if (tool === 'claude-code' && entries.has(tool)) return Promise.resolve(failed('MCP server soldeck already exists in user config'));
    const header = args[args.indexOf('--header') + 1]!;
    entries.set(tool, { url: tool === 'claude-code' ? args[7]! : args.at(-1)!, header });
    return Promise.resolve(ok('Added'));
  }
  return Promise.resolve(failed('unexpected'));
}

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'soldeck-agent-tools-'));
  config = join(folder, 'codex-home', 'config.toml');
  calls = [];
  entries = new Map();
  failing = new Map();
  installed = new Set(['claude-code', 'codex', 'antigravity']);
  codexReadsBack = url => url;
  errors = [];
  vi.spyOn(console, 'error').mockImplementation((...args: unknown[]) => { errors.push(args.map(String).join(' ')); });
  setAgentToolDependencies({
    resolve: tool => (installed.has(tool) ? { file: FILES[tool], prefix: [] } : null),
    run: fakeRun,
    codexConfigFile: () => config,
    cwd: () => folder,
  });
});

afterEach(() => {
  setAgentToolDependencies(null);
  vi.restoreAllMocks();
  rmSync(folder, { recursive: true, force: true });
});

/** Nothing the person or the terminal sees holds the key. */
function expectNoKeyIn(...texts: string[]) {
  for (const text of [...texts, ...errors]) {
    expect(text).not.toContain(KEY);
    expect(text).not.toContain(OLD_KEY);
  }
}

describe('which tools are on this computer', () => {
  test('each tool is reported found or not, by looking it up only', () => {
    installed = new Set(['codex']);
    expect(agentToolStatuses()).toEqual([
      { id: 'claude-code', label: 'Claude Code', found: false },
      { id: 'codex', label: 'Codex CLI', found: true },
      { id: 'antigravity', label: 'Antigravity CLI', found: false },
    ]);
    expect(calls).toEqual([]);
  });
});

describe('Claude Code', () => {
  test('added for this user in every folder (user scope), with the key in a header, by argument array', async () => {
    await setUpAgentTool('claude-code', ORIGIN, KEY);
    expect(calls).toEqual([
      { tool: 'claude-code', args: ['mcp', 'remove', '--scope', 'user', 'soldeck'], cwd: folder },
      { tool: 'claude-code', args: ['mcp', 'add', '--transport', 'http', '--scope', 'user', 'soldeck', URL, '--header', `Authorization: Bearer ${KEY}`], cwd: folder },
    ]);
    expect(entries.get('claude-code')).toEqual({ url: URL, header: `Authorization: Bearer ${KEY}` });
  });

  test('an existing soldeck entry is replaced', async () => {
    entries.set('claude-code', { url: 'http://127.0.0.1:3000/api/agent/mcp', header: `Authorization: Bearer ${OLD_KEY}` });
    await setUpAgentTool('claude-code', ORIGIN, KEY);
    expect(entries.get('claude-code')).toEqual({ url: URL, header: `Authorization: Bearer ${KEY}` });
  });

  test('a failed add is a plain sentence, and the key is in neither it nor the terminal', async () => {
    failing.set('claude-code add', failed(`could not write config for header Authorization: Bearer ${KEY}`));
    const error = await setUpAgentTool('claude-code', ORIGIN, KEY).then(() => new Error('expected a failure'), (caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(AgentToolSetupError);
    expect(error.message).toBe('Soldeck could not add the connection to Claude Code, so it removed the new key again. '
      + 'You can choose "Another tool" to set it up by hand.');
    expect(errors.join('\n')).toMatch(/Claude Code: the program ended with code 1/);
    expectNoKeyIn(error.message);
  });

  test('revoking removes the registration; one already gone counts as removed; a failure is reported, not thrown', async () => {
    entries.set('claude-code', { url: URL, header: `Authorization: Bearer ${KEY}` });
    expect(await removeAgentTool('claude-code')).toBe(true);
    expect(entries.has('claude-code')).toBe(false);
    expect(calls.at(-1)?.args).toEqual(['mcp', 'remove', '--scope', 'user', 'soldeck']);
    expect(await removeAgentTool('claude-code')).toBe(true);
    failing.set('claude-code remove', failed('config file is locked'));
    expect(await removeAgentTool('claude-code')).toBe(false);
    installed.delete('claude-code');
    expect(await removeAgentTool('claude-code')).toBe(false);
    expectNoKeyIn();
  });
});

describe('Antigravity CLI', () => {
  test('added with the header before the name, an existing entry removed first', async () => {
    entries.set('antigravity', { url: URL, header: `Authorization: Bearer ${OLD_KEY}` });
    await setUpAgentTool('antigravity', ORIGIN, KEY);
    expect(calls.map(call => call.args)).toEqual([
      ['mcp', 'remove', 'soldeck'],
      ['mcp', 'add', '--header', `Authorization: Bearer ${KEY}`, 'soldeck', URL],
    ]);
    expect(entries.get('antigravity')).toEqual({ url: URL, header: `Authorization: Bearer ${KEY}` });
  });

  test('a failed add fails; removal is best effort', async () => {
    failing.set('antigravity add', { code: null, stdout: '', stderr: '' });
    await expect(setUpAgentTool('antigravity', ORIGIN, KEY)).rejects.toThrow(/could not add the connection to Antigravity CLI/);
    expect(errors.join('\n')).toMatch(/did not finish/);
    failing.clear();
    await setUpAgentTool('antigravity', ORIGIN, KEY);
    failing.set('antigravity remove', failed('permission denied'));
    expect(await removeAgentTool('antigravity')).toBe(false);
    failing.clear();
    expect(await removeAgentTool('antigravity')).toBe(true);
    expect(await removeAgentTool('antigravity')).toBe(true);
    expectNoKeyIn();
  });
});

describe('Codex CLI', () => {
  const OTHER = '# my settings\nmodel = "o3"\n\n[mcp_servers.other]\nurl = "https://example.com/mcp"\n';

  test('appends one soldeck table after everything that was there, and Codex reads it back', async () => {
    mkdirSync(join(folder, 'codex-home'));
    writeFileSync(config, OTHER);
    await setUpAgentTool('codex', ORIGIN, KEY);
    expect(readFileSync(config, 'utf8')).toBe(`${OTHER}\n[mcp_servers.soldeck]\nurl = "${URL}"\nhttp_headers = { "Authorization" = "Bearer ${KEY}" }\n`);
    // No remove (there was nothing to remove), and the key is never in an argument.
    expect(calls.map(call => call.args)).toEqual([['mcp', 'get', 'soldeck', '--json'], ['mcp', 'get', 'soldeck', '--json']]);
    expect(JSON.stringify(calls)).not.toContain(KEY);
  });

  test('makes the file (and its folder) when Codex has none yet', async () => {
    await setUpAgentTool('codex', ORIGIN, KEY);
    expect(readFileSync(config, 'utf8')).toBe(`[mcp_servers.soldeck]\nurl = "${URL}"\nhttp_headers = { "Authorization" = "Bearer ${KEY}" }\n`);
    if (process.platform !== 'win32') expect(statSync(config).mode & 0o077).toBe(0);
  });

  test('an existing soldeck entry is removed by Codex first, then replaced', async () => {
    mkdirSync(join(folder, 'codex-home'));
    writeFileSync(config, `${OTHER}\n[mcp_servers.soldeck]\nurl = "http://127.0.0.1:3000/api/agent/mcp"\nhttp_headers = { "Authorization" = "Bearer ${OLD_KEY}" }\n`);
    await setUpAgentTool('codex', ORIGIN, KEY);
    expect(calls.map(call => call.args[1])).toEqual(['get', 'remove', 'get', 'get']);
    const text = readFileSync(config, 'utf8');
    expect(text).not.toContain(OLD_KEY);
    expect(text.match(/\[mcp_servers\.soldeck\]/g)).toHaveLength(1);
    expect(text).toContain(`Bearer ${KEY}`);
  });

  test('an old entry Codex cannot remove stops it, and the file is not changed', async () => {
    mkdirSync(join(folder, 'codex-home'));
    const before = `${OTHER}\n[mcp_servers.soldeck]\nurl = "http://127.0.0.1:3000/api/agent/mcp"\n`;
    writeFileSync(config, before);
    failing.set('codex remove', failed('Error: could not write config.toml'));
    await expect(setUpAgentTool('codex', ORIGIN, KEY)).rejects.toThrow(/its old soldeck entry could not be removed/);
    expect(readFileSync(config, 'utf8')).toBe(before);
  });

  test('when Codex does not read the result back, the file is put back byte for byte', async () => {
    mkdirSync(join(folder, 'codex-home'));
    const before = Buffer.from(`\uFEFF${OTHER.replaceAll('\n', '\r\n')}`, 'utf8');
    writeFileSync(config, before);
    codexReadsBack = () => null;
    const error = await setUpAgentTool('codex', ORIGIN, KEY).then(() => new Error('expected a failure'), (caught: unknown) => caught as Error);
    expect(error).toBeInstanceOf(AgentToolSetupError);
    expect(readFileSync(config).equals(before)).toBe(true);
    expectNoKeyIn(error.message);
  });

  test('a settings file that is not text is left alone, with a plain sentence', async () => {
    mkdirSync(join(folder, 'codex-home'));
    const before = Buffer.from([0x6d, 0x6f, 0xff, 0xfe, 0x00, 0x0a]);
    writeFileSync(config, before);
    await expect(setUpAgentTool('codex', ORIGIN, KEY)).rejects.toThrow(
      'Codex\'s settings file is not plain text, so Soldeck did not change it. It removed the new key again. You can choose "Another tool" to set it up by hand.');
    expect(readFileSync(config).equals(before)).toBe(true);
  });

  test('revoking runs Codex\'s own remove; a failure is reported, not thrown', async () => {
    await setUpAgentTool('codex', ORIGIN, KEY);
    expect(await removeAgentTool('codex')).toBe(true);
    expect(codexUrl()).toBeNull();
    expect(calls.at(-2)?.args).toEqual(['mcp', 'remove', 'soldeck']);
    await setUpAgentTool('codex', ORIGIN, KEY);
    failing.set('codex remove', failed('Error: config is locked'));
    expect(await removeAgentTool('codex')).toBe(false);
    expectNoKeyIn();
  });
});

describe('before anything starts', () => {
  test('the address must be this computer\'s, and the key must have the agent key form', async () => {
    for (const origin of ['http://evil.example:3000', 'http://127.0.0.1:3000/x', 'https://127.0.0.1:3000', 'http://127.0.0.1:99999', 'http://127.0.0.1:3000 --scope project', '']) {
      await expect(setUpAgentTool('claude-code', origin, KEY), origin).rejects.toThrow(AgentToolSetupError);
    }
    for (const key of ['', `${KEY} --scope project`, 'soldeck_agent_short', `"${KEY}"`]) {
      await expect(setUpAgentTool('antigravity', ORIGIN, key)).rejects.toThrow(AgentToolSetupError);
    }
    await expect(setUpAgentTool('codex', 'http://localhost:4000', KEY)).resolves.toBeUndefined();
    expect(calls.every(call => call.tool === 'codex')).toBe(true);
  });

  test('a tool that is not installed is refused without starting anything', async () => {
    installed.delete('antigravity');
    await expect(setUpAgentTool('antigravity', ORIGIN, KEY)).rejects.toThrow('Antigravity CLI was not found on this computer.');
    expect(calls).toEqual([]);
  });
});

describe("Codex's settings file, as real files", () => {
  const table = (eol: string) => `[mcp_servers.soldeck]${eol}url = "${URL}"${eol}http_headers = { "Authorization" = "Bearer ${KEY}" }${eol}`;
  const write = (bytes: string | Buffer) => {
    mkdirSync(join(folder, 'codex-home'), { recursive: true });
    writeFileSync(config, bytes);
  };

  test('an empty file gets the table alone', () => {
    write('');
    expect(appendSoldeckServer(config, URL, KEY).bytes?.length).toBe(0);
    expect(readFileSync(config, 'utf8')).toBe(table('\n'));
  });

  test('other servers stay exactly as they were, in POSIX and in Windows line endings', () => {
    for (const eol of ['\n', '\r\n']) {
      const before = ['# keep this comment', 'model = "o3"   # and this', '', '[mcp_servers.other]', 'url = "https://example.com/mcp"',
        '[mcp_servers.other.http_headers]', 'X-Region = "eu"', ''].join(eol);
      write(before);
      const saved = appendSoldeckServer(config, URL, KEY);
      const after = readFileSync(config);
      expect(after.subarray(0, Buffer.byteLength(before)).toString('utf8')).toBe(before);
      expect(after.toString('utf8')).toBe(`${before}${eol}${table(eol)}`);
      expect(saved.bytes?.toString('utf8')).toBe(before);
      restoreCodexConfig(saved);
      expect(readFileSync(config, 'utf8')).toBe(before);
    }
  });

  test('a file without a last line break, or with a byte order mark, keeps both', () => {
    write('\uFEFFmodel = "o3"');
    appendSoldeckServer(config, URL, KEY);
    expect(readFileSync(config, 'utf8')).toBe(`\uFEFFmodel = "o3"\n\n${table('\n')}`);
  });

  test('an existing soldeck entry, in any form, stops it: Soldeck does not guess', () => {
    for (const before of [
      `[mcp_servers.soldeck]\nurl = "x"\n`,
      `[mcp_servers."soldeck"]\nurl = "x"\n`,
      `[ mcp_servers . 'soldeck' . http_headers ]\nA = "b"\n`,
      `mcp_servers.soldeck.url = "x"\n`,
      `[mcp_servers]\nsoldeck = { url = "x" }\n`,
    ]) {
      expect(mentionsSoldeckServer(before), before).toBe(true);
      write(before);
      expect(() => appendSoldeckServer(config, URL, KEY), before).toThrow(CodexConfigError);
      expect(readFileSync(config, 'utf8')).toBe(before);
    }
    expect(mentionsSoldeckServer('[mcp_servers.soldeck-two]\nurl = "x"\n# soldeck = old\n')).toBe(false);
  });

  test('servers written as one inline table, or a file that is not text, stop it', () => {
    write('mcp_servers = { other = { url = "x" } }\n');
    expect(() => appendSoldeckServer(config, URL, KEY)).toThrow(/in a form Soldeck does not change/);
    for (const bytes of [Buffer.from([0xc3, 0x28]), Buffer.from('model = "o3"\u0000\n')]) {
      write(bytes);
      expect(() => appendSoldeckServer(config, URL, KEY)).toThrow(/not plain text/);
      expect(readFileSync(config).equals(bytes)).toBe(true);
    }
  });

  test('a missing file is made, and taken away again on undo', () => {
    const saved = appendSoldeckServer(config, URL, KEY);
    expect(saved.bytes).toBeNull();
    restoreCodexConfig(saved);
    expect(() => statSync(config)).toThrow();
  });

  test.skipIf(process.platform === 'win32')('keeps the file\'s permissions', () => {
    write('model = "o3"\n');
    chmodSync(config, 0o640);
    appendSoldeckServer(config, URL, KEY);
    expect(statSync(config).mode & 0o777).toBe(0o640);
  });

  test('the file is in CODEX_HOME, else in ~/.codex; a relative CODEX_HOME is refused', () => {
    expect(codexConfigFile({ CODEX_HOME: join(folder, 'ch') }, '/home/me')).toBe(join(folder, 'ch', 'config.toml'));
    expect(codexConfigFile({}, join(folder, 'me'))).toBe(join(folder, 'me', '.codex', 'config.toml'));
    expect(() => codexConfigFile({ CODEX_HOME: 'relative/codex' }, '/home/me')).toThrow(CodexConfigError);
  });
});

describe('finding the program without a shell', () => {
  test('an npm shim is read for the program it really starts, inside its own folder only', () => {
    const folderPath = String.raw`C:\Users\me\AppData\Roaming\npm`;
    const claude = '@ECHO off\r\nGOTO start\r\n:find_dp0\r\nSET dp0=%~dp0\r\nEXIT /b\r\n:start\r\nSETLOCAL\r\nCALL :find_dp0\r\n'
      + '"%dp0%\\node_modules\\@anthropic-ai\\claude-code\\bin\\claude.exe"   %*\r\n';
    expect(shimTarget(claude, folderPath, 'node.exe')).toEqual({
      file: String.raw`C:\Users\me\AppData\Roaming\npm\node_modules\@anthropic-ai\claude-code\bin\claude.exe`, prefix: [] });
    const codex = '@ECHO off\r\n:start\r\nIF EXIST "%dp0%\\node.exe" (\r\n  SET "_prog=%dp0%\\node.exe"\r\n) ELSE (\r\n  SET "_prog=node"\r\n)\r\n\r\n'
      + 'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\@openai\\codex\\bin\\codex.js" %*\r\n';
    expect(shimTarget(codex, folderPath, String.raw`C:\node\node.exe`)).toEqual({
      file: String.raw`C:\node\node.exe`, prefix: [String.raw`C:\Users\me\AppData\Roaming\npm\node_modules\@openai\codex\bin\codex.js`] });
    expect(shimTarget('"%dp0%\\..\\..\\evil.exe" %*', folderPath, 'node.exe')).toBeNull();
    expect(shimTarget('@powershell -File "%~dp0\\claude.ps1" %*', folderPath, 'node.exe')).toBeNull();
  });

  test('PATH is searched in order, absolute folders only; a tool that is not there is not found', () => {
    const first = join(folder, 'bin-a');
    const second = join(folder, 'bin-b');
    mkdirSync(first);
    mkdirSync(second);
    if (process.platform === 'win32') {
      writeFileSync(join(second, 'codex.exe'), '');
      writeFileSync(join(first, 'claude.cmd'), '"%dp0%\\pkg\\claude.exe" %*\r\n');
      mkdirSync(join(first, 'pkg'));
      writeFileSync(join(first, 'pkg', 'claude.exe'), '');
      writeFileSync(join(first, 'agy.cmd'), '@echo off\r\nstart something %*\r\n');
      const env = { Path: ['relative\\bin', first, second].join(';'), PATHEXT: '.COM;.EXE;.BAT;.CMD;.PS1' };
      expect(resolveToolProgram('codex', env, 'win32')).toEqual({ file: join(second, 'codex.exe'), prefix: [] });
      expect(resolveToolProgram('claude-code', env, 'win32')).toEqual({ file: join(first, 'pkg', 'claude.exe'), prefix: [] });
      // A shim Soldeck cannot read for its target is not started through a shell: the tool counts as not found.
      expect(resolveToolProgram('antigravity', env, 'win32')).toBeNull();
    } else {
      writeFileSync(join(second, 'codex'), '#!/bin/sh\n');
      chmodSync(join(second, 'codex'), 0o755);
      writeFileSync(join(first, 'agy'), 'not executable');
      chmodSync(join(first, 'agy'), 0o644);
      const env = { PATH: ['relative/bin', first, second].join(':') };
      expect(resolveToolProgram('codex', env, 'linux')).toEqual({ file: join(second, 'codex'), prefix: [] });
      expect(resolveToolProgram('antigravity', env, 'linux')).toBeNull();
      expect(resolveToolProgram('claude-code', env, 'linux')).toBeNull();
    }
  });
});
