// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { bucketConsoleUrls, type BucketDetail, type BucketObservation } from '../packages/core/src/buckets';
import { BucketDetailView } from '../apps/web/src/components/buckets/bucket-detail';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  window.history.replaceState(null, '', '/');
});

const baseDetail: BucketDetail = {
  origin: 'external',
  resourceId: '11111111-1111-4111-8111-111111111111',
  bucketName: 'prod-media-bucket',
  lastKnownStatus: 'active',
  provisioned: true,
  disconnected: false,
  target: { id: '22222222-2222-4222-8222-222222222222', projectId: 'example-project', displayName: 'Sandbox' },
  environment: null,
  protectedEnvironments: [],
  capability: { canDelete: true, reason: null, code: null, mode: 'external_operation', requiresExternalWriteConfirmation: true, warnings: [] },
  consoleUrls: bucketConsoleUrls('example-project', 'prod-media-bucket'),
};

const truncatedObservation: BucketObservation = {
  identity: {
    projectId: 'example-project',
    projectNumber: '123456789',
    bucketName: 'prod-media-bucket',
    timeCreated: '2026-01-01T00:00:00.000Z',
  },
  observedAt: '2026-12-02T12:00:00.000Z',
  metageneration: '4',
  location: 'US-CENTRAL1',
  locationType: 'region',
  storageClass: 'STANDARD',
  uniformBucketLevelAccess: { enabled: true, lockedTime: null },
  publicAccessPrevention: 'enforced',
  versioning: { enabled: true },
  softDeletePolicy: { retentionDurationSeconds: '604800', effectiveTime: '2026-01-01T00:00:00.000Z' },
  retentionPolicy: { retentionPeriod: '86400', effectiveTime: '2026-01-01T00:00:00.000Z', isLocked: true },
  autoclass: { enabled: false, toggleTime: null, terminalStorageClass: null, terminalStorageClassUpdateTime: null },
  lifecycle: { ruleCount: 1, rules: [{ action: { type: 'Delete' }, condition: { age: 30 }, summary: 'Delete after 30d' }] },
  labels: { env: 'prod' },
  timeCreated: '2026-01-01T00:00:00.000Z',
  updated: '2026-12-01T00:00:00.000Z',
  objects: {
    hasObjects: true,
    hasNoncurrentVersions: null,
    sampledObjectCount: 100,
    sampledBytes: '2048',
    truncated: true,
    status: 'sampled',
    errorCode: null,
  },
};

