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
  AGENT_KEY_PATTERN, AgentKeyError, createAgentKey, deleteAllAgentKeys, findAgentKeyByPresentedKey, listAgentKeys, recordAgentKeySetUp,
  revokeAgentKey,
} from '../packages/core/src/agent-keys';
import { AGENT_KEYS_FILE, forgetCachedAccessKey, readOrCreateAccessKey, resetAccessKey } from '../packages/core/src/local-access-key';

const PROJECT = '00000000-0000-4000-8000-0000000000a1';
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
    const { record, key } = createAgentKey({ name: 'Claude Code', projectId: PROJECT, mayReadLogs: true }, folder);
    expect(key).toMatch(AGENT_KEY_PATTERN);
    expect(record).toEqual({
      id: expect.stringMatching(/^[0-9a-f-]{36}$/), name: 'Claude Code', projectId: PROJECT, mayReadVariableValues: false,
      mayReadLogs: true, createdAt: expect.any(String),
    });
    expect(record).not.toHaveProperty('keyHash');
    const stored = readFileSync(join(folder, AGENT_KEYS_FILE), 'utf8');
    expect(stored).not.toContain(key);
    expect(stored).not.toContain(key.slice('soldeck_agent_'.length));
    expect(JSON.parse(stored).keys[0].keyHash).toMatch(/^[0-9a-f]{64}$/);
    if (process.platform !== 'win32') expect(statSync(join(folder, AGENT_KEYS_FILE)).mode & 0o077).toBe(0);
  });

  test('the presented key finds its record; anything else finds nothing', () => {
    const first = createAgentKey({ name: 'one', projectId: PROJECT }, folder);
    const second = createAgentKey({ name: 'two', projectId: PROJECT, mayReadVariableValues: true }, folder);
    expect(findAgentKeyByPresentedKey(first.key, folder)?.id).toBe(first.record.id);
    expect(findAgentKeyByPresentedKey(second.key, folder)?.mayReadVariableValues).toBe(true);
    const near = `${first.key.slice(0, -1)}${first.key.endsWith('A') ? 'B' : 'A'}`;
    for (const wrong of [near, '', first.key.slice('soldeck_agent_'.length), `${first.key} `, first.key.toUpperCase(), readOrCreateAccessKey(folder)]) {
      expect(findAgentKeyByPresentedKey(wrong, folder), wrong).toBeNull();
    }
    expect(listAgentKeys(folder).map(entry => entry.name)).toEqual(['one', 'two']);
    expect(listAgentKeys(folder).every(entry => !('keyHash' in entry))).toBe(true);
  });

  test('a revoked key stops at once; the others keep working', () => {
    const first = createAgentKey({ name: 'one', projectId: PROJECT }, folder);
    const second = createAgentKey({ name: 'two', projectId: PROJECT }, folder);
    expect(revokeAgentKey(first.record.id, folder)).toBe(true);
    expect(findAgentKeyByPresentedKey(first.key, folder)).toBeNull();
    expect(findAgentKeyByPresentedKey(second.key, folder)?.id).toBe(second.record.id);
    expect(revokeAgentKey(first.record.id, folder)).toBe(false);
    deleteAllAgentKeys(folder);
    expect(findAgentKeyByPresentedKey(second.key, folder)).toBeNull();
    expect(listAgentKeys(folder)).toEqual([]);
    deleteAllAgentKeys(folder);
  });

  test('the tool Soldeck set a key up in is noted; a newer key set up in the same tool takes the note over', () => {
    const first = createAgentKey({ name: 'one', projectId: PROJECT }, folder);
    const second = createAgentKey({ name: 'two', projectId: PROJECT }, folder);
    const third = createAgentKey({ name: 'three', projectId: PROJECT }, folder);
    expect(recordAgentKeySetUp(first.record.id, 'codex', folder)).toBe(true);
    expect(recordAgentKeySetUp(third.record.id, 'claude-code', folder)).toBe(true);
    expect(listAgentKeys(folder).map(entry => [entry.name, entry.setUpIn])).toEqual([['one', 'codex'], ['two', undefined], ['three', 'claude-code']]);
    // The tool's one soldeck entry now holds the second key: revoking the first must not touch it.
    expect(recordAgentKeySetUp(second.record.id, 'codex', folder)).toBe(true);
    expect(listAgentKeys(folder).map(entry => [entry.name, entry.setUpIn])).toEqual([['one', undefined], ['two', 'codex'], ['three', 'claude-code']]);
    expect(listAgentKeys(folder)[0]).not.toHaveProperty('setUpIn');
    expect(findAgentKeyByPresentedKey(second.key, folder)?.setUpIn).toBe('codex');
    expect(recordAgentKeySetUp('00000000-0000-4000-8000-0000000000ff', 'codex', folder)).toBe(false);
    expect(() => recordAgentKeySetUp(first.record.id, 'vim' as never, folder)).toThrow(AgentKeyError);
    // A record from before the field existed stays valid; an unknown tool in the file is damage.
    const file = join(folder, AGENT_KEYS_FILE);
    const stored = JSON.parse(readFileSync(file, 'utf8')) as { keys: Record<string, unknown>[] };
    writeFileSync(file, JSON.stringify({ version: 1, keys: [{ ...stored.keys[0], setUpIn: 'vim' }] }));
    expect(() => listAgentKeys(folder)).toThrow(AgentKeyError);
  });

  test('resetting the access key deletes every agent key', () => {
    readOrCreateAccessKey(folder);
    const { key } = createAgentKey({ name: 'one', projectId: PROJECT }, folder);
    resetAccessKey(folder);
    expect(existsSync(join(folder, AGENT_KEYS_FILE))).toBe(false);
    expect(findAgentKeyByPresentedKey(key, folder)).toBeNull();
  });

  test('a name and a project are required, in plain form', () => {
    for (const name of ['', '   ', 'x'.repeat(41), 'line\nbreak', 'right\u202eleft', 'zero\u200bwidth']) {
      expect(() => createAgentKey({ name, projectId: PROJECT }, folder), JSON.stringify(name)).toThrow(AgentKeyError);
    }
    expect(() => createAgentKey({ name: 'ok', projectId: 'not-a-project' }, folder)).toThrow(AgentKeyError);
    expect(createAgentKey({ name: `  ${'x'.repeat(40)}  `, projectId: PROJECT }, folder).record.name).toBe('x'.repeat(40));
  });

  test('a damaged file lets no key in and is not overwritten', () => {
    const { key } = createAgentKey({ name: 'one', projectId: PROJECT }, folder);
    const file = join(folder, AGENT_KEYS_FILE);
    for (const damaged of ['{', '[]', '{"version":2,"keys":[]}', '{"version":1,"keys":[{"id":"x"}]}']) {
      writeFileSync(file, damaged);
      expect(findAgentKeyByPresentedKey(key, folder)).toBeNull();
      expect(() => createAgentKey({ name: 'two', projectId: PROJECT }, folder)).toThrow(AgentKeyError);
      expect(readFileSync(file, 'utf8')).toBe(damaged);
    }
  });

  test.skipIf(process.platform === 'win32')('a file other users can write, or only read, lets no key in', () => {
    const { key } = createAgentKey({ name: 'one', projectId: PROJECT }, folder);
    for (const mode of [0o622, 0o644, 0o640, 0o604]) {
      chmodSync(join(folder, AGENT_KEYS_FILE), mode);
      expect(findAgentKeyByPresentedKey(key, folder), mode.toString(8)).toBeNull();
      expect(() => listAgentKeys(folder), mode.toString(8)).toThrow(AgentKeyError);
    }
  });

  test.skipIf(process.platform === 'win32')('reading holds the folder to the access key\'s standard: open to others, it is made private first', () => {
    const { key } = createAgentKey({ name: 'one', projectId: PROJECT }, folder);
    chmodSync(folder, 0o777);
    expect(findAgentKeyByPresentedKey(key, folder)).not.toBeNull();
    expect(statSync(folder).mode & 0o077).toBe(0);
  });
});
