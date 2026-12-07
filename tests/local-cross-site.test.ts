import { describe, expect, test } from 'vitest';
import { authorizeRequest } from '../apps/web/src/auth';

// Soldeck has no password of its own: anything that reaches the loopback port acts as the signed-in
// Google account. These are the requests only a web page on another site would send.
const env = { NODE_ENV: 'test' } as NodeJS.ProcessEnv;
const post = (headers: Record<string, string>, url = 'http://127.0.0.1:3000/api/x') =>
  new Request(url, { method: 'POST', headers, body: '{}' });

describe('Soldeck refuses cross-site browser requests', () => {
  test('a command-line client (no browser headers) is allowed', async () => {
    await expect(authorizeRequest(post({}), env)).resolves.toMatchObject({ actor: 'you@example.com' });
  });

  test('the app itself is allowed, under either loopback name', async () => {
    await expect(authorizeRequest(post({ origin: 'http://127.0.0.1:3000', 'sec-fetch-site': 'same-origin', host: '127.0.0.1:3000' }), env))
      .resolves.toBeDefined();
    await expect(authorizeRequest(post({ origin: 'http://localhost:3000', host: 'localhost:3000' }), env)).resolves.toBeDefined();
  });

  test.each([
    ['another site', { origin: 'https://evil.example' }],
    ['another local app on a different port', { origin: 'http://localhost:5173' }],
    ['a cross-site form post', { 'sec-fetch-site': 'cross-site' }],
    ['a same-site (other port) fetch', { 'sec-fetch-site': 'same-site' }],
    ['an opaque origin', { origin: 'null' }],
  ])('a state-changing request from %s gets 403', async (_name, headers) => {
    await expect(authorizeRequest(post(headers), env)).rejects.toMatchObject({ status: 403 });
  });

  test('a Host that is not a loopback name is refused even for a read (DNS rebinding)', async () => {
    const request = new Request('http://127.0.0.1:3000/api/x', { headers: { host: 'evil.example:3000' } });
    await expect(authorizeRequest(request, env)).rejects.toMatchObject({ status: 403 });
  });

  test('a cross-site read without a foreign Host is still answered (the browser hides the answer from the page)', async () => {
    const request = new Request('http://127.0.0.1:3000/api/x', { headers: { origin: 'https://evil.example', host: '127.0.0.1:3000' } });
    await expect(authorizeRequest(request, env)).resolves.toBeDefined();
  });
});
