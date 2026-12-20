// @vitest-environment jsdom
/**
 * What one open workspace page asks the server, and how often (WorkspaceProvider):
 * one request per poll (`/api/environments/{id}/workspace`) instead of ten, `If-None-Match` and the
 * known section digests on every later poll, a `304` keeping what is on screen, the polling rhythm
 * (2 s while work runs, 12 s idle, 30 s for a hidden tab), and the architecture map loaded only for
 * the map diagram.
 */
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { WorkspaceProvider, useWorkspace } from '../apps/web/src/components/workspace/workspace-context';
import { workspaceWire } from './workspace-snapshot-fixture';
import { RecordsCopyLineView } from '../apps/web/src/components/records-copy/records-copy-line';

const target = {
  id: '99999999-9999-4999-8999-999999999999', organizationId: 'org-1', projectId: 'example-project',
  displayName: 'Sandbox', defaultRegion: 'us-central1', status: 'healthy' as const, diagnostics: [],
};
const environment = {
  id: '88888888-8888-4888-8888-888888888888', organizationId: 'org-1', applicationId: 'app-1', name: 'default',
  cloudTargetId: target.id, protectionTier: 'standard' as const,
};
const SNAPSHOT_URL = `/api/environments/${environment.id}/workspace`;
const ARCHITECTURE_URL = `/api/cloud-targets/${target.id}/architecture`;

function managed(name: string) {
  return {
    id: `id-${name}`, organizationId: 'org-1', environmentId: environment.id, resourceType: 'service', name,
    computeDriver: 'cloud_run', spec: {}, status: 'healthy', consoleUrl: null, createdAt: '2026-12-01T00:00:00Z', updatedAt: '2026-12-01T00:00:00Z',
  };
}

interface Server {
  changeStatus: string;
  recordsCopy?: unknown;
  managedNames: string[];
  requests: { url: string; headers: Headers }[];
}

let server: Server;

/** A small stable hash for the fake server's digests. */
function hash(text: string): string {
  let value = 5381;
  for (let index = 0; index < text.length; index++) value = ((value * 33) ^ text.charCodeAt(index)) >>> 0;
  return value.toString(36).padStart(8, '0');
}

function serve(url: string, headers: Headers): Response {
  if (url === SNAPSHOT_URL) {
    const sections = workspaceWire({
      managed: server.managedNames.map(managed),
      changes: [{ id: 'change-1', environmentId: environment.id, resourceId: 'id-web', action: 'plan_apply', status: server.changeStatus,
        createdAt: '2026-12-01T00:00:00Z', completedAt: null, errorMessage: null, confirmedAt: null }],
      recordsCopy: server.recordsCopy,
    });
    const { digests: _none, ...wire } = sections;
    const digests = Object.fromEntries(Object.entries(wire).map(([key, value]) => [key, `d${hash(JSON.stringify(value))}`]));
    const etag = `W/"${hash(Object.values(digests).join(','))}"`;
    if (headers.get('If-None-Match') === etag) return new Response(null, { status: 304, headers: { ETag: etag } });
    const known = new Map((headers.get('X-Soldeck-Known') ?? '').split(',').map(part => part.split('=') as [string, string]));
    const body: Record<string, unknown> = { digests };
    for (const [key, value] of Object.entries(wire)) if (known.get(key) !== digests[key]) body[key] = value;
    return Response.json(body, { headers: { ETag: etag } });
  }
  if (url.startsWith('/api/external-resources?')) {
    if (headers.get('If-None-Match') === 'W/"inventory"') return new Response(null, { status: 304, headers: { ETag: 'W/"inventory"' } });
    return Response.json({
      resources: [], cloudTargets: [{ id: target.id, lastDiscoveredAt: '2026-12-01T09:00:00.000Z' }],
      architectureSummary: { projectId: target.projectId, discoveredAt: '2026-12-01T09:00:00.000Z', nodeCount: 1, coverageGaps: [] },
    }, { headers: { ETag: 'W/"inventory"' } });
  }
  if (url === ARCHITECTURE_URL) {
    if (headers.get('If-None-Match') === 'W/"map"') return new Response(null, { status: 304, headers: { ETag: 'W/"map"' } });
    return Response.json({ architecture: {
      projectId: target.projectId, discoveredAt: '2026-12-01T09:00:00.000Z',
      nodes: [{ id: 'n1', kind: 'cloud-run', name: 'web', region: 'us-central1' }], edges: [], coverage: [],
    } }, { headers: { ETag: 'W/"map"' } });
  }
  if (url.endsWith('/audit')) return Response.json([]);
  if (url.startsWith('/api/audit-log')) return Response.json({ entries: [] });
  return Response.json({});
}

function Probe() {
  const { managed: rows, architecture, ready, loadError, setMapView, recordsCopy } = useWorkspace();
  return (
    <div>
      {recordsCopy && <RecordsCopyLineView status={recordsCopy} />}
      <p data-testid="managed">{ready ? rows.map(row => row.name).join(',') : 'loading'}</p>
      <p data-testid="error">{loadError}</p>
      <p data-testid="architecture">{architecture ? `${architecture.nodes.length} nodes` : 'no map'}</p>
      <button type="button" onClick={() => setMapView('diagram')}>Open diagram</button>
    </div>
  );
}

function mount() {
  return render(
    <WorkspaceProvider target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} standalone>
      <Probe />
    </WorkspaceProvider>,
  );
}

