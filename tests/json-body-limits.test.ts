import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { POST as postTraffic } from '../apps/web/src/app/api/services/[origin]/[id]/traffic-controls/route';
import { listDeployments, postDeployment } from '../apps/web/src/deployments-api';
import { createOperationHandler } from '../apps/web/src/operations-api';
import { linkedRequest } from './access-cookie';

test('traffic, deployments and operations reject oversized JSON streams without Content-Length', async () => {
  const id = randomUUID();
  const get = vi.fn();
  const makeRequest = (chunkSize = 36 * 1024) => {
    const stream = new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        controller.enqueue(encoder.encode('{"data":"'));
        controller.enqueue(encoder.encode('a'.repeat(chunkSize)));
        controller.enqueue(encoder.encode('b'.repeat(chunkSize)));
        controller.enqueue(encoder.encode('"}'));
        controller.close();
      },
    });
    const options = { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: stream, duplex: 'half' };
    return linkedRequest('http://localhost', options);
  };
  expect(makeRequest().headers.has('content-length')).toBe(false);
  expect((await postTraffic(makeRequest(), { params: Promise.resolve({ origin: 'external', id }) })).status).toBe(413);
  expect((await postDeployment(id, makeRequest(), get)).status).toBe(413);
  expect((await createOperationHandler(makeRequest(260 * 1024), get)).status).toBe(413);
  expect(get).not.toHaveBeenCalled();
});

test('deployment endpoints return 404 for malformed environment IDs before querying the store', async () => {
  const get = vi.fn();
  const request = linkedRequest('http://localhost', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  expect((await postDeployment('invalid-id', request, get)).status).toBe(404);
  expect((await listDeployments('invalid-id', linkedRequest('http://localhost'), get)).status).toBe(404);
  expect(get).not.toHaveBeenCalled();
});

test('only the route that creates Operations takes a body over the default limit (a secret value can be large)', async () => {
  const { POST: createOperation } = await import('../apps/web/src/app/api/operations/route');
  const { POST: confirmOperation } = await import('../apps/web/src/app/api/operations/[id]/confirm/route');
  const { OPERATION_BODY_LIMIT_BYTES } = await import('../apps/web/src/operations-api');
  const { DEFAULT_BODY_LIMIT_BYTES } = await import('../apps/web/src/json-body');
  expect(OPERATION_BODY_LIMIT_BYTES).toBe(512 * 1024);
  const post = (size: number) => linkedRequest('http://127.0.0.1:3000/api/operations', {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify({ value: 'a'.repeat(size) }),
  });
  // Above the default, below the Operation limit: the body is read, and refused for what it says (no Operation type).
  const accepted = await createOperation(post(DEFAULT_BODY_LIMIT_BYTES + 1024), {});
  expect(accepted.status).not.toBe(413);
  expect(accepted.status).toBe(400);
  expect((await createOperation(post(OPERATION_BODY_LIMIT_BYTES), {})).status).toBe(413);
  // Every other route keeps the default.
  const context = { params: Promise.resolve({ id: randomUUID() }) };
  expect((await confirmOperation(post(DEFAULT_BODY_LIMIT_BYTES + 1024), context)).status).toBe(413);
});
