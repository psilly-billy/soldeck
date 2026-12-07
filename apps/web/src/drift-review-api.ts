import { CloudTargetNotFound, isUuid } from '@soldeck/core';
import { DriftReviewConflict, DriftReviewItemNotFound, type driftReview, type DriftReviewListOptions } from '@soldeck/db';
import type { ActorContext } from '../../../packages/core/src/actor';
import type {
  DriftReviewStatus, DriftReviewTransitionRequest, UpdateDiscoveryScheduleRequest,
} from '../../../packages/core/src/drift-review';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { getDriftReviewRuntime } from './runtime';

export type DriftReviewService = ReturnType<typeof driftReview>;
export type GetDriftReview = (actor: ActorContext) => Promise<DriftReviewService>;
export const getDriftReviewService: GetDriftReview = getDriftReviewRuntime;

class InvalidDriftReviewRequest extends Error {}

async function respond(request: Request, id: string,
  run: (actor: ActorContext) => Promise<unknown>,
) {
  try {
    const actor = await authorizeRequest(request);
    if (!isUuid(id)) return jsonNoStore({ error: 'Resource not found.' }, { status: 404 });
    return jsonNoStore(await run(actor));
  } catch (error) {
    const auth = authErrorResponse(error);
    if (auth) return auth;
    if (error instanceof CloudTargetNotFound || error instanceof DriftReviewItemNotFound) {
      return jsonNoStore({ error: error.message }, { status: 404 });
    }
    if (error instanceof DriftReviewConflict) return jsonNoStore({ error: error.message }, { status: 409 });
    if (error instanceof InvalidDriftReviewRequest) return jsonNoStore({ error: error.message }, { status: 400 });
    return jsonNoStore({ error: 'Outside-change review request failed. Try again.' }, { status: 500 });
  }
}

async function objectBody(request: Request): Promise<Record<string, unknown>> {
  const value: unknown = await request.json().catch(() => null);
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new InvalidDriftReviewRequest('A JSON object is required.');
  }
  return value as Record<string, unknown>;
}

export function getDiscoverySchedule(id: string, request: Request, get: GetDriftReview) {
  return respond(request, id, async actor => (await get(actor)).readSchedule(id));
}

export function updateDiscoverySchedule(id: string, request: Request, get: GetDriftReview) {
  return respond(request, id, async actor => {
    const body = await objectBody(request);
    const { enabled, intervalMinutes } = body;
    if (!Object.keys(body).length || Object.keys(body).some(key => key !== 'enabled' && key !== 'intervalMinutes')
      || (enabled !== undefined && typeof enabled !== 'boolean')
      || (intervalMinutes !== undefined && (typeof intervalMinutes !== 'number'
        || !Number.isInteger(intervalMinutes) || intervalMinutes < 15 || intervalMinutes > 10080))) {
      throw new InvalidDriftReviewRequest('Specify enabled as a boolean or intervalMinutes as an integer between 15 and 10080.');
    }
    const input: UpdateDiscoveryScheduleRequest = { enabled, intervalMinutes };
    return (await get(actor)).updateSchedule(id, input);
  });
}

function parseCursor(cursor: string): NonNullable<DriftReviewListOptions['cursor']> {
  try {
    if (!/^[\w-]{1,200}$/.test(cursor)) throw new Error();
    const parts: unknown = JSON.parse(Buffer.from(cursor, 'base64url').toString('utf8'));
    if (!Array.isArray(parts) || parts.length !== 2) throw new Error();
    const [observedAt, id] = parts;
    if (typeof observedAt !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{6}Z$/.test(observedAt)
      || !Number.isFinite(Date.parse(observedAt)) || !isUuid(id)
      || new Date(observedAt).toISOString().slice(0, 23) !== observedAt.slice(0, 23)) throw new Error();
    return { observedAt, id };
  } catch {
    throw new InvalidDriftReviewRequest('Invalid outside-change review cursor.');
  }
}

export function listDriftReviewItems(id: string, request: Request, get: GetDriftReview) {
  return respond(request, id, async actor => {
    const query = new URL(request.url).searchParams;
    const status = query.get('status');
    if (status !== null && status !== 'open' && status !== 'acknowledged' && status !== 'investigating' && status !== 'resolved') {
      throw new InvalidDriftReviewRequest('Invalid outside-change review status.');
    }
    const requestedLimit = query.get('limit') ?? '50';
    const limit = Number(requestedLimit);
    if (!/^\d+$/.test(requestedLimit) || limit < 1 || limit > 100) {
      throw new InvalidDriftReviewRequest('Limit must be an integer between 1 and 100.');
    }
    const cursor = query.get('cursor');
    return (await get(actor)).listItems(id, { status: status ?? undefined, limit,
      cursor: cursor === null ? undefined : parseCursor(cursor) });
  });
}

export function transitionDriftReviewItem(id: string, request: Request, get: GetDriftReview,
  status: Exclude<DriftReviewStatus, 'open'>,
) {
  return respond(request, id, async actor => {
    const { expectedVersion, note } = await objectBody(request);
    if (typeof expectedVersion !== 'number' || !Number.isSafeInteger(expectedVersion) || expectedVersion < 1) {
      throw new InvalidDriftReviewRequest('expectedVersion must be a positive integer.');
    }
    if ((note !== undefined && (typeof note !== 'string' || note.includes('\0')))
      || (status === 'resolved' && !note?.trim())) {
      throw new InvalidDriftReviewRequest('Enter a note explaining how you reviewed this change.');
    }
    const input: DriftReviewTransitionRequest = { expectedVersion, note };
    return (await get(actor)).transitionItem(id, status, input);
  });
}
