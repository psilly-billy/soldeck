import { beforeEach, expect, test, vi } from 'vitest';
import { reconcileStructuralChange } from '../apps/web/src/managed-resources-api';
import {
  InvalidConfirmationError, InvalidManagedResource, ManagedResourceNotFound, StructuralRecoveryConflictError,
  type StructuralRecoveryAccepted,
} from '../packages/core/src/managed-resources';
import { DEFAULT_ORGANIZATION_ID } from '../packages/db/src';

const organizationId = DEFAULT_ORGANIZATION_ID;
const changeId = '22222222-2222-4222-8222-222222222222';
const body = '{"action":"reverify_and_resume"}';
const accepted: StructuralRecoveryAccepted = {
  recoveryAction: 'reverify_and_resume',
  change: {
    id: changeId, organizationId, environmentId: 'environment', resourceId: 'resource',
    action: 'plan_apply', status: 'recovery_required', diffSummary: null, planOutput: null,
    confirmedAt: null, errorMessage: 'Interrupted apply', createdAt: '2026-11-27', completedAt: null,
  },
};
const reconcileChange = vi.fn(async (_id: string, _input: unknown) => accepted);
const get = vi.fn(async (_actor: unknown) => ({ reconcileChange }));

function request(input = body, contentType = 'application/json') {
  return new Request('http://127.0.0.1:3000/api/changes/' + changeId + '/reconcile', {
    method: 'POST', body: input,
    headers: { 'Content-Type': contentType },
  });
}

beforeEach(() => { vi.clearAllMocks(); });

test('queues a recovery request and returns 202 with no-store', async () => {
  const response = await reconcileStructuralChange(changeId, request(), get);
  expect(response.status).toBe(202);
  expect(response.headers.get('Cache-Control')).toBe('no-store');
  expect(await response.json()).toEqual(accepted);
  expect(get).toHaveBeenCalledWith({ actor: 'you@example.com', googleEmail: 'you@example.com', organizationId });
  expect(reconcileChange).toHaveBeenCalledWith(changeId, { action: 'reverify_and_resume' });
});

test.each([
  [body, 'text/plain'], ['{', 'application/json'], ['null', 'application/json'],
  ['[]', 'application/json'], ['"resume"', 'application/json'],
])('rejects invalid JSON request %s with content type %s', async (input, contentType) => {
  const response = await reconcileStructuralChange(changeId, request(input, contentType), get);
  expect(response.status).toBe(400);
  expect(get).not.toHaveBeenCalled();
});

test.each([
  [new InvalidManagedResource('Unknown field.'), 400],
  [new InvalidConfirmationError('Wrong environment name.'), 400],
  [new ManagedResourceNotFound('Resource change not found.'), 404],
  [new StructuralRecoveryConflictError('Recovery is already queued.'), 409],
])('maps %s to HTTP %i', async (error, status) => {
  reconcileChange.mockRejectedValueOnce(error);
  const response = await reconcileStructuralChange(changeId, request(), get);
  expect(response.status).toBe(status);
  expect(await response.json()).toEqual({ error: error.message });
});
