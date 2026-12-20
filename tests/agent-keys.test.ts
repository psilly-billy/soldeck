/**
 * The agent key store (packages/core/src/agent-keys.ts): keys in a file next to the access key, as
 * hashes only, checked without the database, gone at once when revoked and all gone when the
 * access key is reset.
 */
import { chmodSync, existsSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  AGENT_KEY_PATTERN, AgentKeyError, claimAgentKeys, createAgentKey, deleteAllAgentKeys, findAgentKeyByPresentedKey, listAgentKeys,
  recordAgentKeySetUp, revokeAgentKey, unclaimedAgentKeyProjects,
} from '../packages/core/src/agent-keys';
import { AGENT_KEYS_FILE, forgetCachedAccessKey, readOrCreateAccessKey, resetAccessKey } from '../packages/core/src/local-access-key';

const PROJECT = '00000000-0000-4000-8000-0000000000a1';
const PORT = 3000;
let folder: string;

beforeEach(() => {
  folder = mkdtempSync(join(tmpdir(), 'soldeck-agent-keys-'));
});
afterEach(() => {
  forgetCachedAccessKey();
  rmSync(folder, { recursive: true, force: true });
});

describe('agent keys', () => {
  test('a new key is returned once; only its hash is stored, next to the access key', () => {
    const { record, key } = createAgentKey({ name: 'Claude Code', projectId: PROJECT, mayReadLogs: true }, PORT, folder);
    expect(key).toMatch(AGENT_KEY_PATTERN);
    expect(record).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: 'Claude Code', projectId: PROJECT, mayReadVariableValues: false,
      mayReadLogs: true, createdAt: expect.any(String),
    });
    // The install it belongs to is in the file, not in what is shown.
    expect(JSON.parse(readFileSync(join(folder, AGENT_KEYS_FILE), 'utf8')).keys[0].port).toBe(PORT);
    expect(record).not.toHaveProperty('keyHash');
    const stored = readFileSync(join(folder, AGENT_KEYS_FILE), 'utf8');
    expect(stored).not.toContain(key);
    expect(stored).not.toContain(key.slice('soldeck_agent_'.length));
    expect(JSON.parse(stored).keys[0].keyHash).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== 'win32') expect(statSync(join(folder, AGENT_KEYS_FILE)).mode & 0o077).toBe(0);
  });

  test('the presented key finds its record; anything else finds nothing', () => {
    const first = createAgentKey({ name: 'one', projectId: PROJECT }, PORT, folder);
    const second = createAgentKey({ name: 'two', projectId: PROJECT, mayReadVariableValues: true }, PORT, folder);
    expect(findAgentKeyByPresentedKey(first.key, PORT, {}, folder)?.id).toBe(first.record.id);
    expect(findAgentKeyByPresentedKey(second.key, PORT, {}, folder)?.mayReadVariableValues).toBe(true);
    const near = `${first.key.slice(0, -1)}${first.key.endsWith('A') ? 'B' : 'A'}`;
    for (const wrong of [near, '', first.key.slice('soldeck_agent_'.length), `${first.key} `, first.key.toUpperCase(), readOrCreateAccessKey(folder)]) {
      expect(findAgentKeyByPresentedKey(wrong, PORT, {}, folder), wrong).toBeNull();
    }
    expect(listAgentKeys(PORT, folder).map(entry => entry.name)).toEqual(['one', 'two']);
    expect(listAgentKeys(PORT, folder).every(entry => !('keyHash' in entry))).toBe(true);
  });

  test('a revoked key stops at once; the others keep working', () => {
    const first = createAgentKey({ name: 'one', projectId: PROJECT }, PORT, folder);
    const second = createAgentKey({ name: 'two', projectId: PROJECT }, PORT, folder);
    expect(revokeAgentKey(first.record.id, PORT, folder)).toBe(true);
    expect(findAgentKeyByPresentedKey(first.key, PORT, {}, folder)).toBeNull();
    expect(findAgentKeyByPresentedKey(second.key, PORT, {}, folder)?.id).toBe(second.record.id);
    expect(revokeAgentKey(first.record.id, PORT, folder)).toBe(false);
    deleteAllAgentKeys(folder);
    expect(findAgentKeyByPresentedKey(second.key, PORT, {}, folder)).toBeNull();
    expect(listAgentKeys(PORT, folder)).toEqual([]);
    deleteAllAgentKeys(folder);
  });

  test('the tool Soldeck set a key up in is noted; a newer key set up in the same tool takes the note over', () => {
    const first = createAgentKey({ name: 'one', projectId: PROJECT }, PORT, folder);
    const second = createAgentKey({ name: 'two', projectId: PROJECT }, PORT, folder);
    const third = createAgentKey({ name: 'three', projectId: PROJECT }, PORT, folder);
    expect(recordAgentKeySetUp(first.record.id, 'codex', PORT, folder)).toBe(true);
    expect(recordAgentKeySetUp(third.record.id, 'claude-code', PORT, folder)).toBe(true);
    expect(listAgentKeys(PORT, folder).map(entry => [entry.name, entry.setUpIn])).toEqual([['one', 'codex'], ['two', undefined], ['three', 'claude-code']]);
    // The tool's one soldeck entry now holds the second key: revoking the first must not touch it.
    expect(recordAgentKeySetUp(second.record.id, 'codex', PORT, folder)).toBe(true);
    expect(listAgentKeys(PORT, folder).map(entry => [entry.name, entry.setUpIn])).toEqual([['one', undefined], ['two', 'codex'], ['three', 'claude-code']]);
    expect(listAgentKeys(PORT, folder)[0]).not.toHaveProperty('setUpIn');
    expect(findAgentKeyByPresentedKey(second.key, PORT, {}, folder)?.setUpIn).toBe('codex');
    expect(recordAgentKeySetUp('00000000-0000-4000-8000-0000000000ff', 'codex', PORT, folder)).toBe(false);
    expect(() => recordAgentKeySetUp(first.record.id, 'vim' as never, PORT, folder)).toThrow(AgentKeyError);
    // A record from before the field existed stays valid; an unknown tool in the file is damage.
    const file = join(folder, AGENT_KEYS_FILE);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { keys: Record<string, unknown>[] };
    writeFileSync(file, JSON.stringify({ version: 1, keys: [{ ...stored.keys[0], setUpIn: 'vim' }] }));
    expect(() => listAgentKeys(PORT, folder)).toThrow(AgentKeyError);
  });

  test('resetting the access key deletes every agent key', () => {
    readOrCreateAccessKey(folder);
    const { key } = createAgentKey({ name: 'one', projectId: PROJECT }, PORT, folder);
    resetAccessKey(folder);
    expect(existsSync(join(folder, AGENT_KEYS_FILE))).toBe(false);
    expect(findAgentKeyByPresentedKey(key, PORT, {}, folder)).toBeNull();
  });

  test('a name and a project are required, in plain form', () => {
    for (const name of ['', '   ', 'x'.repeat(41), 'line\nbreak', 'right\u202eleft', 'zero\u200bwidth']) {
      expect(() => createAgentKey({ name, projectId: PROJECT }, PORT, folder), JSON.stringify(name)).toThrow(AgentKeyError);
    }
    expect(() => createAgentKey({ name: 'ok', projectId: 'not-a-project' }, PORT, folder)).toThrow(AgentKeyError);
    expect(createAgentKey({ name: `  ${'x'.repeat(40)}  `, projectId: PROJECT }, PORT, folder).record.name).toBe('x'.repeat(40));
  });

  test('a damaged file lets no key in and is not overwritten', () => {
    const { key } = createAgentKey({ name: 'one', projectId: PROJECT }, PORT, folder);
    const file = join(folder, AGENT_KEYS_FILE);
    for (const damaged of ['{', '[]', '{"version":2,"keys":[]}', '{"version":1,"keys":[{"id":"x"}]}']) {
      writeFileSync(file, damaged);
      expect(findAgentKeyByPresentedKey(key, PORT, {}, folder)).toBeNull();
      expect(() => createAgentKey({ name: 'two', projectId: PROJECT }, PORT, folder)).toThrow(AgentKeyError);
      expect(readFileSync(file, 'utf8')).toBe(damaged);
    }
  });

  test.skipIf(process.platform === 'win32')('a file other users can write, or only read, lets no key in', () => {
    const { key } = createAgentKey({ name: 'one', projectId: PROJECT }, PORT, folder);
    for (const mode of [0o622, 0o644, 0o640, 0o604]) {
      chmodSync(join(folder, AGENT_KEYS_FILE), mode);
      expect(findAgentKeyByPresentedKey(key, PORT, {}, folder), mode.toString(8)).toBeNull();
      expect(() => listAgentKeys(PORT, folder), mode.toString(8)).toThrow(AgentKeyError);
    }
  });

  test.skipIf(process.platform === 'win32')('reading holds the folder to the access key\'s standard: open to others, it is made private first', () => {
    const { key } = createAgentKey({ name: 'one', projectId: PROJECT }, PORT, folder);
    chmodSync(folder, 0o777);
    expect(findAgentKeyByPresentedKey(key, PORT, {}, folder)).not.toBeNull();
    expect(statSync(folder).mode & 0o077).toBe(0);
  });
});