describe('BucketDetailView observation & resilience', () => {
  it('labels truncated samples accurately without presenting them as totals', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(truncatedObservation)));

    render(<BucketDetailView initialDetail={baseDetail} />);
    expect(await screen.findByText('Files counted (with older versions)')).toBeTruthy();
    expect(screen.getByText('100+')).toBeTruthy();
    expect(screen.getByText('Size of counted files')).toBeTruthy();
    expect(screen.getByText('2.0 KiB')).toBeTruthy();
    expect(screen.getByText('First 100 only')).toBeTruthy();
    expect(screen.getByText(/not the bucket total/i)).toBeTruthy();
    expect(screen.getByText('Locked')).toBeTruthy();
    // The retention period in plain units, like the soft-delete retention ("1 day", not "1d").
    expect(screen.getByText('1 day')).toBeTruthy();
    expect(screen.getByText('7 days')).toBeTruthy();
    // Plain words, not raw enums.
    expect(screen.getByText('Standard')).toBeTruthy();
    expect(screen.getByText('On: nothing in this bucket can be public')).toBeTruthy();
    expect(screen.queryByText('STANDARD')).toBeNull();
  });

  it('never renders unavailable object listing as empty while preserving metadata', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ...truncatedObservation,
      retentionPolicy: null,
      objects: {
        hasObjects: null,
        hasNoncurrentVersions: null,
        sampledObjectCount: 0,
        sampledBytes: '0',
        truncated: false,
        status: 'unavailable',
        errorCode: 'provider_permission_denied',
      },
    })));

    render(<BucketDetailView initialDetail={baseDetail} />);
    expect(await screen.findByText('Files could not be listed')).toBeTruthy();
    expect(screen.getByText(/Do not assume this bucket is empty/i)).toBeTruthy();
    expect(screen.queryByText(/Empty at observation/i)).toBeNull();
  });

  it('keeps Console links visible when bucket observation fails', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'GCS unavailable', code: 'provider_unavailable' }, { status: 503 })));

    render(<BucketDetailView initialDetail={baseDetail} />);
    expect(await screen.findByText('GCS unavailable')).toBeTruthy();
    // The primary action, "Browse objects", opens the Bucket Browser in GCP Console.
    expect(screen.getByRole('link', { name: /Browse objects/ }).getAttribute('href')).toContain('storage/browser/prod-media-bucket');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'More actions for prod-media-bucket' }));
    });
    const menu = await screen.findByRole('menu');
    expect(within(menu).getByRole('menuitem', { name: /^GCP Console/ }).getAttribute('href')).toContain('storage/browser/prod-media-bucket');
    expect(within(menu).getByRole('menuitem', { name: /Permissions/ }).getAttribute('href')).toContain('tab=permissions');
    expect(within(menu).getByRole('menuitem', { name: /Lifecycle/ }).getAttribute('href')).toContain('tab=lifecycle');
  });

  it('uses shared tab order (Overview · Settings), links breadcrumb to filtered resources, and shows Settings Edit + Danger zone', () => {
    vi.stubGlobal('fetch', vi.fn());
    render(
      <BucketDetailView
        initialDetail={{
          ...baseDetail,
          origin: 'managed',
          provisioned: false,
          environment: {
            id: '33333333-3333-4333-8333-333333333333',
            name: 'staging',
            protectionTier: 'standard',
            applicationName: 'example-project',
          },
        }}
      />,
    );
    const trail = screen.getByRole('navigation', { name: 'Breadcrumb' });
    expect(within(trail).getByRole('link', { name: 'staging' }).getAttribute('href'))
      .toBe('/projects/22222222-2222-4222-8222-222222222222/environments/33333333-3333-4333-8333-333333333333?tab=resources&kind=bucket');

    const tabs = within(screen.getByRole('tablist')).getAllByRole('tab').map(t => t.textContent);
    expect(tabs).toEqual(['Overview', 'Settings']);

    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.getByRole('link', { name: /Edit configuration/ }).getAttribute('href'))
      .toBe('/projects/22222222-2222-4222-8222-222222222222/environments/33333333-3333-4333-8333-333333333333?tab=resources&kind=bucket&resource=11111111-1111-4111-8111-111111111111&action=edit');
    expect(screen.getByRole('heading', { name: 'Danger zone' })).toBeTruthy();
  });

  it('says a bucket whose create failed was not created, not that it is still being made', () => {
    vi.stubGlobal('fetch', vi.fn());
    render(<BucketDetailView initialDetail={{ ...baseDetail, origin: 'managed', provisioned: false, lastKnownStatus: 'failed' }} />);
    expect(screen.getByText('Not created in Google Cloud')).toBeTruthy();
    expect(screen.queryByText('Not provisioned in GCP yet')).toBeNull();
  });

  it('uses contextEnvironmentId for external bucket breadcrumb and keeps a refused danger zone read-only', () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(truncatedObservation)));
    render(
      <BucketDetailView
        initialDetail={{
          ...baseDetail,
          capability: { canDelete: false, reason: 'This bucket has a locked retention policy, so it cannot be deleted yet.', code: 'retention_locked', mode: 'external_operation', requiresExternalWriteConfirmation: true, warnings: [] },
        }}
        initialTab="settings"
        contextEnvironmentId="33333333-3333-4333-8333-333333333333"
      />,
    );
    const trail = screen.getByRole('navigation', { name: 'Breadcrumb' });
    // An external bucket lives on the project Map's "Not in any environment" view, not on an environment's Resources tab.
    expect(within(trail).getByRole('link', { name: 'example-project' }).getAttribute('href'))
      .toBe('/projects/22222222-2222-4222-8222-222222222222?tab=map&view=unassigned&env=33333333-3333-4333-8333-333333333333');
    expect(screen.getAllByText('This bucket has a locked retention policy, so it cannot be deleted yet.').length).toBeGreaterThan(0);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: /Delete bucket…/ }).getAttribute('aria-disabled')).toBe('true');
    // An External bucket's configuration is read-only in Soldeck, and Settings says why.
    expect(screen.getByText(/This bucket is Existing in GCP: Soldeck did not create it, so its configuration is read-only here/)).toBeTruthy();
    expect(screen.queryByRole('link', { name: /^Edit/ })).toBeNull();
  });
});
