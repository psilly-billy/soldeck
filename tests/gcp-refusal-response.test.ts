/**
 * A Google refusal reaches the client as `403 { error, code: 'gcp_permission_denied' }`
 * with Google's own reason, and an expired Google sign-in as `401 sign_in_required`.
 */
import { describe, expect, it, vi } from 'vitest';
import { gcpRefusalResponse, googleErrorResponse } from '../apps/web/src/gcp-refusal-response';
import { isGoogleRefusal } from '../packages/core/src/gcp-permissions';
import { GcpApiError } from '../packages/gcp/src/gcp-api-error';
import { SignInRequiredError } from '../packages/gcp/src/gcp-user-credentials';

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

describe('googleErrorResponse and isGoogleRefusal', () => {
  it('answers every Google error with its reason, and a quota with the next step', async () => {
    const denied = googleErrorResponse(new GcpApiError("Permission 'cloudsql.backupRuns.list' denied on resource.", 403, 'https://x'));
    expect(denied?.status).toBe(403);
    expect(await denied?.json()).toMatchObject({ code: 'gcp_permission_denied', permission: 'cloudsql.backupRuns.list' });
    const quota = googleErrorResponse(new GcpApiError('Quota exceeded for quota metric Read requests.', 429, 'https://x'));
    expect(quota?.status).toBe(429);
    expect(await quota?.json()).toEqual({
      error: 'Quota exceeded for quota metric Read requests. Wait a minute, then try again.', code: 'gcp_rate_limited',
    });
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const other = googleErrorResponse(new GcpApiError('Backend error.', 500, 'https://x'));
      expect(other?.status).toBe(502);
      expect(await other?.json()).toEqual({ error: 'Backend error.', requestId: expect.any(String) });
      expect(googleErrorResponse(new Error('Something else.'))).toBeNull();
    } finally {
      logged.mockRestore();
    }
  });

  it('writes an unexpected Google error to the server console, with the request id and no query', async () => {
    const logged = vi.spyOn(console, 'error').mockImplementation(() => {});
    try {
      const answer = googleErrorResponse(new GcpApiError('Internal error encountered.', 500,
        'https://sqladmin.googleapis.com/v1/projects/demo/instances/orders-db/backupRuns?pageToken=secret-token'));
      const { requestId } = await answer!.json() as { requestId: string };
      expect(logged).toHaveBeenCalledTimes(1);
      const line = String(logged.mock.calls[0][0]);
      expect(line).toContain(`Request ${requestId}`);
      expect(line).toContain('Google answered 500 for https://sqladmin.googleapis.com/v1/projects/demo/instances/orders-db/backupRuns');
      expect(line).toContain('Internal error encountered.');
      expect(line).not.toContain('secret-token');
      // A refusal the user can act on is answered, not logged.
      logged.mockClear();
      googleErrorResponse(new GcpApiError('denied', 403, 'https://x'));
      googleErrorResponse(new GcpApiError('quota', 429, 'https://x'));
      expect(logged).not.toHaveBeenCalled();
    } finally {
      logged.mockRestore();
    }
  });

  it('counts a permission, an API that is off, a quota and the sign-in as refusals, not a missing resource', () => {
    expect(isGoogleRefusal(new GcpApiError('denied', 403, 'https://x'))).toBe(true);
    expect(isGoogleRefusal(new GcpApiError('quota', 429, 'https://x'))).toBe(true);
    expect(isGoogleRefusal(new SignInRequiredError())).toBe(true);
    expect(isGoogleRefusal(new GcpApiError('Not found.', 404, 'https://x'))).toBe(false);
    expect(isGoogleRefusal(new GcpApiError('Backend error.', 500, 'https://x'))).toBe(false);
    expect(isGoogleRefusal(new Error('HTTP 403'))).toBe(false);
  });
});
