// Loaded (`node --import`, through NODE_OPTIONS set by next-dev.mjs) into the process that runs the web
// server, before Next.js starts. Every request and every connection upgrade passes Soldeck's two checks
// ("this computer, and this user": apps/web/src/front-check.ts) before Next.js sees it. Without this the
// development server's own addresses (`/__nextjs_…`, `/_next/mcp`, the hot-reload websocket), which are
// answered before the proxy runs, would need no access key.
//
// Plain JavaScript: it runs before any TypeScript loader. The checks themselves are the app's TypeScript
// code, loaded on the first request with tsx's scoped import (it does not change how Next.js loads files).
// If they cannot be loaded, every request is refused.
import http from 'node:http';
import https from 'node:https';

/** Server events that carry a request (apps/web/src/front-check.ts exports the same list; a test compares them). */
export const CHECKED_SERVER_EVENTS = new Set(['request', 'checkContinue', 'checkExpectation', 'upgrade', 'connect']);
/** How the app sees that this file was loaded into its process (apps/web/src/local-access.ts). */
export const FRONT_CHECK_MARKER = Symbol.for('soldeck.front-check');

let refuse = null;
let loading = null;

function load() {
  loading ??= import('tsx/esm/api')
    .then(({ tsImport }) => tsImport(new URL('../../apps/web/src/front-check.ts', import.meta.url).href, import.meta.url))
    .then(module => {
      if (typeof module.refuseBeforeTheServer !== 'function') throw new Error('front-check.ts does not export refuseBeforeTheServer.');
      refuse = module.refuseBeforeTheServer;
    });
  return loading;
}

let told = false;
function refuseEverything(event, args, error) {
  if (!told) {
    told = true;
    console.error('Soldeck could not load its request check, so every request is refused. Stop Soldeck and run pnpm install, then pnpm start.', error);
  }
  const second = args[1];
  try {
    if (event === 'upgrade' || event === 'connect') {
      second.destroy();
    } else {
      second.statusCode = 503;
      second.setHeader('Content-Type', 'text/plain; charset=utf-8');
      second.setHeader('Cache-Control', 'no-store');
      second.setHeader('X-Content-Type-Options', 'nosniff');
      second.setHeader('X-Frame-Options', 'DENY');
      second.setHeader('Content-Security-Policy', "default-src 'none'; frame-ancestors 'none'");
      second.setHeader('Referrer-Policy', 'no-referrer');
      second.setHeader('Connection', 'close');
      second.end('Soldeck could not load its request check, so this request was refused. See the terminal where Soldeck runs.\n');
    }
  } catch {
    // The connection is gone already.
  }
}

for (const Server of [http.Server, https.Server]) {
  const emit = Server.prototype.emit;
  Server.prototype.emit = function checkedEmit(event, ...args) {
    if (!CHECKED_SERVER_EVENTS.has(event)) return emit.call(this, event, ...args);
    if (refuse) return refuse(event, args) ? true : emit.call(this, event, ...args);
    // The first requests wait for the checks to load; none is handed to Next.js unchecked.
    load().then(() => true, error => {
      refuseEverything(event, args, error);
      return false;
    }).then(loaded => {
      // Outside the promise, so an error in a listener of the server is reported as it always is.
      if (loaded && !refuse(event, args)) setImmediate(() => emit.call(this, event, ...args));
    });
    return true;
  };
}

globalThis[FRONT_CHECK_MARKER] = true;
