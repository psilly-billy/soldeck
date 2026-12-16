// pnpm setup:local — first-run setup for a local Soldeck. Safe to run again at any time.
// 1. checks prerequisites, 2. creates .env from .env.example when it is missing,
// 3. starts the local PostgreSQL container with a random password kept in .env (SOLDECK_DB_PASSWORD; an
// install from before that setting gets one, its data stays), 4. prints the next step.
// The only change it makes to an existing .env is adding SOLDECK_DB_PASSWORD when it is missing.
// (Not called `pnpm setup`: that name is a built-in pnpm command.)
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync, readFileSync, renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { loadRootEnv } from './env.mjs';
import {
  checkAccessKey, checkComposeProject, checkDatabase, checkDatabasePort, checkDatabaseUrlSetting, checkDocker, composeDataVolume, dockerWaitText, checkGcloud, checkGoogleSignIn, checkNode, checkPnpm, checkTofu, checkWebPort,
  DB_PASSWORD_SETTING, ensureBundledDatabasePassword, formatResult, formatSummary, inspectDocker, inspectGcloud, inspectGoogleSignIn, loginToBundledDatabase,
  portInUse, rootDirFrom, setBundledDatabasePassword, usesComposeDatabase, webPort, type CheckResult,
} from './checks';
import { databaseUrlFromEnv, localDatabasePort } from '../../packages/db/src/local-database-url';
import { secureEnvFile } from './env-privacy';
import { securePrivateFolders } from './folder-privacy';

const rootDir = rootDirFrom(import.meta.url);
const color = !!process.stdout.isTTY && !process.env.NO_COLOR;
const results: CheckResult[] = [];
const show = (result: CheckResult) => { results.push(result); console.log(formatResult(result, color)); };
const heading = (text: string) => console.log(`\n${color ? '\x1b[1m' : ''}${text}${color ? '\x1b[0m' : ''}`);

heading('Checking prerequisites');
show(checkNode());
show(await checkPnpm());
const [docker, gcloud] = await Promise.all([inspectDocker(), inspectGcloud()]);
show(checkGcloud(gcloud));
show(checkGoogleSignIn(await inspectGoogleSignIn()));
show(await checkTofu(loadRootEnv(rootDir)));

heading('Configuring .env');
const envPath = join(rootDir, '.env');
const examplePath = join(rootDir, '.env.example');
if (!existsSync(envPath)) {
  copyFileSync(examplePath, envPath);
  console.log('Created .env from .env.example.');
} else {
  console.log('.env already exists and was left as it is.');
}
let env = loadRootEnv(rootDir);
const webEnvLocal = join(rootDir, 'apps/web/.env.local');
if (existsSync(webEnvLocal)) {
  console.log('Note: apps/web/.env.local exists. The web app reads it first, then .env; keep shared values in .env.');
}

heading('Access key');
// Create and lock the access-key folder (and .local/ when present) before checkAccessKey creates the key.
show(await securePrivateFolders(rootDir, env));
// The secret that makes a request to Soldeck's local port a request from you (docs/adr/0008).
show(checkAccessKey(env));

heading('Starting the local database');
const composeDb = usesComposeDatabase(env);
const dbAnswers = composeDb && await portInUse(localDatabasePort(env));
for (const result of checkDocker(docker, composeDb, dbAnswers)) show(result);
const urlSetting = checkDatabaseUrlSetting(env);
if (urlSetting) show(urlSetting);
const composeProject = composeDb ? await checkComposeProject(docker, rootDir, env) : null;
if (composeProject) show(composeProject);
const dbPort = composeDb && !composeProject?.notOurs ? await checkDatabasePort(env, docker, rootDir) : null;
if (dbPort) show(dbPort);
const web = await checkWebPort(env);
show(web.result);
const dockerSlow = !!(docker.timedOut || docker.composeTimedOut);
// The database on the port belongs to another folder's Compose project (or another program) and this
// folder signs in to it: it is used as it is, never started or changed from here.
const sharedFrom = composeProject?.notOurs ?? dbPort?.notOurs;
/** A step was left for a later run: Soldeck can run, but setup is not finished. */
let incomplete = false;

