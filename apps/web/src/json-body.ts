export class JsonBodyTooLarge extends Error {
  constructor(limit: number) {
    super(`The JSON request body exceeds ${limit / 1024} KiB.`);
  }
}

const defaultLimit = 64 * 1024;

export async function readJsonBody(request: Request, limit = defaultLimit) {
  if (Number(request.headers.get('content-length')) > limit) throw new JsonBodyTooLarge(limit);
  const reader = request.body?.getReader();
  if (!reader) throw new SyntaxError('Missing JSON body.');
  const bytes = new Uint8Array(limit);
  let length = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (length + value.byteLength > limit) {
        void reader.cancel().catch(() => undefined);
        throw new JsonBodyTooLarge(limit);
      }
      bytes.set(value, length);
      length += value.byteLength;
    }
    return JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes.subarray(0, length)));
  } catch (error) {
    if (error instanceof JsonBodyTooLarge) throw error;
    throw new SyntaxError('Invalid JSON body.');
  } finally {
    reader.releaseLock();
  }
}
