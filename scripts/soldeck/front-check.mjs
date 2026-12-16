// Loaded (`node --import`, through NODE_OPTIONS set by next-dev.mjs) into the process that runs the web
// server, before Next.js starts: the production server of `pnpm start` and the development server of
// `pnpm dev` alike. A connection that did not arrive at a loopback address of this computer is closed
// unanswered. Every other request and connection upgrade passes Soldeck's two checks ("this computer,
// and this user": apps/web/src/front-check.ts) before Next.js sees it. Without this the development
// server's own addresses (`/__nextjs_…`, `/_next/mcp`, the hot-reload websocket), which are answered
// before the proxy runs, would need no access key.
//
// Plain JavaScript: it runs before any TypeScript loader. The checks themselves are the app's TypeScript
// code, loaded on the first request with tsx's scoped import (it does not change how Next.js loads files).
// If they cannot be loaded, every request is refused.
//
// The checks first ask the system which user holds the other end of the connection (once per
// connection: apps/web/src/loopback-peer.ts). Where that takes a moment, the check gives a promise,
// and the request reaches Next.js only once the promise says it was not refused.
import http from 'node:http';
import https from 'node:https';

/** Server events that carry a request (apps/web/src/front-check.ts exports the same list; a test compares them). */
export const CHECKED_SERVER_EVENTS = new Set(['request', 'checkContinue', 'checkExpectation', 'upgrade', 'connect']);
/** How the app sees that this file was loaded into its process (apps/web/src/local-access.ts). */
export const FRONT_CHECK_MARKER = Symbol.for('soldeck.front-check');

/**
 * True when `address` (the address of this computer a connection arrived at, `socket.localAddress`)
 * is a loopback address: 127.0.0.0/8, ::1, or 127.x written as an IPv6-mapped address.
 */
export function isLoopbackAddress(address) {
  if (typeof address !== 'string') return false;
  const plain = address.toLowerCase().replace(/^::ffff:/, '');
  return plain === '::1' || /^127\.\d{1,3}\.\d{1,3}\.\d{1,3}$/.test(plain);
}

/**
 * Where the server really listens is the only thing that keeps other computers out, whatever the
 * settings say. A connection that arrived at any other address of this computer (the server was
 * started on 0.0.0.0, `::` or a network address by mistake) is closed without an answer, before
 * any check or Next.js reads it.
 */
function arrivedFromOutside(args) {
  const socket = args[0]?.socket;
  if (isLoopbackAddress(socket?.localAddress)) return false;
  try {
    socket?.destroy();
  } catch {
    // The connection is gone already.
  }
  return true;
}

let warnedAbout = null;
function noteListening(server) {
  let address;
  try {
    address = server.address();
  } catch {
    return;
  }
  // A pipe (string) or a server that is not listening says nothing about the network.
  if (!address || typeof address !== 'object' || isLoopbackAddress(address.address) || warnedAbout === address.address) return;
  warnedAbout = address.address;
  console.error(`Soldeck listens on ${address.address}, which other computers can reach. It refuses every connection that does not come `
    + 'to 127.0.0.1 or ::1. Stop it and start it with pnpm start.');
}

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

/**
 * Node removes its own socket error listener right before emitting `upgrade` and `connect`. While
 * an async check runs, attach a temporary error listener so a peer reset (`ECONNRESET`) does not
 * surface as an uncaught exception before the server's own listener runs.
 */
function guardSocketWhileWaiting(event, args) {
  if (event !== 'upgrade' && event !== 'connect') return () => {};
  const socket = args[1];
  if (!socket || typeof socket.on !== 'function' || typeof socket.off !== 'function') return () => {};
  const ignore = () => {};
  socket.on('error', ignore);
  return () => socket.off('error', ignore);
}

/**
 * Hands the request on to the server's own listeners once the check says it was not refused. The
 * check answers true (refused and answered), false (go on), or a promise of either.
 */
function afterTheCheck(server, emit, event, args, refused) {
  if (refused === true) return true;
  if (refused === false) return emit.call(server, event, ...args);
  const releaseErrorGuard = guardSocketWhileWaiting(event, args);
  Promise.resolve(refused).then(answered => answered !== false, () => {
    try {
      args[1]?.destroy();
    } catch {
      // The connection is gone already.
    }
    return true;
  }).then(answered => {
    // Outside the promise, so an error in a listener of the server is reported as it always is.
    if (!answered) {
      setImmediate(() => {
        releaseErrorGuard();
        emit.call(server, event, ...args);
      });
    }
  });
  return true;
}

for (const Server of [http.Server, https.Server]) {
  const emit = Server.prototype.emit;
  Server.prototype.emit = function checkedEmit(event, ...args) {
    if (event === 'listening') noteListening(this);
    if (!CHECKED_SERVER_EVENTS.has(event)) return emit.call(this, event, ...args);
    if (arrivedFromOutside(args)) return true;
    if (refuse) return afterTheCheck(this, emit, event, args, refuse(event, args));
    // The first requests wait for the checks to load; none is handed to Next.js unchecked.
    const releaseErrorGuard = guardSocketWhileWaiting(event, args);
    load().then(() => true, error => {
      refuseEverything(event, args, error);
      return false;
    }).then(loaded => {
      // Outside the promise, so an error in a listener of the server is reported as it always is.
      if (loaded) {
        setImmediate(() => {
          const refused = refuse(event, args);
          if (refused === false) {
            releaseErrorGuard();
            emit.call(this, event, ...args);
          } else {
            afterTheCheck(this, emit, event, args, refused);
            if (refused !== true) releaseErrorGuard();
          }
        });
      }
    });
    return true;
  };
}

globalThis[FRONT_CHECK_MARKER] = true;