if (!composeDb) {
  console.log('DATABASE_URL points at your own database, so the Compose database is not started.');
  show(await checkDatabase(databaseUrlFromEnv(env), rootDir, false));
} else if (results.some(r => r.status === 'fail' && r.need === 'now')) {
  console.log('Skipped: fix the failed checks above first.');
} else if (sharedFrom) {
  console.log(`Skipped: this folder uses the database ${sharedFrom.folder ? `of ${sharedFrom.folder}` : 'already on that port'}, so it is not started or changed from here.`);
} else if (dockerSlow) {
  incomplete = true;
  show({
    title: 'PostgreSQL', status: 'warn',
    detail: `not started or checked: Docker did not answer within ${dockerWaitText()}`
      + (dbAnswers ? `. A database already answers on 127.0.0.1:${localDatabasePort(env)}, so Soldeck can run` : ''),
    fix: ['Run pnpm setup:local again once Docker answers (Docker Desktop shows it is running), to finish setting up the database and its password'],
  });
} else {
  console.log(`docker compose up -d --wait  (PostgreSQL on 127.0.0.1:${localDatabasePort(env)})`);
  const dockerProgram = docker.docker!;
  const outcome = await ensureBundledDatabasePassword(env, {
    readEnvFile: () => existsSync(envPath) ? readFileSync(envPath, 'utf8') : '',
    writeEnvFile: text => {
      // Whole or not at all: a half-written .env would lose settings.
      const temporary = `${envPath}.${process.pid}.tmp`;
      writeFileSync(temporary, text, { mode: 0o600 });
      renameSync(temporary, envPath);
    },
    dataVolume: () => composeDataVolume(dockerProgram, rootDir),
    // Compose reads .env itself; the password is also given directly, so a value from the shell cannot differ.
    composeUp: async password => spawnSync(dockerProgram, ['compose', 'up', '-d', '--wait'], {
      cwd: rootDir, stdio: 'inherit', windowsHide: true, env: { ...process.env, [DB_PASSWORD_SETTING]: password },
    }).status === 0,
    login: password => loginToBundledDatabase(rootDir, localDatabasePort(env), password),
    setPassword: password => setBundledDatabasePassword(dockerProgram, rootDir, password),
    connectionString: databaseUrlFromEnv,
    print: line => console.log(line),
  }, { soldeckRunning: web.running !== null });
  incomplete = !!outcome.incomplete;
  if (outcome.started) {
    show({ title: 'PostgreSQL', status: 'pass', detail: `running on 127.0.0.1:${localDatabasePort(env)}` });
    for (const result of outcome.results) show(result);
  } else {
    show({
      title: 'PostgreSQL', status: 'fail', need: 'now', detail: '`docker compose up -d --wait` failed (see its output above)',
      fix: ['docker compose logs postgres', 'Then run pnpm setup:local again'],
    });
  }
}

// .env holds the database password: readable by you only (also after the password step above rewrote it,
// since a rewritten file takes the folder's access list on Windows).
heading('Keeping .env private');
show(await secureEnvFile(rootDir));

env = loadRootEnv(rootDir);
const failed = results.filter(r => r.status === 'fail');
heading(failed.length || incomplete ? 'Setup is not complete' : 'Setup complete');
console.log(formatSummary(results));
if (failed.length) {
  console.log('Fix the [FAIL] items above, then run `pnpm setup:local` again.');
  process.exit(1);
}
if (incomplete) console.log('Soldeck can run as it is. Run `pnpm setup:local` again as the warnings above say, to finish.');
const url = `http://127.0.0.1:${webPort(env)}`;
console.log(web.running
  ? `Soldeck is already running. Open ${url} (a browser that was never linked to it needs the link from \`pnpm access-link\` once)`
  : 'Next: run `pnpm start` (web app + worker), then open the link it prints');
if (results.some(r => r.status === 'warn')) console.log('Warnings above can wait until the step they mention. `pnpm doctor` re-checks everything.');
