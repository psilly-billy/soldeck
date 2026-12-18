import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { describe, expect, test } from 'vitest';
import { rootEnvOverlay } from '../scripts/soldeck/env.mjs';
import {
  checkDocker, checkGcloud, checkGoogleSignIn, checkNode, checkRunningApp, describeDatabaseUrl, DOCKER_TIMEOUT_MS, dockerStateFrom, formatResult,
  formatSummary, inspectDocker, installCheckResults, nodeVersionSupported, parseVersion, pnpmVersionFromUserAgent, projectAccessResult,
  usesComposeDatabase, webPort, type CommandResult, type GoogleSignInState,
} from '../scripts/soldeck/checks';
import { databaseUrlFromEnv, localDatabasePort, localDatabaseUrl, parsePort } from '../packages/db/src/local-database-url';
import { describeConnection, signedInLine, workerStartupSummary } from '../apps/worker/src/startup-summary';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';
import { projectAccessSummary } from '../packages/gcp/src/gcp-verification';

describe('rootEnvOverlay', () => {
  test('apps/web env files and the real environment win over the root .env', () => {
    const overlay = rootEnvOverlay(
      { SOLDECK_WEB_PORT: '3001', DATABASE_URL: 'postgres://root', SOLDECK_DB_PORT: '5459', FROM_SHELL: 'file' },
      { SOLDECK_WEB_PORT: '3002' },
      { FROM_SHELL: 'shell' },
    );
    expect(overlay).toEqual({ DATABASE_URL: 'postgres://root', SOLDECK_DB_PORT: '5459' });
  });

  test('an empty value in apps/web/.env.local still takes precedence', () => {
    expect(rootEnvOverlay({ A: '1' }, { A: '' }, {})).toEqual({});
  });
});

describe('ports and database URL', () => {
  test('parsePort accepts 1-65535 only', () => {
    expect(parsePort('5459')).toBe(5459);
    expect(parsePort(' 80 ')).toBe(80);
    for (const bad of [undefined, '', '0', '65536', '12ab', '-1', '1.5']) expect(parsePort(bad)).toBeNull();
  });

  test('local database URL follows SOLDECK_DB_PORT', () => {
    expect(localDatabasePort({})).toBe(5439);
    expect(localDatabaseUrl({})).toBe('postgres://soldeck:soldeck@127.0.0.1:5439/soldeck');
    expect(localDatabaseUrl({ SOLDECK_DB_PORT: '5459' })).toBe('postgres://soldeck:soldeck@127.0.0.1:5459/soldeck');
    expect(localDatabaseUrl({ SOLDECK_DB_PASSWORD: 'a/b@c' })).toBe('postgres://soldeck:a%2Fb%40c@127.0.0.1:5439/soldeck');
    expect(localDatabaseUrl({ SOLDECK_DB_PASSWORD: '' })).toContain('soldeck:soldeck@');
    expect(localDatabaseUrl({ SOLDECK_DB_PORT: 'nope' })).toContain(':5439/');
  });

  test('DATABASE_URL wins when set', () => {
    expect(databaseUrlFromEnv({ DATABASE_URL: 'postgres://u:p@db:6000/x', SOLDECK_DB_PORT: '5459' })).toBe('postgres://u:p@db:6000/x');
    expect(databaseUrlFromEnv({ DATABASE_URL: '  ', SOLDECK_DB_PORT: '5459' })).toContain(':5459/');
  });

  test('web port defaults to 3000', () => {
    expect(webPort({})).toBe(3000);
    expect(webPort({ SOLDECK_WEB_PORT: '3023' })).toBe(3023);
    expect(webPort({ SOLDECK_WEB_PORT: 'x' })).toBe(3000);
  });

  test('usesComposeDatabase only for the local Compose port', () => {
    expect(usesComposeDatabase({})).toBe(true);
    expect(usesComposeDatabase({ DATABASE_URL: 'postgres://soldeck:soldeck@127.0.0.1:5439/soldeck' })).toBe(true);
    expect(usesComposeDatabase({ DATABASE_URL: 'postgres://a:b@localhost:5459/s', SOLDECK_DB_PORT: '5459' })).toBe(true);
    expect(usesComposeDatabase({ DATABASE_URL: 'postgres://a:b@db.internal:5432/s' })).toBe(false);
    expect(usesComposeDatabase({ DATABASE_URL: 'postgres://a:b@127.0.0.1:5432/s' })).toBe(false);
  });

  test('connection descriptions never include credentials', () => {
    expect(describeDatabaseUrl('postgres://soldeck:secret@127.0.0.1:5459/soldeck')).toBe('127.0.0.1:5459/soldeck');
    expect(describeConnection('postgres://u:secret@db/prod')).toBe('db:5432/prod');
  });
});

