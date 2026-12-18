import { expect, test, describe } from 'vitest';
import {
  checkContainerAddress, checkDatabasePassword, checkDatabaseUrlSetting, composeDataVolume, composeProjectResult, databasePortResult,
  ensureBundledDatabasePassword, newDatabasePassword, setEnvLine,
  type CommandResult, type DatabasePortFacts, type LoginAnswer, type PasswordSetupSteps,
} from '../scripts/soldeck/checks';
import { join } from 'node:path';

/**
 * A bundled database as PostgreSQL behaves: it signs in only with the password its user has
 * (PostgreSQL answers 28P01 otherwise, which `loginToBundledDatabase` turns into 'wrong_password'),
 * a new container takes the password Compose gives it, and an existing one keeps its own.
 */
function fakeInstall(input: {
  envText: string; existingPassword?: string; composeFails?: boolean; volume?: 'new' | 'existing' | 'unknown';
  /** A sign-in answer that is not about the password (a timeout, a reset connection), by attempt number. */
  loginError?: (attempt: number, password: string) => string | null;
}) {
  let envText = input.envText;
  let dbPassword = input.existingPassword ?? null;
  const writes: string[] = [];
  const events: string[] = [];
  let logins = 0;
  const steps: PasswordSetupSteps = {
    readEnvFile: () => envText,
    writeEnvFile: text => { envText = text; writes.push(text); },
    dataVolume: async () => input.volume ?? (dbPassword === null ? 'new' : 'existing'),
    composeUp: async password => {
      events.push('up');
      if (input.composeFails) return false;
      if (dbPassword === null) dbPassword = password;
      return true;
    },
    login: async password => {
      logins += 1;
      const error = input.loginError?.(logins, password);
      if (error) return { error };
      return (password === dbPassword ? 'ok' : 'wrong_password') as LoginAnswer;
    },
    pause: async () => undefined,
  };
  const envPassword = () => /^SOLDECK_DB_PASSWORD=(.*)$/m.exec(envText)?.[1];
  /** What Soldeck would sign in with (the .env value) is what the database has. */
  const agree = () => envPassword() === dbPassword;
  return { steps, get envText() { return envText; }, get dbPassword() { return dbPassword; }, writes, events, envPassword, agree };
}

describe('pnpm setup:local: the bundled database password', () => {
  test('new install: a random password goes into .env before the container is created', async () => {
    const install = fakeInstall({ envText: '# settings\nSOLDECK_WEB_PORT=3001\n' });
    const outcome = await ensureBundledDatabasePassword({}, install.steps);
    expect(outcome.results.map(r => r.status)).toEqual(['pass']);
    const password = install.envPassword()!;
    expect(password).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(install.dbPassword).toBe(password);
    expect(install.envText).toContain('SOLDECK_WEB_PORT=3001');
    expect(install.events).toEqual(['up']);
    expect(JSON.stringify(outcome.results)).not.toContain(password);
  });

  test('a database that does not take the password is not changed', async () => {
    const original = 'X=1\n';
    const install = fakeInstall({ envText: original, existingPassword: 'something-the-user-chose' });
    const outcome = await ensureBundledDatabasePassword({}, install.steps);
    expect(outcome.results[0].status).toBe('fail');
    expect(install.events).toEqual(['up']);
    expect(install.envText).toBe(original);
    expect(install.dbPassword).toBe('something-the-user-chose');
  });

  test('second run: nothing changes', async () => {
    const install = fakeInstall({ envText: 'SOLDECK_DB_PASSWORD=abc_DEF-123456789012345678901234\n', existingPassword: 'abc_DEF-123456789012345678901234' });
    const outcome = await ensureBundledDatabasePassword({ SOLDECK_DB_PASSWORD: 'abc_DEF-123456789012345678901234' }, install.steps);
    expect(outcome.results[0]).toMatchObject({ status: 'pass', detail: 'the password in .env (SOLDECK_DB_PASSWORD)' });
    expect(install.writes).toEqual([]);
    expect(install.events).toEqual(['up']);
  });

  test('DATABASE_URL on the bundled port: its password is given to Compose', async () => {
    const install = fakeInstall({ envText: '' });
    const env = { DATABASE_URL: 'postgres://soldeck:soldeck@127.0.0.1:5439/soldeck' };
    const outcome = await ensureBundledDatabasePassword(env, install.steps);
    expect(install.dbPassword).toBe('soldeck');
    expect(install.writes).toEqual([]);
    expect(outcome.results[0]).toMatchObject({ status: 'pass', title: 'Database password' });
  });
});

