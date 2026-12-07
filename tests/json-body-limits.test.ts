import { randomUUID } from 'node:crypto';
import { expect, test, vi } from 'vitest';
import { POST as postTraffic } from '../apps/web/src/app/api/services/[origin]/[id]/traffic-controls/route';
import { listDeployments, postDeployment } from '../apps/web/src/deployments-api';
import { createOperationHandler } from '../apps/web/src/operations-api';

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
    return new Request('http://localhost', options);
  };
  expect(makeRequest().headers.has('content-length')).toBe(false);
  expect((await postTraffic(makeRequest(), { params: Promise.resolve({ origin: 'external', id }) })).status).toBe(413);
  expect((await postDeployment(id, makeRequest(), get)).status).toBe(413);
  expect((await createOperationHandler(makeRequest(260 * 1024), get)).status).toBe(413);
  expect(get).not.toHaveBeenCalled();
});

test('deployment endpoints return 404 for malformed environment IDs before querying the store', async () => {
  const get = vi.fn();
  const request = new Request('http://localhost', { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: '{}' });
  expect((await postDeployment('invalid-id', request, get)).status).toBe(404);
  expect((await listDeployments('invalid-id', new Request('http://localhost'), get)).status).toBe(404);
  expect(get).not.toHaveBeenCalled();
});
