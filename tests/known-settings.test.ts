/**
 * A SOLDECK_* variable Soldeck does not read used to be ignored without a word. Seen live: a worker started with a
 * made-up SOLDECK_SKIP_AUTO_BACKUP=true still took its daily backup (the real setting is SOLDECK_AUTO_BACKUP=off).
 * pnpm start, pnpm doctor and a worker started on its own now say that such a name has no effect, and name the
 * setting meant. The list of known names is checked against every name the code reads and docs/settings.md.
 */
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import {
  REMOVED_SOLDECK_SETTINGS, SOLDECK_SETTINGS, unknownSettingLines, unknownSoldeckSettings,
} from '../scripts/soldeck/known-settings';
import { startAutomaticBackups } from '../apps/worker/src/automatic-backups';

const root = join(__dirname, '..');

describe('a SOLDECK_ setting Soldeck does not read', () => {
  test('is named with the settings meant, and a value is never printed', () => {
    const env = { SOLDECK_SKIP_AUTO_BACKUP: 'true', SOLDECK_AUTO_BACKUP: 'on', SOLDECK_WEB_PORT: '3001', PATH: '/bin', SOLDECK_LIVE_REGION: 'x' };
    expect(unknownSoldeckSettings(env)).toEqual(['SOLDECK_SKIP_AUTO_BACKUP']);
    expect(unknownSettingLines(env)).toEqual(['Warning: SOLDECK_SKIP_AUTO_BACKUP is set, but Soldeck has no setting with that name, '
      + 'so it has no effect. Did you mean SOLDECK_AUTO_BACKUP or SOLDECK_SKIP_BACKUP? The settings are listed in docs/settings.md.']);
    expect(unknownSettingLines({ SOLDECK_SECRET_WORD: 'hunter2-value' }).join('\n')).not.toContain('hunter2-value');
  });

  test('a removed setting says it is no longer read', () => {
    expect(unknownSettingLines({ SOLDECK_AUTH_MODE: 'oidc' })).toEqual(['Warning: SOLDECK_AUTH_MODE is set, but this version of '
      + 'Soldeck no longer reads it, so it has no effect. You can remove it (see docs/upgrading.md).']);
  });

  test('a worker started on its own warns; under pnpm start (which warned already) it does not', async () => {
    const dir = mkdtempSync(join(tmpdir(), 'soldeck-settings-'));
    try {
      const run = async (extra: Record<string, string>) => {
        const errors: string[] = [];
        const stop = new AbortController();
        stop.abort();
        await startAutomaticBackups({
          signal: stop.signal, rootDir: dir, log: () => undefined, error: line => errors.push(line),
          // No valid database address: the worker stops at once after its start-up lines.
          env: { DATABASE_URL: 'not a url', SOLDECK_SKIP_AUTO_BACKUP: 'true', ...extra },
          readSchema: async () => ({ state: 'empty' }),
        });
        return errors;
      };
      expect((await run({})).join('\n')).toContain('SOLDECK_SKIP_AUTO_BACKUP is set, but Soldeck has no setting with that name');
      expect(await run({ SOLDECK_MIGRATION_BACKUP_CHECKED: '1' })).toEqual([]);
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  test('a setting older versions used, which docs/upgrading.md says to delete, is named as such and not as required', () => {
    for (const name of ['SOLDECK_PRINCIPAL_EMAIL', 'SOLDECK_RUNTIME_TOKEN', 'SOLDECK_ORGANIZATION_ID', 'SOLDECK_WEBHOOK_ORGANIZATION_ID']) {
      expect(unknownSettingLines({ [name]: 'x' })).toEqual([expect.stringContaining('no longer reads it')]);
    }
    const doctor = readFileSync(join(root, 'scripts', 'soldeck', 'doctor.ts'), 'utf8');
    expect(doctor).not.toMatch(/title: 'Settings', status: 'warn', need:/);
  });

  test('pnpm start and pnpm doctor warn about such names', () => {
    expect(readFileSync(join(root, 'scripts', 'soldeck', 'start.ts'), 'utf8')).toContain('unknownSettingLines(env)');
    expect(readFileSync(join(root, 'scripts', 'soldeck', 'doctor.ts'), 'utf8')).toContain('unknownSoldeckSettings(env)');
  });
});

describe('the list of known settings', () => {
  const sourceFiles = (dir: string): string[] => readdirSync(dir).flatMap(name => {
    const path = join(dir, name);
    if (['node_modules', '.next', 'fakes', 'dist'].includes(name)) return [];
    if (statSync(path).isDirectory()) return sourceFiles(path);
    return /\.(ts|tsx|mjs|js)$/.test(name) && !name.endsWith('.d.mts') ? [path] : [];
  });
  const code = [
    ...sourceFiles(join(root, 'apps', 'web', 'src')), ...sourceFiles(join(root, 'apps', 'worker', 'src')),
    ...['core', 'db', 'gcp'].flatMap(pkg => sourceFiles(join(root, 'packages', pkg, 'src'))), ...sourceFiles(join(root, 'scripts')),
  ].map(path => readFileSync(path, 'utf8')).join('\n');

  test('holds every SOLDECK_ variable the code reads', () => {
    // process.env.X, env.X, env['X'], processEnv.X, and constants named *_SETTING = 'X'.
    const read = new Set([
      ...[...code.matchAll(/\benv(?:\.|\[['"`])(SOLDECK_[A-Z0-9_]*[A-Z0-9])\b/gi)].map(match => match[1]!),
      ...[...code.matchAll(/_SETTING = '(SOLDECK_[A-Z0-9_]+)'/g)].map(match => match[1]!),
    ]);
    expect(read.size).toBeGreaterThan(20);
    expect([...read].filter(name => !SOLDECK_SETTINGS.includes(name)).sort()).toEqual([]);
  });

  test('holds every setting docs/settings.md documents, and no removed one', () => {
    const docs = readFileSync(join(root, 'docs', 'settings.md'), 'utf8');
    const documented = new Set([...docs.matchAll(/`(SOLDECK_[A-Z0-9_]*[A-Z0-9])`/g)].map(match => match[1]!));
    expect([...documented].filter(name => !SOLDECK_SETTINGS.includes(name))).toEqual([]);
    expect(SOLDECK_SETTINGS.filter(name => REMOVED_SOLDECK_SETTINGS.includes(name))).toEqual([]);
  });
});