describe('.env and the database always agree', () => {
  test('existing data, `docker compose up` fails: .env is not changed', async () => {
    const original = 'SOLDECK_WEB_PORT=3000\n';
    const install = fakeInstall({ envText: original, existingPassword: 'their-password', composeFails: true });
    const outcome = await ensureBundledDatabasePassword({}, install.steps);
    expect(outcome.started).toBe(false);
    expect(install.envText).toBe(original);
  });

  test('existing data, the first sign-in keeps failing for another reason than the password: nothing changes', async () => {
    const original = 'SOLDECK_WEB_PORT=3000\n';
    const install = fakeInstall({ envText: original, existingPassword: 'their-password', loginError: () => 'Connection terminated unexpectedly' });
    const outcome = await ensureBundledDatabasePassword({}, install.steps);
    expect(outcome.results[0]).toMatchObject({ status: 'fail', detail: expect.stringContaining('nothing was changed') });
    expect(install.envText).toBe(original);
    expect(install.events).toEqual(['up']);
  });

  test('a database that is still starting is asked again', async () => {
    const install = fakeInstall({ envText: 'SOLDECK_DB_PASSWORD=abc_123456\n', existingPassword: 'abc_123456',
      loginError: attempt => attempt <= 2 ? 'the database system is starting up' : null });
    const outcome = await ensureBundledDatabasePassword({ SOLDECK_DB_PASSWORD: 'abc_123456' }, install.steps);
    expect(outcome.results[0].status).toBe('pass');
    expect(install.agree()).toBe(true);
  });

  test('unknown volume and the database was in fact new: it is created with the password, then .env gets it', async () => {
    const install = fakeInstall({ envText: '', volume: 'unknown' });
    const outcome = await ensureBundledDatabasePassword({}, install.steps);
    expect(outcome.results[0].status).toBe('pass');
    expect(install.agree()).toBe(true);
  });

  test('new install, `docker compose up` fails: .env keeps the password the data may already be created with', async () => {
    const install = fakeInstall({ envText: '', composeFails: true });
    const outcome = await ensureBundledDatabasePassword({}, install.steps);
    expect(outcome.started).toBe(false);
    expect(install.envPassword()).toMatch(/^[A-Za-z0-9_-]{32}$/);
  });

  test('a password only in the shell is written to .env too', async () => {
    const install = fakeInstall({ envText: 'X=1\n', existingPassword: 'from-the-shell_123456' });
    const outcome = await ensureBundledDatabasePassword({ SOLDECK_DB_PASSWORD: 'from-the-shell_123456' }, install.steps);
    expect(outcome.results[0].status).toBe('pass');
    expect(install.envPassword()).toBe('from-the-shell_123456');
    expect(install.dbPassword).toBe('from-the-shell_123456');
  });

  test('different values in the shell and in .env: refused before anything starts', async () => {
    const install = fakeInstall({ envText: 'SOLDECK_DB_PASSWORD=in-the-file_123\n', existingPassword: 'in-the-file_123' });
    const outcome = await ensureBundledDatabasePassword({ SOLDECK_DB_PASSWORD: 'in-the-shell_456' }, install.steps);
    expect(outcome.results[0].status).toBe('fail');
    expect(install.events).toEqual([]);
  });

  test('Soldeck running: the password is not changed and the container is not restarted', async () => {
    const original = 'X=1\n';
    const install = fakeInstall({ envText: original, existingPassword: 'their-password' });
    const outcome = await ensureBundledDatabasePassword({}, install.steps, { soldeckRunning: true });
    expect(outcome.results[0]).toMatchObject({ status: 'warn', fix: [expect.stringContaining('Stop Soldeck')] });
    expect(install.events).toEqual([]);
    expect(install.envText).toBe(original);
    // With the password already in .env, a running Soldeck does not stop setup.
    const done = fakeInstall({ envText: 'SOLDECK_DB_PASSWORD=abc_123456\n', existingPassword: 'abc_123456' });
    expect((await ensureBundledDatabasePassword({ SOLDECK_DB_PASSWORD: 'abc_123456' }, done.steps, { soldeckRunning: true })).results[0].status).toBe('pass');
  });
});

