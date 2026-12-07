import { OwnershipRequestError, type resourceAdoption } from '@soldeck/db';
import type { ActorContext } from '@soldeck/core';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { getOwnershipRuntime } from './runtime';
import { splitConfirmOverrides } from '../../../packages/core/src/overrides';

type Endpoint = 'adopt' | 'claim' | 'release' | 'read' | 'list' | 'confirm' | 'cancel' | 'reconcile';
type GetService = (actor: ActorContext) => Promise<ReturnType<typeof resourceAdoption>>;

export async function handleOwnershipRequest(endpoint: Endpoint, id: string, request: Request,
  getService: GetService = getOwnershipRuntime): Promise<Response> {
  try {
    const read = endpoint === 'read' || endpoint === 'list';
    const actor = await authorizeRequest(request);
    let body: Record<string, unknown> = {};
    let confirmed: ReadonlySet<string> = new Set();
    if (!read) {
      if (request.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase() !== 'application/json') {
        return jsonNoStore({ error: 'Use application/json.' }, { status: 415 });
      }
      const parsed: unknown = await request.json();
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        throw new OwnershipRequestError('Provide a JSON object.', 400);
      }
      ({ body, confirmed } = splitConfirmOverrides(parsed as Record<string, unknown>));
    }
    const allowedFields = endpoint === 'adopt' ? ['requestId', 'environmentId']
      : endpoint === 'claim' ? ['requestId', 'environmentId', 'confirmationName']
      : endpoint === 'release' ? ['requestId']
      : endpoint === 'confirm' ? ['previewDigest', 'confirmationText'] : [];
    if (Object.keys(body).some(field => !allowedFields.includes(field))) {
      throw new OwnershipRequestError('The request body contains an unknown field.', 400);
    }
    const service = await getService(actor);
    if (endpoint === 'read') return jsonNoStore(await service.read(id));
    if (endpoint === 'list') return jsonNoStore({ changes: await service.list(id) });
    if (endpoint === 'claim') {
      if (typeof body.requestId !== 'string' || typeof body.environmentId !== 'string') {
        throw new OwnershipRequestError('Provide a request ID and a valid target Environment for adoption.', 400);
      }
      // The typed name is checked against the resource's exact name on the server.
      return jsonNoStore(await service.claim(id, body.requestId, body.environmentId,
        typeof body.confirmationName === 'string' ? body.confirmationName : '', confirmed), { status: 202 });
    }
    if (endpoint === 'adopt' || endpoint === 'release') {
      if (typeof body.requestId !== 'string' || (endpoint === 'adopt' && typeof body.environmentId !== 'string')) {
        throw new OwnershipRequestError('Provide a request ID and a valid target Environment for adoption.', 400);
      }
      const change = endpoint === 'adopt'
        ? await service.adopt(id, body.requestId, body.environmentId as string, confirmed)
        : await service.release(id, body.requestId, confirmed);
      return jsonNoStore(change, { status: 202 });
    }
    if (endpoint === 'confirm') {
      if (typeof body.previewDigest !== 'string' || !/^[a-f0-9]{64}$/.test(body.previewDigest) ||
          (body.confirmationText !== undefined && typeof body.confirmationText !== 'string')) {
        throw new OwnershipRequestError('Provide a valid preview digest and optional Environment name.', 400);
      }
      return jsonNoStore(await service.transition(id, endpoint, {
        previewDigest: body.previewDigest, confirmationText: body.confirmationText, confirmOverrides: confirmed,
      }), { status: 202 });
    }
    return jsonNoStore(await service.transition(id, endpoint), { status: endpoint === 'cancel' ? 200 : 202 });
  } catch (error) {
    const auth = authErrorResponse(error);
    if (auth) return auth;
    if (error instanceof OwnershipRequestError) {
      return jsonNoStore({ error: error.message, ...(error.code ? { code: error.code } : {}) }, { status: error.status });
    }
    if (error instanceof SyntaxError) return jsonNoStore({ error: 'Invalid JSON body.' }, { status: 400 });
    return jsonNoStore({ error: 'The ownership change request failed.' }, { status: 500 });
  }
}
