// pnpm setup:local — first-run setup for a local Soldeck. Safe to run again at any time.
// 1. checks prerequisites, 2. creates .env from .env.example when it is missing (never changes an existing one),
// 3. starts the local PostgreSQL container, 4. prints the next step.
// (Not called `pnpm setup`: that name is a built-in pnpm command.)
import { spawnSync } from 'node:child_process';
import { copyFileSync, existsSync } from 'node:fs';
import { join } from 'node:path';
import { loadRootEnv } from './env.mjs';
import {
  checkAccessKey, checkComposeProject, checkDatabase, checkDatabasePort, checkDocker, checkGcloud, checkGoogleSignIn, checkNode, checkPnpm, checkTofu, checkWebPort,
  formatResult, formatSummary, inspectDocker, inspectGcloud, inspectGoogleSignIn, rootDirFrom, usesComposeDatabase, webPort,
  type CheckResult,
} from './checks';
import { databaseUrlFromEnv, localDatabasePort } from '../../packages/db/src/local-database-url';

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
// The secret that makes a request to Soldeck's local port a request from you (docs/adr/0008).
show(checkAccessKey(env));

heading('Starting the local database');
const composeDb = usesComposeDatabase(env);
for (const result of checkDocker(docker, composeDb)) show(result);
const composeProject = composeDb ? await checkComposeProject(docker, rootDir) : null;
if (composeProject) show(composeProject);
const dbPort = composeDb ? await checkDatabasePort(env, docker, rootDir) : null;
if (dbPort) show(dbPort);
const web = await checkWebPort(env);
show(web.result);

if (!composeDb) {
  console.log('DATABASE_URL points at your own database, so the Compose database is not started.');
  show(await checkDatabase(databaseUrlFromEnv(env), rootDir));
} else if (results.some(r => r.status === 'fail' && r.need === 'now')) {
  console.log('Skipped: fix the failed checks above first.');
} else {
  console.log(`docker compose up -d --wait  (PostgreSQL on 127.0.0.1:${localDatabasePort(env)})`);
  const compose = spawnSync(docker.docker!, ['compose', 'up', '-d', '--wait'], { cwd: rootDir, stdio: 'inherit', windowsHide: true });
  if (compose.status === 0) {
    show({ title: 'PostgreSQL', status: 'pass', detail: `running on 127.0.0.1:${localDatabasePort(env)}` });
  } else {
    show({
      title: 'PostgreSQL', status: 'fail', need: 'now', detail: '`docker compose up -d --wait` failed (see its output above)',
      fix: ['docker compose logs postgres', `If the port is taken, set SOLDECK_DB_PORT in .env to a free port and run pnpm setup:local again`],
    });
  }
}

env = loadRootEnv(rootDir);
const failed = results.filter(r => r.status === 'fail');
heading(failed.length ? 'Setup is not complete' : 'Setup complete');
console.log(formatSummary(results));
if (failed.length) {
  console.log('Fix the [FAIL] items above, then run `pnpm setup:local` again.');
  process.exit(1);
}
const url = `http://127.0.0.1:${webPort(env)}`;
console.log(web.running
  ? `Soldeck is already running. Open ${url} (a browser that was never linked to it needs the link from \`pnpm access-link\` once)`
  : 'Next: run `pnpm start` (web app + worker), then open the link it prints');
if (results.some(r => r.status === 'warn')) console.log('Warnings above can wait until the step they mention. `pnpm doctor` re-checks everything.');
