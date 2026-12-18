// `pnpm docs:screenshots`: takes every picture in docs/images/ again, from a Soldeck of its own in the fake
// cloud mode, with made-up demo data (demo.ts). Run it after a change to the pages, then look at the
// pictures before you commit them.
//
// The Soldeck it starts (server.ts) listens on port 3131 with its own database `soldeck_docs_shots` (and
// port 3132 with `soldeck_docs_shots_new_account` and `SOLDECK_FAKE_NEW_ACCOUNT=true` for the first-time
// setup pictures), which it creates and drops, with its own access key and gcloud folders. It never
// uses port 3000, the `soldeck` database, your access key or your Google sign-in, and asks Google nothing.
// Stop `pnpm dev` in this folder first: both use apps/web/.next.
//
//   pnpm docs:screenshots                         every picture, into docs/images/
//   pnpm docs:screenshots --only map,overview     only these pictures (the whole demo is still built)
//   pnpm docs:screenshots --out <folder>          into another folder (to compare before replacing)
//   pnpm docs:screenshots --server start          the production build (run `pnpm build` first; faster)
//   pnpm docs:screenshots --keep-on-failure       leaves Soldeck running when a step fails, to look at the
//                                                 page (Ctrl+C stops it and cleans up)
//
// A picture whose pixels are the same as the file already there is not written again, so an unchanged
// screen leaves its file untouched. Pictures that show clock times (Activity, the map's snapshot date,
// "2m ago") differ on every run: redo only the ones you changed with --only.
//
// The PostgreSQL server is named as for the tests: TEST_DATABASE_URL, else the bundled one with
// SOLDECK_DB_PORT and SOLDECK_DB_PASSWORD from the environment or .env.
import path from 'node:path';
import { chromium, type Browser } from '@playwright/test';
import { DATABASE_SCHEMA_VERSION } from '../../packages/db/src/schema-version';
import { Screenshots } from './images';
import { FAILURE_PICTURE, MAIN_PICTURES, NEW_ACCOUNT_PICTURES, PICTURES, runNewAccountScenario, runScenario } from './scenario';
import { ROOT_DIR, ShotServer, shotServerSettings } from './server';

const PORT = 3131;
const DATABASE = 'soldeck_docs_shots';
const NEW_ACCOUNT_PORT = 3132;
const NEW_ACCOUNT_DATABASE = 'soldeck_docs_shots_new_account';
/** Every picture has this size (the project map is taller), in the light theme. */
const VIEWPORT = { width: 1440, height: 900 };
/**
 * The schema version demo.ts was written against. demo.ts writes a few rows of this run's own database
 * directly (a cost scan's prices, a found secret, the records-copy bucket); a newer schema may have moved
 * them, so the script stops instead of taking wrong pictures. After a migration: check those writes against
 * the new schema, then raise this number.
 */
const WRITTEN_FOR_SCHEMA = 65;

function parseArguments(argv: string[]) {
  const options = { out: path.join(ROOT_DIR, 'docs', 'images'), only: null as string[] | null, server: 'dev', keepOnFailure: false };
  const value = (index: number, flag: string) => {
    const next = argv[index + 1];
    if (next === undefined || next.startsWith('--') || !next.trim()) throw new Error(`${flag} needs a value.`);
    return next;
  };
  for (let index = 0; index < argv.length; index++) {
    const flag = argv[index]!;
    if (flag === '--out') options.out = path.resolve(value(index++, flag));
    else if (flag === '--only') options.only = value(index++, flag).split(',').map(name => name.trim().replace(/\.png$/, '')).filter(Boolean);
    else if (flag === '--server') options.server = value(index++, flag);
    else if (flag === '--keep-on-failure') options.keepOnFailure = true;
    else throw new Error(`Unknown option ${flag}. The options are --only, --out, --server and --keep-on-failure.`);
  }
  const unknown = options.only?.filter(name => !PICTURES.includes(name)) ?? [];
  if (unknown.length) throw new Error(`No picture called ${unknown.join(', ')}. The pictures: ${PICTURES.join(', ')}.`);
  return options;
}