describe('versions', () => {
  test('parseVersion reads common tool output', () => {
    expect(parseVersion('v22.13.1')).toEqual({ major: 22, minor: 13, patch: 1 });
    expect(parseVersion('OpenTofu v1.9.0\non windows_amd64')).toEqual({ major: 1, minor: 9, patch: 0 });
    expect(parseVersion('2.30.3-desktop.1')).toEqual({ major: 2, minor: 30, patch: 3 });
    expect(parseVersion('Docker 27.3')).toEqual({ major: 27, minor: 3, patch: 0 });
    expect(parseVersion('none')).toBeNull();
  });

  test('Node must be 22.13+ within Node 22, Node 24, or Node 26', () => {
    expect(nodeVersionSupported('22.13.0')).toBe(true);
    expect(nodeVersionSupported('22.23.2')).toBe(true);
    expect(nodeVersionSupported('v24.0.0')).toBe(true);
    expect(nodeVersionSupported('24.24.0')).toBe(true);
    expect(nodeVersionSupported('v26.0.0')).toBe(true);
    expect(nodeVersionSupported('26.1.0')).toBe(true);
    expect(nodeVersionSupported('22.12.9')).toBe(false);
    expect(nodeVersionSupported('23.1.0')).toBe(false);
    expect(nodeVersionSupported('25.0.0')).toBe(false);
    expect(nodeVersionSupported('27.0.0')).toBe(false);
    expect(nodeVersionSupported('20.18.0')).toBe(false);
    expect(checkNode('20.1.0').status).toBe('fail');
  });

  test('pnpm version from the user agent', () => {
    expect(pnpmVersionFromUserAgent('pnpm/11.2.2 npm/? node/v22.23.2 win32 x64')).toBe('11.2.2');
    expect(pnpmVersionFromUserAgent('npm/10.9.0 node/v22.13.0')).toBeNull();
    expect(pnpmVersionFromUserAgent(undefined)).toBeNull();
  });
});

