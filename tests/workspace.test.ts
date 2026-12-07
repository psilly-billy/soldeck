import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExternalResource, ManagedResource, OperationRecord, StructuralChange } from '../packages/core/src/index';
import { isLiveActive, liveItemFromChange, liveItemFromOperation, unifyResources } from '../apps/web/src/components/workspace/model';
import { fetchJson, sendJson } from '../apps/web/src/lib/api';
import { parseTimestamp, formatStable } from '../apps/web/src/lib/time';

const managed: ManagedResource = {
  id: 'managed', organizationId: 'org', environmentId: 'env', resourceType: 'service', name: 'web',
  computeDriver: 'cloud_run', spec: {}, status: 'healthy', consoleUrl: null,
  createdAt: '2026-11-26T10:00:00Z', updatedAt: '2026-11-26T10:00:00Z',
};
function external(region: string, resourceType: ExternalResource['resourceType'] = 'service'): ExternalResource {
  return {
    id: region, organizationId: 'org', cloudTargetId: 'target', projectId: 'project',
    cloudTargetDisplayName: 'Project', ownership: 'external', resourceType, nativeName: 'web',
    region, status: 'healthy', metadata: {}, consoleUrl: 'https://console.cloud.google.com/', lastSyncedAt: managed.updatedAt,
  };
}

afterEach(() => vi.unstubAllGlobals());

describe('database operation confirmations in workspace activity', () => {
  const operation: OperationRecord = {
    id: 'op', organizationId: 'org', operationType: 'db_clone', ownership: 'managed', resourceId: 'db',
    resourceName: 'orders', cloudTargetId: 'target', applicationId: 'app', environmentId: 'staging',
    targetEnvironmentName: 'staging', status: 'awaiting_confirmation', previewSummary: 'Source may restart.',
    parameters: { confirmationEnvironmentName: 'production' }, logs: [], exitCode: null, result: null,
    errorMessage: null, confirmedAt: null, createdAt: '2026-11-26T10:00:00Z', completedAt: null,
  };
  it('requests the protected source name for a clone to a standard destination', () => {
    const item = liveItemFromOperation(operation, 'staging');
    expect(item.confirmation?.phrase).toBe('production');
    expect(item.phase).toBe('needs_confirmation');
    expect(item.detail).toBe('Source may restart.');
  });
  it('marks imports destructive and removes confirmation after they finish', () => {
    const pending = { ...operation, operationType: 'db_import' as const, parameters: {} };
    expect(liveItemFromOperation(pending, 'fallback').confirmation).toMatchObject({ phrase: 'staging', destructive: true });
    expect(liveItemFromOperation({ ...pending, status: 'succeeded' }, 'fallback').confirmation).toBeNull();
  });
});

describe('workspace resource inventory', () => {
  it('deduplicates the managed region without hiding identically named services elsewhere', () => {
    const rows = unifyResources([managed], [external('europe-west1'), external('us-central1')], [], 'europe-west1');
    expect(rows.map(row => row.key)).toEqual(['external:us-central1', 'managed:managed']);
  });
  it('deduplicates globally named secrets regardless of discovery location', () => {
    expect(unifyResources([{ ...managed, resourceType: 'secret' }], [external('global', 'secret')], [], 'europe-west1')).toHaveLength(1);
  });
});

describe('workspace API errors', () => {
  it('reports malformed successful responses instead of returning null', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(new Response('<html>gateway</html>')));
    await expect(fetchJson('/api/example')).rejects.toThrow('invalid JSON response');
  });
  it('preserves the server error message', async () => {
    vi.stubGlobal('fetch', vi.fn().mockResolvedValue(Response.json({ error: 'Environment locked' }, { status: 409 })));
    await expect(fetchJson('/api/example')).rejects.toThrow('Environment locked');
  });
  it('sends JSON with caller-provided Headers and the requested method', async () => {
    const fetch = vi.fn().mockResolvedValue(Response.json({ ok: true }));
    vi.stubGlobal('fetch', fetch);
    await sendJson('/api/example', { protectionTier: 'protected' }, { method: 'PATCH', headers: new Headers({ 'X-Test': 'yes' }) });
    const init = fetch.mock.calls[0][1] as RequestInit;
    expect(init.method).toBe('PATCH');
    expect(new Headers(init.headers).get('X-Test')).toBe('yes');
    expect(new Headers(init.headers).get('Content-Type')).toBe('application/json');
    expect(JSON.parse(init.body as string)).toEqual({ protectionTier: 'protected' });
  });
});

it('normalizes database timestamps and rejects invalid timestamps', () => {
  expect(parseTimestamp('2026-11-26 13:33:19.430484+00')?.toISOString()).toBe('2026-11-26T13:33:19.430Z');
  expect(parseTimestamp('2026-11-26 15:33:19+0200')?.toISOString()).toBe('2026-11-26T13:33:19.000Z');
  expect(parseTimestamp('invalid')).toBeNull();
  expect(formatStable('2026-11-26T13:33:19Z')).toBe('2026-11-26 13:33 UTC');
});

describe('structural change activity model for recovery_required and held database cutovers', () => {
  const baseChange: StructuralChange = {
    id: 'chg-1',
    organizationId: 'org',
    environmentId: 'env',
    resourceId: 'managed',
    action: 'plan_apply',
    status: 'awaiting_confirmation',
    diffSummary: { toAdd: 0, toChange: 1, toDestroy: 0 },
    planOutput: '~ Secret db-password',
    confirmedAt: null,
    errorMessage: null,
    createdAt: '2026-11-27T10:00:00Z',
    completedAt: null,
  };
  const lookup = () => ({ name: 'db-password', kind: 'secret' as const });

  it('gives recovery_required a non-confirmation recovery phase with no generic confirmation prompt', () => {
    const item = liveItemFromChange(
      { ...baseChange, status: 'recovery_required', recoveryReason: 'apply_outcome_unknown' },
      lookup,
      { name: 'prod', protectionTier: 'protected' },
    );
    expect(item.phase).toBe('recovery_required');
    expect(isLiveActive(item)).toBe(true);
    expect(item.confirmation).toBeNull();
    expect(item.errorMessage).toMatch(/Soldeck could not tell whether the last change finished. Choose what to do below./);
  });

  it('omits generic Apply confirmation for held database cutover changes and directs approval to Database Manage', () => {
    const item = liveItemFromChange(
      { ...baseChange, status: 'awaiting_confirmation', heldForDatabaseCutover: true },
      lookup,
      { name: 'prod', protectionTier: 'protected' },
    );
    expect(item.phase).toBe('active');
    expect(item.statusLabel).toBe('Waiting for switch-over approval');
    expect(item.confirmation).toBeNull();
    expect(item.detailLabel).toMatch(/database page/i);
  });
});
