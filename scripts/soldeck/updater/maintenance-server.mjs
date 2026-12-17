// What answers on Soldeck's address while an update has the app stopped: the supervisor binds the same address
// and port, so the browser that started the update sees its progress instead of "connection refused".
//
// It answers this computer only, as the app does:
// - a request from another computer, or with a Host that is not this computer's loopback address and port: 403;
// - a request another site started (Sec-Fetch-Site other than same-origin or none): 403;
// - GET /api/update/status, with the browser's access cookie: the same JSON as the app's route (401 without it).
//   The cookie is compared with a SHA-256 of the access key the stopping app passed over IPC: the supervisor never
//   holds the key itself;
// - any other GET that opens a page: the self-contained progress page (maintenance-page.mjs), under a
//   Content-Security-Policy that allows nothing but its one style block and one script block (by their hashes)
//   and requests to this address;
// - everything else: 503 {"code":"updating"}.
// Nothing is ever cached.
import { createHash, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';

/** The cookie names the app's access cookie may have: the old one, and one per port (local-access-key.ts). */
const ACCESS_COOKIE_NAME = /^soldeck_access(?:_[1-9][0-9]{0,4})?$/;
const LOOPBACK_ADDRESS = /^(?:127\.\d{1,3}\.\d{1,3}\.\d{1,3}|::1|::ffff:127\.\d{1,3}\.\d{1,3}\.\d{1,3})$/;

const sha256 = text => createHash('sha256').update(text, 'utf8').digest();

/**
 * The Content-Security-Policy for `html`: its one `<style>` and one `<script>` block allowed by their SHA-256.
 * Throws when the page does not have exactly one of each (a page that changed shape is not served loosely).
 */
export function maintenancePagePolicy(html) {
  const blocks = tag => [...html.matchAll(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`, 'g'))].map(match => match[1]);
  const styles = blocks('style');
  const scripts = blocks('script');
  if (styles.length !== 1 || scripts.length !== 1 || (html.match(/<style\b/g) ?? []).length !== 1 || (html.match(/<script\b/g) ?? []).length !== 1) {
    throw new Error('The maintenance page must have exactly one <style> and one <script> block, without attributes.');
  }
  const hash = text => `'sha256-${createHash('sha256').update(text, 'utf8').digest('base64')}'`;
  return [
    "default-src 'none'", `script-src ${hash(scripts[0])}`, `style-src ${hash(styles[0])}`, "connect-src 'self'",
    "img-src 'none'", "base-uri 'none'", "form-action 'none'", "frame-ancestors 'none'",
  ].join('; ');
}

/** Every value sent under one of the access cookie's names. */
function accessCookieValues(header) {
  if (typeof header !== 'string') return [];
  const values = [];
  for (const part of header.split(';')) {
    const at = part.indexOf('=');
    if (at <= 0 || !ACCESS_COOKIE_NAME.test(part.slice(0, at).trim())) continue;
    values.push(part.slice(at + 1).trim());
  }
  return values;
}

/** Whether a cookie carries the key whose SHA-256 (hex) is `keyHash`. */
export function cookieMatchesHash(header, keyHash) {
  if (typeof keyHash !== 'string' || !/^[0-9a-f]{64}$/i.test(keyHash)) return false;
  const expected = Buffer.from(keyHash, 'hex');
  let found = false;
  for (const value of accessCookieValues(header)) if (value && timingSafeEqual(sha256(value), expected)) found = true;
  return found;
}

/** Whether `host` (a Host header) names this computer's loopback address on `port`. */
export function isLoopbackHost(host, port) {
  if (typeof host !== 'string') return false;
  const match = /^(127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i.exec(host.trim());
  return !!match && Number(match[2]) === port;
}

function isPageNavigation(headers) {
  const mode = headers['sec-fetch-mode'];
  const destination = headers['sec-fetch-dest'];
  if (mode || destination) return mode === 'navigate' && (!destination || destination === 'document');
  return String(headers.accept ?? '').toLowerCase().includes('text/html');
}

const COMMON_HEADERS = {
  'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
  'X-Frame-Options': 'DENY', 'Cross-Origin-Resource-Policy': 'same-origin',
};

function sendJson(response, status, body) {
  response.writeHead(status, { ...COMMON_HEADERS, 'Content-Type': 'application/json; charset=utf-8' });
  response.end(JSON.stringify(body));
}

/**
 * The request handler. `readStatus()` answers the JSON for GET /api/update/status (the same shape as the app's
 * route). `keyHash`: SHA-256 (hex) of the access key. `port`: the port the browser uses.
 */
export function maintenanceHandler({ port, keyHash, html, readStatus }) {
  const policy = maintenancePagePolicy(html);
  return (request, response) => {
    const remote = request.socket.remoteAddress ?? '';
    const site = request.headers['sec-fetch-site'];
    if (!LOOPBACK_ADDRESS.test(remote) || !isLoopbackHost(request.headers.host, port)) {
      sendJson(response, 403, { code: 'forbidden', error: 'Soldeck answers this computer only.' });
      return;
    }
    if (site !== undefined && site !== 'same-origin' && site !== 'none') {
      sendJson(response, 403, { code: 'cross_site', error: 'This request was started by another site.' });
      return;
    }
    let path = '/';
    try {
      path = new URL(request.url ?? '/', 'http://127.0.0.1').pathname;
    } catch {
      // Answered as any other request below.
    }
    if (request.method === 'GET' && path === '/api/update/status') {
      if (!cookieMatchesHash(request.headers.cookie, keyHash)) {
        sendJson(response, 401, { code: 'access_link_required', error: 'Open Soldeck with the link pnpm start printed.' });
        return;
      }
      let status;
      try {
        status = readStatus();
      } catch {
        status = null;
      }
      if (!status) sendJson(response, 503, { code: 'updating', error: 'Soldeck is updating.' });
      else sendJson(response, 200, status);
      return;
    }
    if (request.method === 'GET' && !path.startsWith('/api/') && isPageNavigation(request.headers)) {
      response.writeHead(200, { ...COMMON_HEADERS, 'Content-Type': 'text/html; charset=utf-8', 'Content-Security-Policy': policy });
      response.end(html);
      return;
    }
    sendJson(response, 503, { code: 'updating', error: 'Soldeck is updating. Try again in a moment.' });
  };
}

/**
 * Starts answering on `host`:`port`. The app may still be letting go of the port: binding is tried again for up to
 * `bindTimeoutMs`. Answers `{ close() }`, which also ends open connections, so the port is free when it resolves.
 */
export function startMaintenanceServer({ host = '127.0.0.1', port, keyHash, html, readStatus, bindTimeoutMs = 15_000 }) {
  const handler = maintenanceHandler({ port, keyHash, html, readStatus });
  const deadline = Date.now() + bindTimeoutMs;
  return new Promise((resolve, reject) => {
    const attempt = () => {
      const server = createServer(handler);
      server.keepAliveTimeout = 2_000;
      server.once('error', error => {
        server.close();
        if (error.code === 'EADDRINUSE' && Date.now() < deadline) setTimeout(attempt, 250);
        else reject(error);
      });
      server.listen({ host, port, exclusive: true }, () => {
        resolve({
          server,
          close: () => new Promise(done => {
            server.close(() => done());
            server.closeAllConnections?.();
          }),
        });
      });
    };
    attempt();
  });
}
