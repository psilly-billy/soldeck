/**
 * Round 17: a Google refusal reaches the client as `403 { error, code: 'gcp_permission_denied' }`
 * with Google's own reason, and an expired Google sign-in as `401 sign_in_required`.
 */
import { describe, expect, it } from 'vitest';
import { gcpRefusalResponse } from '../apps/web/src/gcp-refusal-response';
import { GcpApiError } from '../apps/worker/src/gcp-ops-adapter';
import { SignInRequiredError } from '../apps/worker/src/gcp-user-credentials';

describe('gcpRefusalResponse', () => {
  it('answers a Google 403 with its reason, the permission it names, and the project', async () => {
    const reason = "Google Cloud refused: you@example.com doesn't have run.services.update in project demo.";
    const response = gcpRefusalResponse(new GcpApiError(reason, 403, 'https://run.googleapis.com/v2/x'), 'demo');
    expect(response?.status).toBe(403);
    expect(response?.headers.get('cache-control')).toBe('no-store');
    expect(await response?.json()).toEqual({
      error: reason, code: 'gcp_permission_denied', permission: 'run.services.update', project: 'demo',
    });
  });

  it('leaves out the permission when Google names none', async () => {
    const response = gcpRefusalResponse(new GcpApiError('The caller does not have permission.', 403, 'https://x'));
    expect(await response?.json()).toEqual({ error: 'The caller does not have permission.', code: 'gcp_permission_denied' });
  });

  it('answers a missing or expired Google sign-in with 401 sign_in_required', async () => {
    const response = gcpRefusalResponse(new SignInRequiredError());
    expect(response?.status).toBe(401);
    expect(await response?.json()).toMatchObject({ code: 'sign_in_required' });
  });

  it('leaves every other error to the caller', () => {
    expect(gcpRefusalResponse(new GcpApiError('Not found.', 404, 'https://x'))).toBeNull();
    expect(gcpRefusalResponse(new GcpApiError('Backend error.', 500, 'https://x'))).toBeNull();
    expect(gcpRefusalResponse(new Error('Something else.'))).toBeNull();
    expect(gcpRefusalResponse('not an error')).toBeNull();
  });
});