describe('a database port that is not this folder\'s container', () => {
  const facts = (over: Partial<DatabasePortFacts>): DatabasePortFacts => ({
    port: 5439, inUse: true, ours: false, dockerTimedOut: false, owner: null, signIn: null, ...over,
  });
  const text = (result: ReturnType<typeof databasePortResult>) => `${result.detail} ${(result.fix ?? []).join(' ')}`;

  test('slow Docker: a warning that says to run again, never "pick another port"', () => {
    const result = databasePortResult(facts({ dockerTimedOut: true, signIn: 'ok' }));
    expect(result.status).toBe('warn');
    expect(text(result)).toContain('did not answer within 90 seconds');
    expect(text(result)).not.toMatch(/SOLDECK_DB_PORT=\d/);
  });

  test("another folder's Compose container that this folder signs in to: used as it is, with the steps to change its password there", () => {
    const result = databasePortResult(facts({ owner: { project: 'soldeck', folder: 'D:/work/soldeck' }, signIn: 'ok' }));
    expect(result).toMatchObject({ status: 'warn', notOurs: { folder: 'D:/work/soldeck' } });
    expect(result.detail).toContain('the Compose project "soldeck" in D:/work/soldeck');
    expect(text(result)).toContain('cd "D:/work/soldeck", then pnpm setup:local');
    expect(text(result)).not.toMatch(/SOLDECK_DB_PORT=\d/);
  });

  test('any database this folder signs in to is never answered with another port', () => {
    for (const owner of [null, { project: 'p', folder: '/f' }]) {
      expect(text(databasePortResult(facts({ owner, signIn: 'ok' })))).not.toMatch(/SOLDECK_DB_PORT=\d/);
    }
    // Not signing in: the new-port route is offered only as "a separate, new and empty database".
    const strange = databasePortResult(facts({ signIn: 'wrong_password' }));
    expect(strange.status).toBe('fail');
    expect(text(strange)).toContain('new and empty database');
    const other = databasePortResult(facts({ owner: { project: 'p', folder: '/f' }, signIn: 'wrong_password' }));
    expect(text(other)).toContain('the password is not the one that database has');
    expect((other.fix ?? [])[0]).toContain('copy the SOLDECK_DB_PASSWORD line');
  });

  test('Compose project name of another folder: shared when this folder signs in, with the steps', () => {
    expect(composeProjectResult('soldeck', '/work/soldeck', 'ok')).toMatchObject({ status: 'warn', notOurs: { folder: '/work/soldeck' } });
    expect(composeProjectResult('soldeck', '/work/soldeck', 'wrong_password')).toMatchObject({ status: 'fail' });
  });

  test('the data volume is looked up under the name Compose gives it', async () => {
    const calls: string[][] = [];
    const answer = (stdout: string, ok = true, stderr = ''): CommandResult => ({ ok, stdout, stderr, timedOut: false });
    const run = (answers: CommandResult[]) => async (_file: string, args: string[]) => { calls.push(args); return answers.shift()!; };
    const config = JSON.stringify({ name: 'mine', volumes: { 'postgres-data': { name: 'mine_postgres-data' } } });
    expect(await composeDataVolume('docker', '/w', run([answer(config), answer('mine_postgres-data')]))).toBe('existing');
    expect(calls[1]).toEqual(['volume', 'inspect', '--format', '{{.Name}}', 'mine_postgres-data']);
    expect(await composeDataVolume('docker', '/w', run([answer(config), answer('', false, 'Error response from daemon: get mine_postgres-data: no such volume')]))).toBe('new');
    expect(await composeDataVolume('docker', '/w', run([answer('', false)]))).toBe('unknown');
  });
});

