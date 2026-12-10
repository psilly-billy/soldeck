import { inject, expect, test, describe } from 'vitest';
import { createDatabase } from '../packages/db/src/index';
import {
  checkContainerAddress, checkDatabasePassword, checkDatabaseUrlSetting, composeDataVolume, composeProjectResult, databasePortResult, DB_PASSWORD_SETTING,
  ensureBundledDatabasePassword, LEGACY_DB_PASSWORD, loginToBundledDatabase, newDatabasePassword, scramSha256Verifier, setEnvLine,
  type CommandResult, type DatabasePortFacts, type LoginAnswer, type PasswordSetupSteps,
} from '../scripts/soldeck/checks';
import { createTestDatabase } from './test-database';
import { join } from 'node:path';

/**
 * A bundled database as PostgreSQL behaves: it signs in only with the password its user has
 * (PostgreSQL answers 28P01 otherwise, which `loginToBundledDatabase` turns into 'wrong_password'),
 * a new container takes the password Compose gives it, and an existing one keeps its own.
 */
function fakeInstall(input: {
  envText: string; existingPassword?: string; setFails?: boolean | ((call: number) => boolean); appReadsSetting?: boolean;
  composeFails?: boolean; volume?: 'new' | 'existing' | 'unknown';
  /** A sign-in answer that is not about the password (a timeout, a reset connection), by attempt number. */
  loginError?: (attempt: number, password: string) => string | null;
}) {
  let envText = input.envText;
  let dbPassword = input.existingPassword ?? null;
  const writes: string[] = [];
  const events: string[] = [];
  let logins = 0;
  let sets = 0;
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
    setPassword: async password => {
      events.push('set');
      sets += 1;
      const fails = typeof input.setFails === 'function' ? input.setFails(sets) : input.setFails;
      if (fails) return { ok: false, error: 'psql: connection refused' };
      dbPassword = password;
      return { ok: true };
    },
    connectionString: env => input.appReadsSetting === false
      ? 'postgres://soldeck:soldeck@127.0.0.1:5439/soldeck'
      : `postgres://soldeck:${encodeURIComponent(env[DB_PASSWORD_SETTING] || 'soldeck')}@127.0.0.1:5439/soldeck`,
    print: () => undefined,
    pause: async () => undefined,
  };
  const envPassword = () => /^SOLDECK_DB_PASSWORD=(.*)$/m.exec(envText)?.[1];
  /** What Soldeck would sign in with (the .env value, else the old default) is what the database has. */
  const agree = () => (envPassword() ?? LEGACY_DB_PASSWORD) === dbPassword;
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

  test('install from before the setting: the old shared password is replaced, the data stays', async () => {
    const install = fakeInstall({ envText: 'SOLDECK_DB_PORT=5440\n', existingPassword: LEGACY_DB_PASSWORD });
    const outcome = await ensureBundledDatabasePassword({ SOLDECK_DB_PORT: '5440' }, install.steps);
    expect(outcome.results[0]).toMatchObject({ status: 'pass', detail: expect.stringContaining('replaced the password of older versions') });
    expect(install.dbPassword).toBe(install.envPassword());
    expect(install.dbPassword).not.toBe(LEGACY_DB_PASSWORD);
    expect(install.events).toEqual(['up', 'set']);
  });

  test('all or nothing: when the change fails, .env is put back and the old password still works', async () => {
    const original = 'SOLDECK_DB_PORT=5440\n';
    const install = fakeInstall({ envText: original, existingPassword: LEGACY_DB_PASSWORD, setFails: true });
    const outcome = await ensureBundledDatabasePassword({}, install.steps);
    expect(outcome.results[0]).toMatchObject({ status: 'fail', need: 'now' });
    expect(outcome.results[0].detail).toContain('keeps the password of older versions');
    expect(install.envText).toBe(original);
    expect(install.dbPassword).toBe(LEGACY_DB_PASSWORD);
  });

  test('an interrupted run (password in .env, database still on the old one) is finished by the next run', async () => {
    const install = fakeInstall({ envText: 'SOLDECK_DB_PASSWORD=from-an-earlier-run_0123456789abc\n', existingPassword: LEGACY_DB_PASSWORD });
    const outcome = await ensureBundledDatabasePassword({ SOLDECK_DB_PASSWORD: 'from-an-earlier-run_0123456789abc' }, install.steps);
    expect(outcome.results[0].status).toBe('pass');
    expect(install.dbPassword).toBe('from-an-earlier-run_0123456789abc');
    expect(install.writes).toEqual([]);
  });

  test('a database that takes neither password is not changed', async () => {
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

  test('never locks Soldeck out: when Soldeck does not read the setting, nothing is changed', async () => {
    const install = fakeInstall({ envText: '', existingPassword: LEGACY_DB_PASSWORD, appReadsSetting: false });
    const outcome = await ensureBundledDatabasePassword({}, install.steps);
    expect(outcome.results[0].status).toBe('warn');
    expect(install.writes).toEqual([]);
    expect(install.dbPassword).toBe(LEGACY_DB_PASSWORD);
    // A new container then also gets the password Soldeck uses.
    const fresh = fakeInstall({ envText: '', appReadsSetting: false });
    await ensureBundledDatabasePassword({}, fresh.steps);
    expect(fresh.dbPassword).toBe(LEGACY_DB_PASSWORD);
  });

  test('DATABASE_URL on the bundled port: its password is given to Compose; the old shared one is a warning', async () => {
    const install = fakeInstall({ envText: '' });
    const env = { DATABASE_URL: 'postgres://soldeck:soldeck@127.0.0.1:5439/soldeck' };
    const outcome = await ensureBundledDatabasePassword(env, install.steps);
    expect(install.dbPassword).toBe('soldeck');
    expect(install.writes).toEqual([]);
    expect(outcome.results[0]).toMatchObject({ status: 'warn', title: 'Database password' });
  });
});

