import { createHmac, timingSafeEqual } from 'node:crypto';
import { createServer } from 'node:http';
import { pathToFileURL } from 'node:url';

const maxBodyBytes = 9 * 1024 * 1024;

export function createReceiver({ secret, repository, publish, mode = 'repository' }) {
  if (!secret || !['app', 'repository'].includes(mode) || (mode === 'repository' && !repository)) {
    throw new Error('Configure the webhook secret and receiver mode. Repository mode requires a repository.');
  }

  return createServer(async (request, response) => {
    const finish = status => response.writeHead(status).end();
    if (request.url !== '/github/webhook' || request.method !== 'POST') return finish(404);
    if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') return finish(415);
    const signature = request.headers['x-hub-signature-256'];
    const event = request.headers['x-github-event'];
    const delivery = request.headers['x-github-delivery'];
    if (typeof signature !== 'string' || !/^sha256=[a-f0-9]{64}$/.test(signature)) return finish(401);
    if (typeof delivery !== 'string' || !/^[a-f0-9]{8}(?:-[a-f0-9]{4}){3}-[a-f0-9]{12}$/i.test(delivery)) return finish(400);

    const chunks = [];
    let length = 0;
    const stream = request.iterator({ destroyOnReturn: false });
    try {
      for await (const chunk of stream) {
        length += chunk.length;
        if (length > maxBodyBytes) {
          response.setHeader('connection', 'close');
          return finish(413);
        }
        chunks.push(chunk);
      }
    } catch {
      return finish(400);
    }

    const rawBody = Buffer.concat(chunks, length);
    const digest = createHmac('sha256', secret).update(rawBody).digest();
    if (!timingSafeEqual(Buffer.from(signature.slice(7), 'hex'), digest)) return finish(401);
    let body;
    try {
      body = JSON.parse(rawBody.toString('utf8'));
    } catch {
      return finish(400);
    }
    const repositoryName = body?.repository?.full_name;
    if (mode === 'repository') {
      if (typeof repositoryName !== 'string' || repositoryName.toLowerCase() !== repository.toLowerCase() || body?.installation !== undefined) return finish(403);
      if (event === 'ping') return finish(204);
      if (event !== 'push') return finish(400);
    } else {
      // Installation events can accompany an App install or repository selection. Pushes carry the routing IDs.
      if (event !== 'push') return finish(204);
      if (!Number.isSafeInteger(body?.installation?.id) || body.installation.id <= 0 ||
          !Number.isSafeInteger(body?.repository?.id) || body.repository.id <= 0) return finish(400);
    }

    try {
      await publish({ data: rawBody.toString('base64'), attributes: { signature, event, delivery } });
      return finish(202);
    } catch {
      console.error('Failed to publish GitHub webhook delivery', delivery);
      return finish(503);
    }
  });
}

function createPublisher(topic) {
  if (!/^projects\/[a-z][a-z0-9-]+\/topics\/[\w.-]+$/.test(topic ?? '')) throw new Error('Configure the Pub/Sub topic.');
  let cached;
  return async message => {
    if (!cached || cached.refreshAt < Date.now()) {
      const metadata = await fetch('http://metadata.google.internal/computeMetadata/v1/instance/service-accounts/default/token', {
        headers: { 'Metadata-Flavor': 'Google' },
        redirect: 'error',
        signal: AbortSignal.timeout(2_000),
      });
      if (!metadata.ok || metadata.headers.get('Metadata-Flavor') !== 'Google') throw new Error('Metadata unavailable');
      const { access_token, expires_in } = await metadata.json();
      cached = { token: access_token, refreshAt: Date.now() + (expires_in - 60) * 1_000 };
    }
    const result = await fetch(`https://pubsub.googleapis.com/v1/${topic}:publish`, {
      method: 'POST',
      headers: { authorization: `Bearer ${cached.token}`, 'content-type': 'application/json' },
      body: JSON.stringify({ messages: [message] }),
      redirect: 'error',
      signal: AbortSignal.timeout(5_000),
    });
    if (result.status === 401) cached = undefined;
    if (!result.ok) throw new Error('Publish failed');
    await result.body?.cancel();
  };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  createReceiver({
    mode: process.env.GITHUB_WEBHOOK_MODE,
    repository: process.env.GITHUB_REPOSITORY,
    secret: process.env.GITHUB_WEBHOOK_SECRET,
    publish: createPublisher(process.env.GITHUB_WEBHOOK_TOPIC),
  }).listen(Number(process.env.PORT ?? 8080), '0.0.0.0');
}
