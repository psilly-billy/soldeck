import { createHmac } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { handleGitHubWebhook, type getDeployments } from '../apps/web/src/deployments-api';
import { GitHubProviderAdapter } from '../packages/core/src/deployments';

const limit = 1_048_576;
const secret = 'fixture-webhook-secret';
const git = new GitHubProviderAdapter(secret);
const validHeaders = {
  'content-type': 'application/json',
  'x-hub-signature-256': 'sha256=' + 'a'.repeat(64),
  'x-github-event': 'ping',
};

function streamingRequest(chunks: Uint8Array[], headers: Record<string, string>) {
  const cancel = vi.fn();
  const pull = vi.fn((controller: ReadableStreamDefaultController<Uint8Array>) => {
    const chunk = chunks.shift();
    if (chunk) controller.enqueue(chunk);
    else controller.close();
  });
  const body = new ReadableStream({ pull, cancel }, { highWaterMark: 0 });
  const request = new Request('http://localhost/api/webhooks/github', {
    method: 'POST', headers, body, ...{ duplex: 'half' },
  });
  return { request, pull, cancel };
}

test.each([
  [415, { ...validHeaders, 'content-type': 'text/plain' }],
  [401, { ...validHeaders, 'x-hub-signature-256': '' }],
  [401, { ...validHeaders, 'x-hub-signature-256': 'sha256=bad' }],
  [400, { ...validHeaders, 'x-github-event': '' }],
  [413, { ...validHeaders, 'content-length': String(limit + 1) }],
])('rejects invalid headers with %s before reading the webhook body', async (status, headers) => {
  const { request, pull } = streamingRequest([new Uint8Array([1])], headers);
  const get = vi.fn();
  expect((await handleGitHubWebhook(request, get, git)).status).toBe(status);
  expect(pull).not.toHaveBeenCalled();
  expect(request.bodyUsed).toBe(false);
  expect(get).not.toHaveBeenCalled();
});

test.each([undefined, '1'])('cancels an oversized stream with declared length %s', async declaredLength => {
  const headers = { ...validHeaders, ...(declaredLength ? { 'content-length': declaredLength } : {}) };
  const { request, cancel, pull } = streamingRequest(
    [new Uint8Array(limit), new Uint8Array(1), new Uint8Array(1)], headers,
  );
  const get = vi.fn();
  expect((await handleGitHubWebhook(request, get, git)).status).toBe(413);
  expect(cancel).toHaveBeenCalledOnce();
  expect(pull).toHaveBeenCalledTimes(2);
  expect(get).not.toHaveBeenCalled();
});

test('accepts exactly 1 MiB and verifies the HMAC over the original bytes', async () => {
  const bytes = new Uint8Array(limit).fill(0xff);
  const signature = 'sha256=' + createHmac('sha256', secret).update(bytes).digest('hex');
  const { request } = streamingRequest(
    [bytes.subarray(0, 9), bytes.subarray(9)], { ...validHeaders, 'x-hub-signature-256': signature },
  );
  const handleGitWebhook = vi.fn(async (headers: Headers, rawBody: Uint8Array) => {
    await git.verifyPush(headers, rawBody);
    return [];
  });
  const get = async () => ({ handleGitWebhook }) as unknown as Awaited<ReturnType<typeof getDeployments>>;
  const res = await handleGitHubWebhook(request, get, git);
  expect(res.status).toBe(202);
  expect(await res.json()).toEqual({ deployments: [] });
  expect(handleGitWebhook).toHaveBeenCalledOnce();
});
