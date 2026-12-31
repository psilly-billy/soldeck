// pnpm access-link — prints a one-time link that links a browser to the Soldeck you run.
//
// Soldeck answers only requests that carry your access key (docs/adr/0008-access-key-for-the-local-port.md):
// a secret in your user account's own settings folder. A browser gets it, as a cookie, by opening a link once.
//
//   pnpm access-link            a fresh link (works once, for 10 minutes)
//   pnpm access-link --cookie   the Cookie header for command-line use, for example
//                               { printf 'Cookie: '; pnpm --silent access-link --cookie; } | curl -H @- http://127.0.0.1:3000/api/health
//                               (on standard input, so the key is never on a command line other users can read)
//   pnpm access-link --reset    replaces the key: every browser must be linked again
//   --port <port>               the web port, when it is not SOLDECK_WEB_PORT (default 3000)
import { loadRootEnv } from './env.mjs';
import { newAccessLink, rootDirFrom, webPort } from './checks';
import {
  accessCookieHeader, accessDirectory, AccessKeyError, readOrCreateAccessKey, resetAccessKey,
} from '../../packages/core/src/local-access-key';
import { parsePort } from '../../packages/db/src/local-database-url';

const USAGE = [
  'Usage: pnpm access-link [--port <port>]',
  '       pnpm access-link --cookie',
  '       pnpm access-link --reset [--port <port>]',
  '',
  '  (no option)  print a link that links a browser to Soldeck (works once, for 10 minutes)',
  '  --cookie     print the Cookie header value for command-line clients such as curl',
  '  --reset      replace the access key: every browser must be linked again',
  '  --port <n>   the web port, when it is not SOLDECK_WEB_PORT (default 3000)',
].join('\n');

const argv = process.argv.slice(2);
const known = new Set(['--cookie', '--reset', '--port', '--help', '-h']);
const portIndex = argv.findIndex(a => a === '--port' || a.startsWith('--port='));
const unknown = argv.filter((a, index) => !known.has(a) && !a.startsWith('--port=') && !(portIndex !== -1 && index === portIndex + 1 && argv[portIndex] === '--port'));
if (argv.includes('--help') || argv.includes('-h')) {
  console.log(USAGE);
  process.exit(0);
}
if (unknown.length || (argv.includes('--cookie') && argv.includes('--reset'))) {
  console.error(USAGE);
  process.exit(2);
}

const env = loadRootEnv(rootDirFrom(import.meta.url));
const port = portIndex === -1
  ? webPort(env)
  : parsePort(argv[portIndex].includes('=') ? argv[portIndex].split('=')[1] : argv[portIndex + 1]);
if (!port) {
  console.error(USAGE);
  process.exit(2);
}
const folder = accessDirectory(env);

try {
  if (argv.includes('--cookie')) {
    // Only the value, so it can be used inside a command.
    console.log(accessCookieHeader(readOrCreateAccessKey(folder)));
  } else {
    if (argv.includes('--reset')) {
      resetAccessKey(folder);
      console.log('The access key was replaced. Every browser must be linked again, and a running Soldeck uses the new key from its next request.');
    }
    console.log(`Open this link once to use Soldeck in this browser: ${newAccessLink(port, env)}`);
    console.log('It works once, for 10 minutes.');
  }
} catch (error) {
  console.error(error instanceof AccessKeyError ? error.message : `Soldeck could not use its access key in ${folder}.`);
  process.exit(1);
}
