import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { once } from 'node:events';
import { test } from 'vitest';
import { createReceiver } from './receiver.mjs';

test('publishes the exact signed GitHub payload for the configured repository', async t => {
  const secret = 'test-secret';
  const repository = 'example/fixture';
  const delivery = 'aa1db1fd-e6e9-4dae-9fa6-0f775be73c4d';
  const published = [];
  const server = createReceiver({ secret, repository, async publish(message) { published.push(message); } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.onTestFinished(() => new Promise(resolve => server.close(resolve)));
  const url = `http://127.0.0.1:${server.address().port}`;
  const body = `{ "repository": { "full_name": "${repository}" }, "text": "é 🙂" }\n`;
  const send = (rawBody, { event = 'push', signature = 'sha256=' + createHmac('sha256', secret).update(rawBody).digest('hex') } = {}) =>
    fetch(`${url}/github/webhook`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json', 'x-github-event': event, 'x-github-delivery': delivery,
        'x-hub-signature-256': signature,
      },
      body: rawBody,
    });

  assert.equal((await fetch(`${url}/admin`)).status, 404);
  assert.equal((await send(body, { signature: 'sha256=' + 'a'.repeat(64) })).status, 401);
  assert.equal((await send(body.replace(repository, 'example/other'))).status, 403);
  assert.equal((await send(body, { event: 'ping' })).status, 204);
  assert.equal((await send(body)).status, 202);
  assert.deepEqual(published, [{
    data: Buffer.from(body).toString('base64'),
    attributes: { signature: 'sha256=' + createHmac('sha256', secret).update(body).digest('hex'), event: 'push', delivery },
  }]);
});

test('a shared App receiver publishes pushes for multiple installations and repositories', async t => {
  const secret = 'app-secret';
  const published = [];
  const server = createReceiver({ secret, mode: 'app', async publish(message) { published.push(message); } });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.onTestFinished(() => new Promise(resolve => server.close(resolve)));
  const send = (payload, event = 'push', signingSecret = secret) => {
    const body = JSON.stringify(payload);
    return fetch(`http://127.0.0.1:${server.address().port}/github/webhook`, {
      method: 'POST', headers: {
        'content-type': 'application/json', 'x-github-event': event,
        'x-github-delivery': 'aa1db1fd-e6e9-4dae-9fa6-0f775be73c4d',
        'x-hub-signature-256': 'sha256=' + createHmac('sha256', signingSecret).update(body).digest('hex'),
      }, body,
    });
  };
  const first = { repository: { id: 12, full_name: 'example/first' }, installation: { id: 34 } };
  const second = { repository: { id: 56, full_name: 'another/second' }, installation: { id: 78 } };
  assert.equal((await send({}, 'ping')).status, 204);
  assert.equal((await send({}, 'installation')).status, 204);
  assert.equal((await send({ repository: first.repository })).status, 400);
  assert.equal((await send(first, 'push', 'wrong-secret')).status, 401);
  assert.equal((await send(first)).status, 202);
  assert.equal((await send(second)).status, 202);
  assert.deepEqual(published.map(({ data }) => JSON.parse(Buffer.from(data, 'base64').toString('utf8'))), [first, second]);
});