async function advance(ms: number) {
  await act(async () => { await vi.advanceTimersByTimeAsync(ms); });
}

const polls = () => server.requests.filter(request => request.url === SNAPSHOT_URL);
const OLD_LISTS = /\/(services|jobs|databases|secrets|buckets|changes|ownership-changes|deployments|teardown)$|\/api\/operations\?/;

beforeEach(() => {
  vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'setInterval', 'clearInterval', 'Date'] });
  server = { changeStatus: 'succeeded', managedNames: ['web', 'api'], requests: [] };
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const headers = new Headers(init?.headers);
    server.requests.push({ url, headers });
    return serve(url, headers);
  }));
});

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
  Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' });
});

describe('the workspace poll', () => {
  it('asks one address per poll, and never the ten lists', async () => {
    mount();
    await advance(0);
    expect(screen.getByTestId('managed').textContent).toBe('web,api');
    expect(polls()).toHaveLength(1);
    expect(server.requests.some(request => OLD_LISTS.test(request.url))).toBe(false);
  });

  it('sends the ETag and the known digests again, and keeps its data on 304', async () => {
    mount();
    await advance(0);
    await advance(12_000);
    const [first, second] = polls();
    expect(first!.headers.get('If-None-Match')).toBeNull();
    expect(second!.headers.get('If-None-Match')).toMatch(/^W\//);
    expect(second!.headers.get('X-Soldeck-Known')).toMatch(/^managed=d.+,changes=d.+,changesInFlight=d.+,ownershipChanges=.+,operationsInFlight=d.+$/);
    expect(screen.getByTestId('managed').textContent).toBe('web,api');
    expect(screen.getByTestId('error').textContent).toBe('');

    // A changed section arrives alone; the others are kept.
    server.managedNames = ['web', 'api', 'worker'];
    await advance(12_000);
    expect(screen.getByTestId('managed').textContent).toBe('web,api,worker');
  });

  it('polls every 12 s when idle, every 2 s while work runs, every 30 s in a hidden tab', async () => {
    mount();
    await advance(0);
    await advance(60_000);
    // The first poll and one every 12 s: 6 in the first minute.
    expect(polls()).toHaveLength(6);

    server.changeStatus = 'applying';
    await advance(12_000);
    const before = polls().length;
    await advance(60_000);
    expect(polls().length - before).toBe(30);

    server.changeStatus = 'succeeded';
    await advance(2_000);
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'hidden' });
    await advance(12_000);
    const hiddenStart = polls().length;
    await advance(60_000);
    expect(polls().length - hiddenStart).toBe(2);
  });

  it('loads the architecture map only for the map diagram', async () => {
    mount();
    await advance(0);
    await advance(60_000);
    expect(server.requests.some(request => request.url === ARCHITECTURE_URL)).toBe(false);
    expect(screen.getByTestId('architecture').textContent).toBe('no map');

    fireEvent.click(screen.getByRole('button', { name: 'Open diagram' }));
    await advance(0);
    expect(server.requests.filter(request => request.url === ARCHITECTURE_URL)).toHaveLength(1);
    expect(screen.getByTestId('architecture').textContent).toBe('1 nodes');

    // While it stays open the map is asked again every 12 s, with If-None-Match.
    await advance(24_000);
    const mapRequests = server.requests.filter(request => request.url === ARCHITECTURE_URL);
    expect(mapRequests).toHaveLength(3);
    expect(mapRequests.at(-1)!.headers.get('If-None-Match')).toBe('W/"map"');
    expect(screen.getByTestId('architecture').textContent).toBe('1 nodes');
  });

  it('keeps the "Records copy" line current while the page stays open', async () => {
    server.recordsCopy = {
      state: 'problem', location: null, writtenAt: null, failures: 0,
      problem: { code: 'no_bucket', message: 'Soldeck has not used a records bucket in this project yet.', at: '2026-12-01T09:00:00.000Z' },
    };
    mount();
    await advance(0);
    const line = () => screen.getByRole('region', { name: 'Records copy' });
    expect(line().getAttribute('data-records-copy-state')).toBe('problem');
    expect(line().textContent).toContain('Not yet');

    // The worker saves the copy after an apply created the records bucket: the next idle poll shows it.
    server.recordsCopy = { state: 'saved', location: 'gs://example-records/soldeck/org/env/records.json', writtenAt: '2026-12-01T09:01:00.000Z', problem: null, failures: 0 };
    await advance(12_000);
    expect(line().getAttribute('data-records-copy-state')).toBe('saved');
    expect(line().querySelector('time')?.getAttribute('datetime')).toBe('2026-12-01T09:01:00.000Z');

    // A later save moves the time on.
    server.recordsCopy = { ...server.recordsCopy as object, writtenAt: '2026-12-01T09:40:00.000Z' };
    await advance(12_000);
    expect(line().querySelector('time')?.getAttribute('datetime')).toBe('2026-12-01T09:40:00.000Z');
  });

  it('refreshes the found resources with If-None-Match', async () => {
    mount();
    await advance(0);
    // The slow lists are refreshed on the first poll more than a minute after the last refresh (t = 72 s).
    await advance(72_000);
    const inventory = server.requests.filter(request => request.url.startsWith('/api/external-resources?'));
    expect(inventory.length).toBeGreaterThanOrEqual(2);
    expect(inventory[0]!.headers.get('If-None-Match')).toBeNull();
    expect(inventory.at(-1)!.headers.get('If-None-Match')).toBe('W/"inventory"');
  });
});