describe('.env and the database always agree', () => {
  test('old install, `docker compose up` fails: .env is not changed', async () => {
    const original = 'SOLDECK_WEB_PORT=3000\n';
    const install = fakeInstall({ envText: original, existingPassword: LEGACY_DB_PASSWORD, composeFails: true });
    const outcome = await ensureBundledDatabasePassword({}, install.steps);
    expect(outcome.started).toBe(false);
    expect(install.envText).toBe(original);
    expect(install.agree()).toBe(true);
  });

  test('old install, the first sign-in keeps failing for another reason than the password: nothing changes', async () => {
    const original = 'SOLDECK_WEB_PORT=3000\n';
    const install = fakeInstall({ envText: original, existingPassword: LEGACY_DB_PASSWORD, loginError: () => 'Connection terminated unexpectedly' });
    const outcome = await ensureBundledDatabasePassword({}, install.steps);
    expect(outcome.results[0]).toMatchObject({ status: 'fail', detail: expect.stringContaining('nothing was changed') });
    expect(install.envText).toBe(original);
    expect(install.events).toEqual(['up']);
    expect(install.agree()).toBe(true);
  });

  test('a database that is still starting is asked again, then the change goes through', async () => {
    const install = fakeInstall({ envText: '', existingPassword: LEGACY_DB_PASSWORD, loginError: attempt => attempt <= 2 ? 'the database system is starting up' : null });
    const outcome = await ensureBundledDatabasePassword({}, install.steps);
    expect(outcome.results[0].status).toBe('pass');
    expect(install.agree()).toBe(true);
    expect(install.dbPassword).not.toBe(LEGACY_DB_PASSWORD);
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

  test('the proof sign-in cannot be tried after the change: .env gets the password the database now has', async () => {
    let afterChange = false;
    const install = fakeInstall({
      envText: '', existingPassword: LEGACY_DB_PASSWORD,
      loginError: (_attempt, password) => afterChange && password !== LEGACY_DB_PASSWORD ? 'timeout expired' : null,
      setFails: () => { afterChange = true; return false; },
    });
    const outcome = await ensureBundledDatabasePassword({}, install.steps);
    expect(outcome.results[0]).toMatchObject({ status: 'warn', detail: expect.stringContaining('could not be tried') });
    expect(install.envPassword()).toBe(install.dbPassword);
    expect(install.events).toEqual(['up', 'set']);
  });

  test('the new password is refused after the change and putting the old one back fails: .env gets the new one, never loses it', async () => {
    let changed = false;
    const install = fakeInstall({
      envText: '', existingPassword: LEGACY_DB_PASSWORD,
      // After the change the database refuses every sign-in with the new password (as if it did not take).
      loginError: () => null,
      setFails: call => call === 2,
    });
    const login = install.steps.login;
    install.steps.login = async password => {
      if (changed && password !== LEGACY_DB_PASSWORD) return 'wrong_password';
      return login(password);
    };
    const set = install.steps.setPassword;
    install.steps.setPassword = async password => { const result = await set(password); if (result.ok) changed = true; return result; };
    const outcome = await ensureBundledDatabasePassword({}, install.steps);
    expect(outcome.results[0]).toMatchObject({ status: 'fail', detail: expect.stringContaining('putting the old one back failed') });
    expect(install.envPassword()).toBe(install.dbPassword);
  });

  test('the new password is refused after the change and the old one is put back: .env is not changed', async () => {
    let changed = false;
    const install = fakeInstall({ envText: 'X=1\n', existingPassword: LEGACY_DB_PASSWORD });
    const login = install.steps.login;
    install.steps.login = async password => (changed && password !== LEGACY_DB_PASSWORD ? 'wrong_password' : login(password));
    const set = install.steps.setPassword;
    install.steps.setPassword = async password => { const result = await set(password); if (result.ok && password !== LEGACY_DB_PASSWORD) changed = true; return result; };
    const outcome = await ensureBundledDatabasePassword({}, install.steps);
    expect(outcome.results[0]).toMatchObject({ status: 'fail', detail: expect.stringContaining('the old one was put back') });
    expect(install.envText).toBe('X=1\n');
    expect(install.dbPassword).toBe(LEGACY_DB_PASSWORD);
  });

  test('a password only in the shell is written to .env too', async () => {
    const install = fakeInstall({ envText: 'X=1\n', existingPassword: LEGACY_DB_PASSWORD });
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
    const install = fakeInstall({ envText: original, existingPassword: LEGACY_DB_PASSWORD });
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

  test('doctor: says when the old shared password is still in use, never shows a password', () => {
    expect(checkDatabasePassword({})).toMatchObject({ status: 'warn', fix: [expect.stringContaining('pnpm setup:local')] });
    expect(checkDatabasePassword({ SOLDECK_DB_PASSWORD: 'Zy_secret' })).toMatchObject({ status: 'pass' });
    expect(JSON.stringify(checkDatabasePassword({ SOLDECK_DB_PASSWORD: 'Zy_secret' }))).not.toContain('Zy_secret');
    expect(checkDatabasePassword({ DATABASE_URL: 'postgres://soldeck:soldeck@127.0.0.1:5439/soldeck' })?.status).toBe('warn');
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

test('the SCRAM verifier is one PostgreSQL accepts: sign in with the password it was made from', async () => {
  const database = await createTestDatabase({ template: inject('soldeckTemplateDatabase') });
  // Roles belong to the whole server: this one is made and dropped through the throw-away database.
  const admin = createDatabase(database.url, { max: 1 });
  const role = `soldeck_pw_test_${Date.now()}`;
  const password = newDatabasePassword();
  try {
    await admin.query(`CREATE ROLE ${role} LOGIN PASSWORD '${scramSha256Verifier(password)}'`);
    const stored = (await admin.query<{ p: string }>('SELECT rolpassword AS p FROM pg_authid WHERE rolname = $1', [role])).rows[0]?.p;
    expect(stored).toMatch(/^SCRAM-SHA-256\$4096:/);
    const login = async (secret: string) => {
      const signedIn = new URL(database.url);
      signedIn.username = role;
      signedIn.password = secret;
      const pool = createDatabase(signedIn.href, { max: 1, connectionTimeoutMillis: 5_000 });
      try { await pool.query('SELECT 1'); return 'ok'; } catch (error) { return (error as { code?: string }).code; } finally { await pool.end().catch(() => undefined); }
    };
    expect(await login(password)).toBe('ok');
    expect(await login('wrong')).toBe('28P01');
    // loginToBundledDatabase reads the same answer as 'wrong_password' (here: no such user on that port).
    expect(await loginToBundledDatabase(join(__dirname, '..'), 9, 'x')).toMatchObject({ error: expect.any(String) });
  } finally {
    await admin.query(`DROP ROLE IF EXISTS ${role}`);
    await admin.end();
    await database.drop();
  }
});