describe('two installs of one user share the folder, not their keys', () => {
  const OTHER_PORT = 3611;
  const OTHER_PROJECT = '00000000-0000-4000-8000-0000000000b2';

  test('each install lists, accepts and revokes only its own keys', () => {
    const mine = createAgentKey({ name: 'mine', projectId: PROJECT }, PORT, folder);
    const theirs = createAgentKey({ name: 'theirs', projectId: OTHER_PROJECT }, OTHER_PORT, folder);
    expect(listAgentKeys(PORT, folder).map(entry => entry.name)).toEqual(['mine']);
    expect(listAgentKeys(OTHER_PORT, folder).map(entry => entry.name)).toEqual(['theirs']);
    expect(findAgentKeyByPresentedKey(theirs.key, PORT, {}, folder)).toBeNull();
    expect(findAgentKeyByPresentedKey(theirs.key, PORT, { unclaimed: true }, folder)).toBeNull();
    expect(findAgentKeyByPresentedKey(mine.key, OTHER_PORT, {}, folder)).toBeNull();
    // A revoke in one install cannot cut the other one off.
    expect(revokeAgentKey(theirs.record.id, PORT, folder)).toBe(false);
    expect(recordAgentKeySetUp(theirs.record.id, 'codex', PORT, folder)).toBe(false);
    expect(findAgentKeyByPresentedKey(theirs.key, OTHER_PORT, {}, folder)?.id).toBe(theirs.record.id);
    // Not knowing its own port yet, an install has no keys and makes none.
    expect(listAgentKeys(null, folder)).toEqual([]);
    expect(findAgentKeyByPresentedKey(mine.key, null, { unclaimed: true }, folder)).toBeNull();
    expect(() => createAgentKey({ name: 'nowhere', projectId: PROJECT }, null, folder)).toThrow(AgentKeyError);
  });

  test('setting a key up in a tool takes the note from the other install\'s key too: the tool holds one connection', () => {
    const mine = createAgentKey({ name: 'mine', projectId: PROJECT }, PORT, folder);
    const theirs = createAgentKey({ name: 'theirs', projectId: OTHER_PROJECT }, OTHER_PORT, folder);
    expect(recordAgentKeySetUp(mine.record.id, 'claude-code', PORT, folder)).toBe(true);
    expect(recordAgentKeySetUp(theirs.record.id, 'claude-code', OTHER_PORT, folder)).toBe(true);
    // Revoking "mine" must not remove the connection that now holds the other install's key.
    expect(listAgentKeys(PORT, folder)[0]).not.toHaveProperty('setUpIn');
  });

  test('keys from before: each install claims those whose project its database holds; until then none lists them', () => {
    // The file as an earlier version wrote it for two installs: no port on any key.
    const mine = createAgentKey({ name: 'mine', projectId: PROJECT }, PORT, folder);
    const theirs = createAgentKey({ name: 'theirs', projectId: OTHER_PROJECT }, PORT, folder);
    const file = join(folder, AGENT_KEYS_FILE);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { version: number; keys: Record<string, unknown>[] };
    writeFileSync(file, JSON.stringify({ version: 1, keys: stored.keys.map(({ port: _port, ...rest }) => rest) }));

    expect(listAgentKeys(PORT, folder)).toEqual([]);
    expect(unclaimedAgentKeyProjects(folder).sort()).toEqual([PROJECT, OTHER_PROJECT].sort());
    // The checks in front of the agent address let an unclaimed key through; the address itself waits for the claim.
    expect(findAgentKeyByPresentedKey(mine.key, PORT, { unclaimed: true }, folder)?.id).toBe(mine.record.id);
    expect(findAgentKeyByPresentedKey(mine.key, PORT, {}, folder)).toBeNull();

    expect(claimAgentKeys(PORT, new Set([PROJECT]), folder)).toBe(1);
    expect(listAgentKeys(PORT, folder).map(entry => entry.name)).toEqual(['mine']);
    expect(findAgentKeyByPresentedKey(mine.key, PORT, {}, folder)?.id).toBe(mine.record.id);
    // The other install's key stays unclaimed: this install neither lists nor takes it.
    expect(findAgentKeyByPresentedKey(theirs.key, PORT, {}, folder)).toBeNull();
    expect(unclaimedAgentKeyProjects(folder)).toEqual([OTHER_PROJECT]);

    expect(claimAgentKeys(OTHER_PORT, new Set([OTHER_PROJECT]), folder)).toBe(1);
    expect(listAgentKeys(OTHER_PORT, folder).map(entry => entry.name)).toEqual(['theirs']);
    expect(findAgentKeyByPresentedKey(theirs.key, OTHER_PORT, {}, folder)?.id).toBe(theirs.record.id);
    expect(unclaimedAgentKeyProjects(folder)).toEqual([]);
    // A claimed key stays where it is.
    expect(claimAgentKeys(PORT, new Set([OTHER_PROJECT]), folder)).toBe(0);
    expect(listAgentKeys(PORT, folder).map(entry => entry.name)).toEqual(['mine']);
  });
});