describe('helpers', () => {
  test('setEnvLine changes no other byte: mixed line endings and no final newline stay', () => {
    expect(setEnvLine('A=1\r\nB=2\nC=3', 'SOLDECK_DB_PASSWORD', 'x')).toBe('A=1\r\nB=2\nC=3\r\n\r\nSOLDECK_DB_PASSWORD=x\r\n');
    expect(setEnvLine('A=1\r\nSOLDECK_DB_PASSWORD=old\nB=2\n\n\n', 'SOLDECK_DB_PASSWORD', 'new')).toBe('A=1\r\nSOLDECK_DB_PASSWORD=new\nB=2\n\n\n');
    expect(setEnvLine('A=1\n\n\n', 'K', 'v')).toBe('A=1\n\n\nK=v\n');
  });

  test('an empty DATABASE_URL is reported, so the tools and the apps never read it two ways', () => {
    expect(checkDatabaseUrlSetting({ DATABASE_URL: '' })).toMatchObject({ status: 'fail', title: 'DATABASE_URL' });
    expect(checkDatabaseUrlSetting({ DATABASE_URL: '  ' })?.status).toBe('fail');
    expect(checkDatabaseUrlSetting({})).toBeNull();
    expect(checkDatabaseUrlSetting({ DATABASE_URL: 'postgres://u:p@h/d' })).toBeNull();
  });

  test('setEnvLine replaces the line or adds it, and keeps everything else', () => {
    expect(setEnvLine('A=1\n# SOLDECK_DB_PASSWORD=\nB=2\n', 'SOLDECK_DB_PASSWORD', 'x', 'note'))
      .toBe('A=1\n# SOLDECK_DB_PASSWORD=\nB=2\n\n# note\nSOLDECK_DB_PASSWORD=x\n');
    expect(setEnvLine('A=1\r\nSOLDECK_DB_PASSWORD=old\r\nB=2', 'SOLDECK_DB_PASSWORD', 'new')).toBe('A=1\r\nSOLDECK_DB_PASSWORD=new\r\nB=2');
    expect(setEnvLine('', 'K', 'v')).toBe('K=v\n');
  });

  test('passwords are random and need no quoting', () => {
    const a = newDatabasePassword();
    expect(a).toMatch(/^[A-Za-z0-9_-]{32}$/);
    expect(newDatabasePassword()).not.toBe(a);
  });

  test('doctor: says when SOLDECK_DB_PASSWORD is not set, never shows a password', () => {
    expect(checkDatabasePassword({})).toMatchObject({ status: 'warn', fix: [expect.stringContaining('pnpm setup:local')] });
    expect(checkDatabasePassword({ SOLDECK_DB_PASSWORD: 'Zy_secret' })).toMatchObject({ status: 'pass' });
    expect(JSON.stringify(checkDatabasePassword({ SOLDECK_DB_PASSWORD: 'Zy_secret' }))).not.toContain('Zy_secret');
    expect(checkDatabasePassword({ DATABASE_URL: 'postgres://soldeck:soldeck@127.0.0.1:5439/soldeck' })?.status).toBe('pass');
    expect(checkDatabasePassword({ DATABASE_URL: 'postgres://u:p@db.internal:5432/x' })).toBeNull();
  });

  test('doctor: a container published on every address is a warning', () => {
    expect(checkContainerAddress({ state: 'running', host: '127.0.0.1', port: 5439 })).toBeNull();
    expect(checkContainerAddress({ state: 'running', host: '0.0.0.0', port: 5439 })?.status).toBe('warn');
    expect(checkContainerAddress({ state: 'not_running' })).toBeNull();
  });

  test('docker-compose.yml takes the password from .env, has no fixed one, and publishes on 127.0.0.1 only', async () => {
    const { readFileSync } = await import('node:fs');
    const compose = readFileSync(join(__dirname, '..', 'docker-compose.yml'), 'utf8');
    expect(compose).toContain('POSTGRES_PASSWORD: ${SOLDECK_DB_PASSWORD:-}');
    expect(compose).not.toMatch(/POSTGRES_PASSWORD:\s*soldeck/);
    expect(compose).toMatch(/- "127\.0\.0\.1:\$\{SOLDECK_DB_PORT:-5439\}:5432"/);
  });
});
