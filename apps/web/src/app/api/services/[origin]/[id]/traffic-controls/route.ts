import { JsonBodyTooLarge, readJsonBody } from '../../../../../../json-body';
import {
  InvalidOperationError,
  isUuid,
  OperationConfirmationError,
  OperationNotFound,
} from '@soldeck/core';
import { authErrorResponse, authorizeRequest, jsonNoStore } from '../../../../../../auth';
import { getOperationsService } from '../../../../../../operations-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ origin: string; id: string }> };

function parseOrigin(value: string): 'managed' | 'external' {
  if (value === 'managed' || value === 'external') return value;
  throw new OperationNotFound('Service not found.');
}

function handleError(error: unknown): Response {
  const authResponse = authErrorResponse(error);
  if (authResponse) return authResponse;
  if (error instanceof JsonBodyTooLarge) return jsonNoStore({ error: error.message }, { status: 413 });
  if (error instanceof InvalidOperationError) {
    return jsonNoStore({ error: error.message }, { status: 400 });
  }
  if (error instanceof OperationConfirmationError) {
    return jsonNoStore({ error: error.message }, { status: error.reason === 'invalid_state' ? 409 : 400 });
  }
  if (error instanceof OperationNotFound) {
    return jsonNoStore({ error: error.message }, { status: 404 });
  }
  return jsonNoStore(
    { error: 'Service traffic control request failed. Check the Soldeck configuration and try again.' },
    { status: 500 },
  );
}

export async function GET(request: Request, { params }: Context) {
  try {
    const actor = await authorizeRequest(request);
    const { origin: rawOrigin, id } = await params;
    const origin = parseOrigin(rawOrigin);
    if (!isUuid(id)) throw new OperationNotFound('Service not found.');
    const service = await getOperationsService(actor);
    const state = await service.getServiceTrafficControl(origin, id);
    return jsonNoStore(state, { status: 200 });
  } catch (error) {
    return handleError(error);
  }
}

export async function POST(request: Request, { params }: Context) {
  try {
    const actor = await authorizeRequest(request);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 });
    }
    const { origin: rawOrigin, id } = await params;
    const origin = parseOrigin(rawOrigin);
    if (!isUuid(id)) throw new OperationNotFound('Service not found.');

    let body: unknown;
    try {
      body = await readJsonBody(request);
    } catch (error) {
      if (error instanceof JsonBodyTooLarge) throw error;
      throw new InvalidOperationError('Invalid JSON body.');
    }
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw new InvalidOperationError('Provide a JSON object body.');
    }
    const fields = body as Record<string, unknown>;
    const service = await getOperationsService(actor);

    if (fields.action === 'cancel_pending_operation') {
      if (Object.keys(fields).some(key => !['action', 'operationId'].includes(key))) {
        throw new InvalidOperationError('Request body contains an unknown field.');
      }
      if (typeof fields.operationId !== 'string' || !isUuid(fields.operationId)) {
        throw new InvalidOperationError('Provide a valid operationId.');
      }
      const operation = await service.cancelPendingTrafficOperation(origin, id, fields.operationId);
      return jsonNoStore({ operation }, { status: 200 });
    }

    if (fields.action === 'set_external_writes') {
      if (Object.keys(fields).some(key => key !== 'action' && key !== 'enabled')) {
        throw new InvalidOperationError('Request body contains an unknown field.');
      }
      if (origin !== 'external') {
        throw new InvalidOperationError('This choice applies only to services Soldeck did not create.');
      }
      if (typeof fields.enabled !== 'boolean') {
        throw new InvalidOperationError('Provide enabled as a boolean.');
      }
      const control = await service.setExternalServiceWritesEnabled(id, fields.enabled);
      return jsonNoStore({ control }, { status: 200 });
    }

    if (fields.action === 'resume_auto_promotion') {
      if (Object.keys(fields).some(key => key !== 'action')) {
        throw new InvalidOperationError('Request body contains an unknown field.');
      }
      const control = await service.resumeServiceAutoPromotion(origin, id);
      return jsonNoStore({ control }, { status: 200 });
    }

    if (fields.action === 'resolve_unknown_operation') {
      if (Object.keys(fields).some(key => !['action', 'operationId', 'mode', 'confirmationText'].includes(key))) {
        throw new InvalidOperationError('Request body contains an unknown field.');
      }
      if (typeof fields.operationId !== 'string' || !isUuid(fields.operationId)) {
        throw new InvalidOperationError('Provide a valid operationId.');
      }
      if (fields.mode !== 'recheck' && fields.mode !== 'mark_failed' && fields.mode !== 'release_missing_handle') {
        throw new InvalidOperationError('Provide a valid traffic recovery mode.');
      }
      if (fields.confirmationText !== undefined && typeof fields.confirmationText !== 'string') {
        throw new InvalidOperationError('Confirmation must be text.');
      }
      const operation = await service.resolveUnknownTrafficOperation(fields.operationId, {
        mode: fields.mode,
        confirmationText: fields.confirmationText,
        ownership: origin,
        resourceId: id,
      });
      return jsonNoStore({ operation }, { status: 200 });
    }

    throw new InvalidOperationError('Unsupported traffic control action.');
  } catch (error) {
    return handleError(error);
  }
}