describe('check results', () => {
  test('formats pass without fix and fail with need and fix steps', () => {
    expect(formatResult({ title: 'Node.js', status: 'pass', detail: '22.23.2', fix: ['x'] })).toBe('[ ok ] Node.js: 22.23.2');
    expect(formatResult({ title: 'OpenTofu', status: 'warn', need: 'deploy', detail: 'missing', fix: ['install it', 'or set it'] }))
      .toBe('[warn] OpenTofu: missing (needed only to deploy)\n       Fix: install it\n            or set it');
    expect(formatResult({ title: 'Docker', status: 'fail', need: 'now', detail: 'off' })).toBe('[FAIL] Docker: off (required to run Soldeck)');
  });

  test('summary counts', () => {
    expect(formatSummary([
      { title: 'a', status: 'pass', detail: '' },
      { title: 'b', status: 'warn', detail: '' },
      { title: 'c', status: 'fail', detail: '' },
      { title: 'd', status: 'skip', detail: '' },
    ])).toBe('1 ok, 1 warning, 1 failed, 1 skipped');
  });

  test('gcloud: missing is a clear fix, installed is enough (no login check)', () => {
    const missing = checkGcloud({ gcloud: null });
    expect(missing.status).toBe('warn');
    expect(missing.fix?.[0]).toContain('https://cloud.google.com/sdk/docs/install');
    expect(missing.fix?.join(' ')).not.toContain('gcloud auth login');
    expect(checkGcloud({ gcloud: '/usr/bin/gcloud' })).toMatchObject({ status: 'pass', detail: 'installed' });
  });

  test('Google sign-in: none is not a failure, a broken sign-in says how to fix it', () => {
    const none: GoogleSignInState = { source: 'none', path: null, account: null, error: null };
    expect(checkGoogleSignIn(none)).toMatchObject({ status: 'pass' });
    expect(checkGoogleSignIn(none).detail).toContain('You will sign in with Google from the Soldeck start page');
    expect(checkGoogleSignIn({ source: 'gcloud_file', path: '/h/adc.json', account: 'me@example.com', error: null }))
      .toMatchObject({ status: 'pass', detail: 'signed in as me@example.com' });
    expect(checkGoogleSignIn({ source: 'environment_file', path: '/k.json', account: 'sa@p.iam.gserviceaccount.com', error: null }).detail)
      .toContain('GOOGLE_APPLICATION_CREDENTIALS: /k.json');
    const expired = checkGoogleSignIn({ source: 'gcloud_file', path: '/h/adc.json', account: null, error: 'Your Google sign-in has expired or was revoked.' });
    expect(expired.status).toBe('warn');
    expect(expired.fix).toEqual(['Open Soldeck and click "Sign in with Google"']);
    for (const result of [checkGoogleSignIn(none), expired]) expect(JSON.stringify(result)).not.toMatch(/gcloud auth|impersonat|operator/i);
  });

  test('doctor --project: access summary, cannot see, signed out', () => {
    const signedIn: GoogleSignInState = { source: 'gcloud_file', path: '/h/adc.json', account: 'me@example.com', error: null };
    const full = summarizeProjectAccess('p1', ALL_CHECKED_PERMISSIONS, 'me@example.com');
    expect(projectAccessResult('p1', signedIn, full, projectAccessSummary('p1', full)))
      .toMatchObject({ status: 'pass', detail: 'Your Google account has full control in p1.' });
    const readOnly = summarizeProjectAccess('p1', ['resourcemanager.projects.get', 'run.services.list'], 'me@example.com');
    expect(projectAccessResult('p1', signedIn, readOnly, projectAccessSummary('p1', readOnly)).detail).toContain('can only look in p1');
    const hidden = projectAccessResult('p1', signedIn, summarizeProjectAccess('p1', [], 'me@example.com'));
    expect(hidden).toMatchObject({ status: 'fail' });
    expect(hidden.detail).toContain("doesn't have resourcemanager.projects.get");
    expect(projectAccessResult('p1', signedIn, { level: 'none', granted: [], error: 'Network down' })).toMatchObject({ status: 'warn', detail: 'Network down' });
    expect(projectAccessResult('p1', { source: 'none', path: null, account: null, error: null }, null).status).toBe('skip');
  });

  test('running app: ready web plus stale worker', () => {
    const results = checkRunningApp(3000, { status: 'not_ready', worker: { status: 'stale' } });
    expect(results.map(r => r.status)).toEqual(['warn', 'warn']);
    expect(checkRunningApp(3000, null)[0].status).toBe('skip');
  });
});

describe('worker startup summary', () => {
  test('your own Google account, lazy per-project bucket, no warnings without a sign-in', () => {
    const { lines, warnings } = workerStartupSummary({}, 'postgres://soldeck:soldeck@127.0.0.1:5439/soldeck');
    const text = lines.join('\n');
    expect(text).toContain('database: 127.0.0.1:5439/soldeck (local default');
    expect(text).toContain('your own Google account (Application Default Credentials)');
    expect(text).toContain('created the first time a change there needs it');
    expect(text).not.toContain('soldeck:soldeck@');
    expect(text).not.toMatch(/gcloud auth|impersonat|operator|PRINCIPAL/i);
    expect(warnings).toEqual([]);
  });

  test('shared bucket', () => {
    const { lines, warnings } = workerStartupSummary({ SOLDECK_STATE_BUCKET: 'shared', DATABASE_URL: 'x' }, 'postgres://u:p@db:5432/s');
    expect(lines.join('\n')).toContain('gs://shared');
    expect(warnings).toEqual([]);
  });

  test('signed-in line names the source and never a secret', () => {
    expect(signedInLine({ source: 'none', path: null, fileType: null, quotaProject: null }, null)).toContain('Sign in with Google');
    expect(signedInLine({ source: 'gcloud_file', path: '/h/adc.json', fileType: 'authorized_user', quotaProject: 'q' }, 'me@example.com'))
      .toBe('Google account: me@example.com (gcloud sign-in file /h/adc.json)');
    expect(signedInLine({ source: 'metadata_server', path: null, fileType: null, quotaProject: null }, 'vm@p.iam.gserviceaccount.com'))
      .toContain("this Google Cloud machine's own identity");
  });
});

