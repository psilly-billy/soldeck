// pnpm doctor [--project <gcp-project-id>] — read-only check of a local Soldeck. Changes nothing.
// Exits 1 when any check fails.
// pnpm doctor --take-over [--yes] — after a restore or copy of the database: "this install replaces
// the original" (database only). Asks y/N first; see docs/multiple-installs.md.
import { loadRootEnv } from './env.mjs';
import {
  backupRouteResult, checkAccessKey, checkBackups, checkForUpdate, checkContainerAddress, checkDatabaseUrlSetting, checkDatabase, checkDatabasePassword, checkDatabasePort, composeContainerState, checkDocker, checkInstall, checkGcloud, checkGoogleSignIn, checkNode, checkPnpm,
  checkProjectAccess, checkRunningApp, checkTofu, checkWebPort, fetchHealth, formatResult, formatSummary, inspectDocker,
  inspectGcloud, inspectGoogleSignIn, rootDirFrom, takeOverFromTerminal, usesComposeDatabase, webPort, type CheckResult,
} from './checks';
import { databaseUrlFromEnv } from '../../packages/db/src/local-database-url';
import { checkEnvFilePrivacy } from './env-privacy';
import { checkPrivateFolders } from './folder-privacy';
import { unknownSoldeckSettings, unknownSettingLines } from './known-settings';
import { BackupFailed, planBackup, systemBackupDeps } from './backup-run';

const USAGE = [
  'Usage: pnpm doctor [--project <gcp-project-id>]',
  '       pnpm doctor --take-over [--yes]',
  '',
  '  --project <id>  also check what your Google account can do in that GCP project (read-only)',
  '  --take-over     after this database was restored or copied: this install replaces the original',
  '                  and manages the locked environments again (asks y/N first; database only)',
  '  --yes           confirm --take-over without the question (needed when stdin is not a terminal)',
].join('\n');

function projectArg(argv: string[]): string | null {
  const index = argv.findIndex(a => a === '--project' || a.startsWith('--project='));
  if (index === -1) return null;
  const value = argv[index].includes('=') ? argv[index].split('=')[1] : argv[index + 1];
  if (!value || value.startsWith('--')) {
    console.error(USAGE);
    process.exit(2);
  }
  return value.trim();
}

const argv = process.argv.slice(2);
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}
const rootDir = rootDirFrom(import.meta.url);
const env = loadRootEnv(rootDir);
if (argv.includes('--take-over')) {
  process.exit(await takeOverFromTerminal(databaseUrlFromEnv(env), rootDir, argv.includes('--yes')));
}
if (argv.includes('--yes')) {
  console.error(`--yes is only used with --take-over.\n${USAGE}`);
  process.exit(2);
}
const project = projectArg(argv);
const color = !!process.stdout.isTTY && !process.env.NO_COLOR;
const results: CheckResult[] = [];
const show = (result: CheckResult) => { results.push(result); console.log(formatResult(result, color)); };
const heading = (text: string) => console.log(`\n${color ? '\x1b[1m' : ''}${text}${color ? '\x1b[0m' : ''}`);

heading('Tools');
show(checkNode());
show(await checkPnpm());
// The database check runs first (shown below): when the database already answers, a Docker that is
// slow to answer is a warning, not a failure.
const composeDb = usesComposeDatabase(env);
const [docker, gcloud, database] = await Promise.all([inspectDocker(), inspectGcloud(), checkDatabase(databaseUrlFromEnv(env), rootDir, composeDb)]);
for (const result of checkDocker(docker, composeDb, database.status !== 'fail')) show(result);
show(checkGcloud(gcloud));
show(await checkTofu(env));

heading('Google sign-in');
const signIn = await inspectGoogleSignIn();
show(checkGoogleSignIn(signIn));

heading('Database');
const urlSetting = checkDatabaseUrlSetting(env);
if (urlSetting) show(urlSetting);
show(database);
// Not reachable: say whether something else holds the Compose port.
if (composeDb && database.status === 'fail') show(await checkDatabasePort(env, docker, rootDir));
const password = checkDatabasePassword(env);
if (password) show(password);
show(await checkEnvFilePrivacy(rootDir));
{
  const unknown = unknownSoldeckSettings(env);
  show(unknown.length
    ? { title: 'Settings', status: 'warn', detail: `${unknown.join(', ')}: not read by Soldeck, so ${unknown.length === 1 ? 'it has' : 'they have'} no effect`,
      fix: unknownSettingLines(env).map(line => line.replace(/^Warning: /, '')) }
    : { title: 'Settings', status: 'pass', detail: 'every SOLDECK_ setting that is set is one Soldeck reads' });
}
if (composeDb && docker.docker && docker.running) {
  const address = checkContainerAddress(await composeContainerState(docker.docker, rootDir));
  if (address) show(address);
}
if (database.status !== 'fail') for (const result of await checkInstall(databaseUrlFromEnv(env), rootDir)) show(result);
show(checkBackups(rootDir, env));
// How a backup would be taken now, checked live (read-only: Docker is asked which container serves the address,
// and the server is identified through DATABASE_URL and inside that container; nothing is dumped). Only when the
// database answers and Docker is usable or not needed, so it adds no long wait to a doctor that already failed there.
if (database.status !== 'fail' && !urlSetting && (!composeDb || docker.running)) {
  try {
    const plan = await planBackup(rootDir, env, systemBackupDeps());
    show(backupRouteResult(plan));
  } catch (error) {
    if (!(error instanceof BackupFailed)) throw error;
    show(backupRouteResult({ refused: error.message, fix: error.fix }));
  }
}

heading('Web app and worker');
const port = webPort(env);
show(checkAccessKey(env));
show(await checkPrivateFolders(rootDir, env));
const health = await fetchHealth(port, 3_000, env);
if (health) {
  for (const result of checkRunningApp(port, health)) show(result);
} else {
  const web = await checkWebPort(env);
  if (web.result.status === 'fail') show(web.result);
  else for (const result of checkRunningApp(port, null)) show(result);
}

heading('Updates');
show(await checkForUpdate(rootDir, env));

if (project) {
  heading(`GCP project ${project}`);
  show(await checkProjectAccess(signIn, project));
}

const failed = results.some(r => r.status === 'fail');
console.log(`\n${formatSummary(results)}`);
if (!project) console.log('Tip: `pnpm doctor --project <id>` also shows what your Google account can do in that project.');
process.exit(failed ? 1 : 0);
