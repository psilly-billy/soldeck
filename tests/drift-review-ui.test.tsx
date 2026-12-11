// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DriftReviewItem, ProjectArchitecture } from '../packages/core/src';
import { DriftReviewTab } from '../apps/web/src/components/workspace/drift-review-tab';

const mockNotify = vi.fn();
let mockArchitecture: ProjectArchitecture | null = null;

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => ({
    target: {
      id: '11111111-1111-4111-8111-111111111111',
      projectId: 'example-project',
      displayName: 'Sandbox',
      defaultRegion: 'us-central1',
    },
    lastSyncedAt: '2026-12-02T15:00:00.000Z',
    architecture: mockArchitecture,
    notify: mockNotify,
  }),
}));

let mockOpenDrift: unknown = null;
vi.mock('../apps/web/src/components/workspace/open-drift-context', async importOriginal => ({
  ...await importOriginal<typeof import('../apps/web/src/components/workspace/open-drift-context')>(),
  useOpenDrift: () => mockOpenDrift,
}));

function makeItem(overrides: Partial<DriftReviewItem> = {}): DriftReviewItem {
  return {
    id: '22222222-2222-4222-8222-222222222222',
    cloudTargetId: '11111111-1111-4111-8111-111111111111',
    discoveryId: '33333333-3333-4333-8333-333333333333',
    changeKey: 'service:us-central1:billing-api',
    identity: { projectId: 'example-project', resourceType: 'service', region: 'us-central1', nativeName: 'billing-api' },
    scope: '*',
    kind: 'changed',
    classification: 'out_of_band',
    before: {
      identity: { projectId: 'example-project', resourceType: 'service', region: 'us-central1', nativeName: 'billing-api' },
      configuration: { ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY', maxInstances: 2 },
      evidence: {},
    },
    after: {
      identity: { projectId: 'example-project', resourceType: 'service', region: 'us-central1', nativeName: 'billing-api' },
      configuration: { ingress: 'INGRESS_TRAFFIC_ALL', maxInstances: 5 },
      evidence: {},
    },
    correlations: [],
    observedAt: '2026-12-02T15:00:00.000Z',
    status: 'open',
    version: 1,
    updatedAt: '2026-12-02T15:00:00.000Z',
    updatedBy: 'discovery-worker',
    resolutionNote: null,
    links: {
      consoleUrl: 'https://console.cloud.google.com/run/detail/us-central1/billing-api?project=example-project',
      inspectHref: '/services/managed/44444444-4444-4444-8444-444444444444',
      remediationHref: '/projects/11111111-1111-4111-8111-111111111111/environments/55555555-5555-4555-8555-555555555555?tab=workloads',
    },
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  mockNotify.mockReset();
  mockArchitecture = null;
  mockOpenDrift = null;
  vi.unstubAllGlobals();
});

describe('DriftReviewTab', () => {
  it('renders drift items, before/after evidence, unknown coverage notice, and safe links', async () => {
    mockArchitecture = {
      projectId: 'example-project',
      discoveredAt: '2026-12-02T15:00:00.000Z',
      nodes: [],
      edges: [],
      coverage: [{ source: 'sql.instances', status: 'denied', count: 0, message: 'Denied' }],
    };
    const managedItem = makeItem();
    const externalItem = makeItem({
      id: '99999999-9999-4999-8999-999999999999',
      identity: { projectId: 'example-project', resourceType: 'bucket', region: 'us-central1', nativeName: 'raw-uploads' },
      classification: 'soldeck_change_possible',
      correlations: [{
        kind: 'structural',
        id: 'chg-1',
        resource: { projectId: 'example-project', resourceType: 'bucket', region: 'us-central1', nativeName: 'raw-uploads' },
        status: 'applying',
        startedAt: '2026-12-02T14:58:00.000Z',
        completedAt: null,
      }],
      links: {
        consoleUrl: 'https://console.cloud.google.com/storage/browser/raw-uploads',
        inspectHref: '/buckets/external/88888888-8888-4888-8888-888888888888',
        remediationHref: null,
      },
    });

    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      items: [managedItem, externalItem],
      nextCursor: null,
      latestComparison: {
        cloudTargetId: managedItem.cloudTargetId,
        discoveryId: managedItem.discoveryId,
        previousDiscoveryId: null,
        createdAt: '2026-12-02T15:00:00.000Z',
        scopeResults: [
          { resourceType: 'service', scope: '*', status: 'compared' },
          { resourceType: 'database', scope: '*', status: 'unknown' },
        ],
        changes: [],
      },
    })));

    render(<DriftReviewTab />);
    expect(await screen.findByText('billing-api')).toBeTruthy();
    expect(screen.getByText('Changes detected outside Soldeck')).toBeTruthy();
    expect(screen.getByText('Some resource types could not be read')).toBeTruthy();
    expect(screen.getByText(/couldn't read Databases in the latest sync/)).toBeTruthy();
    expect(screen.getByText('Changed outside Soldeck')).toBeTruthy();
    // No internal jargon in the copy.
    expect(document.body.textContent).not.toMatch(/\bscopes?\b|provider inventory|comparison coverage/i);
    // Plain field names and values, never raw keys or enum values.
    expect(screen.getAllByText('Who can reach it').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Internal traffic only').length).toBeGreaterThan(0);
    expect(screen.getAllByText('Anyone on the internet').length).toBeGreaterThan(0);
    expect(screen.queryByText('INGRESS_TRAFFIC_INTERNAL_ONLY')).toBeNull();
    expect(screen.queryByText('ingress')).toBeNull();
    expect(screen.getByText('Possibly done by Soldeck')).toBeTruthy();
    expect(screen.getByText(/Resource change \(in progress\)/)).toBeTruthy();
    expect(screen.getAllByRole('link', { name: /Fix in Soldeck/ })).toHaveLength(1);
  });

  it('resets pagination loadingMore when filter changes mid-pagination', async () => {
    let resolvePage2!: (res: Response) => void;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes('cursor=page-2')) {
        return new Promise<Response>(resolve => { resolvePage2 = resolve; });
      }
      return Response.json({
        items: [makeItem()],
        nextCursor: 'page-2',
        latestComparison: null,
      });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<DriftReviewTab />);
    await screen.findByText('billing-api');

    fireEvent.click(screen.getByRole('button', { name: 'Load more' }));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Load more' }).disabled).toBe(true);

    // Switching filter starts a new generation and must immediately clear loadingMore.
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Open' }));
    });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Load more' }).disabled).toBe(false);

    // Late resolution of the superseded pagination request must be ignored.
    await act(async () => {
      resolvePage2(Response.json({ items: [makeItem({ id: 'late-item' })], nextCursor: null, latestComparison: null }));
    });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Load more' }).disabled).toBe(false);
  });

  it('requires a nonblank resolution note and refreshes on 409 stale-version conflict', async () => {
    let calls = 0;
    const item = makeItem();
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
      const url = String(input);
      if (url.endsWith('/resolve')) {
        return Response.json({ error: 'Drift item version conflict.' }, { status: 409 });
      }
      calls++;
      return Response.json({ items: [calls === 1 ? item : { ...item, version: 2, status: 'acknowledged' }], nextCursor: null });
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<DriftReviewTab />);
    await screen.findByText('billing-api');

    fireEvent.click(screen.getByRole('button', { name: 'Resolve…' }));
    const confirmBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm resolve' });
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Resolution note for billing-api'), { target: { value: 'Reviewed with team' } });
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(confirmBtn);
    });
    expect(await screen.findByText('Drift item version conflict.')).toBeTruthy();
    expect((await screen.findAllByText('Acknowledged')).length).toBeGreaterThanOrEqual(2);
  });

  it('keeps review actions available (Soldeck records only) and blocks them only for a disconnected target', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [makeItem()], nextCursor: null })));

    const { rerender } = render(<DriftReviewTab />);
    expect(await screen.findByText('billing-api')).toBeTruthy();
    const ack = screen.getByRole('button', { name: 'Acknowledge' });
    expect(ack.getAttribute('aria-disabled')).not.toBe('true');
    expect(ack.closest('[data-gated]')).toBeNull();

    rerender(<DriftReviewTab disconnected />);
    expect(screen.getByText('Project disconnected')).toBeTruthy();
    const disconnectedAck = screen.getByRole('button', { name: 'Acknowledge' });
    expect(disconnectedAck.getAttribute('aria-disabled')).toBe('true');
    expect(disconnectedAck.closest('[data-gated]')?.getAttribute('title')).toMatch(/Reconnect/);
  });

  it('shows a change Soldeck made itself as resolved automatically, with nothing left to review', async () => {
    const correlation = {
      kind: 'deployment' as const, id: 'dep-1', status: 'succeeded', startedAt: '2026-12-02T14:58:00.000Z',
      completedAt: '2026-12-02T14:59:00.000Z',
      resource: { projectId: 'example-project', resourceType: 'service' as const, region: 'us-central1', nativeName: 'billing-api' },
    };
    const autoResolved = makeItem({
      classification: 'soldeck_change_possible', correlations: [correlation], doneBySoldeck: true,
      status: 'resolved', version: 1, updatedBy: 'discovery worker', resolutionNote: 'Done by Soldeck: a deployment finished.',
      links: { consoleUrl: 'https://console.cloud.google.com/run', inspectHref: '/services/managed/44444444-4444-4444-8444-444444444444', remediationHref: null },
    });
    // Stored before the sync closed such items itself: still open until the next sync.
    const legacy = makeItem({
      id: '77777777-7777-4777-8777-777777777777', classification: 'soldeck_change_possible', correlations: [correlation],
      doneBySoldeck: true, identity: { ...autoResolved.identity, nativeName: 'orders-api' },
      links: { consoleUrl: 'https://console.cloud.google.com/run', inspectHref: null, remediationHref: null },
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [autoResolved, legacy], nextCursor: null, latestComparison: null })));
    render(<DriftReviewTab />);
    expect(await screen.findByText('billing-api')).toBeTruthy();
    expect(screen.getAllByText('Done by Soldeck')).toHaveLength(2);
    expect(screen.getByText(/Resolved automatically\./)).toBeTruthy();
    expect(screen.getByText(/Updated by Soldeck \(automatic sync\)/)).toBeTruthy();
    expect(screen.getByText(/Done by Soldeck: a deployment finished\./)).toBeTruthy();
    expect(screen.getAllByText(/Deployment \(finished\)/)).toHaveLength(2);
    expect(screen.getByText(/The next sync closes it automatically\./)).toBeTruthy();
    // Nothing asks a person to review or resolve either item.
    for (const name of ['Acknowledge', 'Investigate', 'Resolve…']) expect(screen.queryByRole('button', { name })).toBeNull();
  });

  it('shows a removed resource as one plain line and the same open count as the Map badge', async () => {
    const removed = makeItem({
      kind: 'removed', after: null,
      identity: { projectId: 'example-project', resourceType: 'secret', region: 'global', nativeName: 'testsecret' },
      before: {
        identity: { projectId: 'example-project', resourceType: 'secret', region: 'global', nativeName: 'testsecret' },
        configuration: { replication: 'automatic', replicaLocations: [] }, evidence: {},
      },
      updatedBy: 'system',
    });
    const resolved = makeItem({ id: '88888888-8888-4888-8888-888888888888', status: 'resolved', version: 2, updatedBy: 'ada@example.com' });
    mockOpenDrift = { status: 'complete', items: [removed] };
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [removed, resolved], nextCursor: null, latestComparison: null })));
    render(<DriftReviewTab />);
    expect(await screen.findByText('testsecret')).toBeTruthy();
    expect(screen.getByText('Deleted in Google Cloud.')).toBeTruthy();
    expect(screen.queryByText('Not set')).toBeNull();
    expect(screen.queryByText('Replica locations')).toBeNull();
    // Two items listed (All), one open: the heading says "1 open", like the Map tab badge.
    expect(screen.getByRole('heading', { name: /Changes detected outside Soldeck/ }).textContent).toContain('1 open');
    // Nobody has touched the open item yet, so it does not claim "Updated by Soldeck".
    expect(screen.getAllByText(/Updated by/)).toHaveLength(1);
  });

  it('explains when changes appear in plain language when nothing is open', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ items: [], nextCursor: null, latestComparison: null })));
    render(<DriftReviewTab />);
    expect(await screen.findByText('No changes detected outside Soldeck')).toBeTruthy();
    expect(screen.getByText('Changes appear here when two full syncs in a row see a resource added, removed or changed in GCP.')).toBeTruthy();
  });
});