describe('Docker that is slow to answer', () => {
  const answered = (stdout: string): CommandResult => ({ ok: true, stdout, stderr: '', timedOut: false });
  const timedOut: CommandResult = { ok: false, stdout: '', stderr: '', timedOut: true };
  const failed = (stderr: string): CommandResult => ({ ok: false, stdout: '', stderr, timedOut: false });

  test('a timeout is reported as a timeout, never as "not running" or "plugin not found"', () => {
    const state = dockerStateFrom('docker', timedOut, timedOut);
    const results = checkDocker(state, true);
    const text = results.map(r => formatResult(r)).join('\n');
    expect(results.map(r => [r.title, r.status])).toEqual([['Docker', 'fail'], ['Docker Compose', 'fail']]);
    expect(text).toContain('`docker info` did not answer within 90 seconds');
    expect(text).toContain('`docker compose version` did not answer within 90 seconds');
    expect(text).not.toMatch(/daemon is not running|plugin was not found|permission denied/);
  });

  test('when the database already answers, a slow Docker is a warning', () => {
    const results = checkDocker(dockerStateFrom('docker', timedOut, timedOut), true, true);
    expect(results.map(r => r.status)).toEqual(['warn', 'warn']);
    expect(results[0].detail).toContain('The database already answers on its port, so Soldeck can run');
    expect(results.some(r => r.need === 'now')).toBe(false);
    // Only Compose slow; the daemon answered.
    expect(checkDocker(dockerStateFrom('docker', answered('27.3.1'), timedOut), true, true).map(r => r.status)).toEqual(['pass', 'warn']);
  });

  test('real answers keep their own messages', () => {
    const stopped = checkDocker(dockerStateFrom('docker', failed('Cannot connect to the Docker daemon'), answered('2.30.3')), true);
    expect(stopped[0].detail).toBe('installed but the Docker daemon is not running');
    expect(stopped[1]).toMatchObject({ status: 'pass', detail: '2.30.3' });
    const denied = checkDocker(dockerStateFrom('docker', failed('permission denied while trying to connect'), answered('2.30.3')), true);
    expect(denied[0].detail).toContain('permission denied on the Docker socket');
    const noPlugin = checkDocker(dockerStateFrom('docker', answered('27.3.1'), failed("docker: 'compose' is not a docker command.")), true);
    expect(noPlugin[1].detail).toBe('the `docker compose` plugin was not found');
    // Not needed (own database): skipped either way.
    expect(checkDocker(dockerStateFrom('docker', timedOut, timedOut), false).map(r => r.status)).toEqual(['skip', 'skip']);
  });

  test('doctor and setup wait as long as pnpm backup does: one shared wait', async () => {
    const waits: number[] = [];
    const run = async (_file: string, _args: string[], timeoutMs: number) => { waits.push(timeoutMs); return answered('1.0.0'); };
    await inspectDocker({ PATH: process.env.PATH, Path: process.env.Path, PATHEXT: process.env.PATHEXT }, undefined, run);
    if (waits.length) expect(waits).toEqual([DOCKER_TIMEOUT_MS, DOCKER_TIMEOUT_MS]);
    expect(DOCKER_TIMEOUT_MS).toBe(90_000);
    const backup = readFileSync(join(__dirname, '..', 'scripts/soldeck/backup.ts'), 'utf8');
    const checks = readFileSync(join(__dirname, '..', 'scripts/soldeck/checks.ts'), 'utf8');
    for (const source of [backup, checks.slice(checks.indexOf('export const DOCKER_TIMEOUT_MS'))]) {
      // Every Docker command goes through runDocker (DOCKER_TIMEOUT_MS), none through its own timeout.
      expect(source).not.toMatch(/runCommand\(docker[^,]*, \[/);
      expect(source).not.toMatch(/\['compose'[^\]]*\][^)]*,\s*\d[\d_]*\)/);
    }
  });
});

describe('doctor: copied environments', () => {
  test('describes the confirmation that is asked today, and is not "required to run Soldeck"', () => {
    const results = installCheckResults({
      installId: '11111111-1111-4111-8111-111111111111', storedFingerprint: 'a', liveFingerprint: 'b',
      conflicts: [{ environmentName: 'prod', projectId: 'p1', otherInstallId: '22222222-2222-4222-8222-222222222222' }],
    });
    const text = results.map(r => formatResult(r)).join('\n');
    expect(text).not.toContain('will not change or delete');
    expect(text).not.toContain('required to run Soldeck');
    expect(text).toContain('Every change to them asks you to confirm first');
    expect(results.every(r => r.status === 'warn' && r.need === undefined)).toBe(true);
  });
});