let options: ReturnType<typeof parseArguments>;
try {
  options = parseArguments(process.argv.slice(2));
  if (DATABASE_SCHEMA_VERSION !== WRITTEN_FOR_SCHEMA) {
    throw new Error(`The database schema is at version ${DATABASE_SCHEMA_VERSION}, and scripts/docs-screenshots/demo.ts was written for `
      + `version ${WRITTEN_FOR_SCHEMA}. Check the rows demo.ts writes against the new migrations, then set WRITTEN_FOR_SCHEMA in run.ts.`);
  }
} catch (error) {
  console.error(error instanceof Error ? error.message : error);
  process.exit(2);
}

const runMain = !options.only || options.only.some(name => MAIN_PICTURES.includes(name));
const runNewAccount = !options.only || options.only.some(name => NEW_ACCOUNT_PICTURES.includes(name));
let activeServer: ShotServer | undefined;
let browser: Browser | undefined;
let failed = false;

// Ctrl+C at any point: close the browser, stop Soldeck, drop its database and folders, then end.
let interrupted = false;
async function stopEverything(code: number) {
  if (interrupted) return;
  interrupted = true;
  await browser?.close().catch(() => undefined);
  await activeServer?.stop().catch(error => console.error(`Could not clean up everything: ${error instanceof Error ? error.message : error}`));
  process.exit(code);
}
for (const signal of ['SIGINT', 'SIGTERM'] as const) {
  process.once(signal, () => {
    console.error('\nStopping Soldeck and removing its database...');
    void stopEverything(failed ? 1 : 130);
  });
}

try {
  // English date fields and number formats, whatever the computer's language.
  browser = await chromium.launch({ args: ['--lang=en-US'] });
  const opened = browser;
  const newContext = () => opened.newContext({
    viewport: VIEWPORT, deviceScaleFactor: 1, colorScheme: 'light', locale: 'en-US', timezoneId: 'UTC', reducedMotion: 'reduce',
    // Soldeck's pages allow only their own styles: the few lines of images.ts (SCREENSHOT_CSS) need this.
    bypassCSP: true,
  });
  const shots = new Screenshots(options.out, options.only);
  console.log(`Taking the screenshots into ${path.relative(ROOT_DIR, options.out) || options.out}:`);

  if (runMain) {
    const settings = shotServerSettings(PORT, DATABASE, options.server);
    const server = new ShotServer(settings);
    activeServer = server;
    console.log(`Starting Soldeck in the fake cloud mode on ${settings.baseUrl} (database ${settings.database})...`);
    await server.start();
    await runScenario({ settings, shots, newContext });
    await server.stop();
    activeServer = undefined;
  }

  if (runNewAccount) {
    const settings = shotServerSettings(NEW_ACCOUNT_PORT, NEW_ACCOUNT_DATABASE, options.server, process.env, { fakeNewAccount: true });
    const server = new ShotServer(settings);
    activeServer = server;
    console.log(`Starting Soldeck in the fake new-account mode on ${settings.baseUrl} (database ${settings.database})...`);
    await server.start();
    await runNewAccountScenario({ settings, shots, newContext });
    await server.stop();
    activeServer = undefined;
  }

  const written = shots.saved.filter(shot => shot.written);
  const big = shots.saved.filter(shot => shot.bytes > 250 * 1024);
  console.log(`${shots.saved.length} screenshots taken, ${written.length} written, ${shots.saved.length - written.length} unchanged.`
    + (big.length ? ` Over 250 KB: ${big.map(shot => shot.name).join(', ')}.` : ''));
} catch (error) {
  failed = true;
  if (activeServer) console.error(`The last lines Soldeck printed:\n${activeServer.log.slice(-30).join('\n')}`);
  console.error(`\nThe screenshots stopped (a picture of the page is in ${path.relative(ROOT_DIR, FAILURE_PICTURE)}):`);
  console.error(error instanceof Error ? error.stack ?? error.message : error);
}
await browser?.close().catch(() => undefined);
if (failed && options.keepOnFailure && !interrupted && activeServer) {
  console.error(`\nSoldeck keeps running on ${activeServer.settings.baseUrl} (its access key is in ${activeServer.settings.accessDir}). Ctrl+C stops it.`);
  // The Ctrl+C handler above stops Soldeck and ends the process.
  await new Promise(() => undefined);
}
await stopEverything(failed ? 1 : 0);
