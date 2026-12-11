// @vitest-environment jsdom
/**
 * The resource lists say, per resource kind the last sync could not fully read, why: an API that
 * is turned off (with how to turn it on), a refusal, a region closed by a location policy.
 * Real WorkspaceProvider, only `fetch` stubbed.
 */
import { cleanup, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloudTarget, Environment } from '../packages/core/src';
import { MapTab } from '../apps/web/src/components/workspace/map-tab';
import { ResourcesTab } from '../apps/web/src/components/workspace/resources-tab';
import { WorkspaceProvider } from '../apps/web/src/components/workspace/workspace-context';
import { coverageLines, coverageReason } from '../apps/web/src/components/workspace/inventory-coverage-notice';
import { workspaceSnapshotResponse } from './workspace-snapshot-fixture';

vi.mock('next/navigation', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), forward: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));
vi.mock('../apps/web/node_modules/next/navigation.js', () => ({
  useRouter: () => ({ push: vi.fn(), replace: vi.fn(), refresh: vi.fn(), back: vi.fn(), forward: vi.fn(), prefetch: vi.fn() }),
  usePathname: () => '/',
  useSearchParams: () => new URLSearchParams(),
}));

const target: CloudTarget = {
  id: '11111111-1111-4111-8111-111111111111', organizationId: '00000000-0000-4000-8000-000000000001',
  displayName: 'Sandbox', projectId: 'example-project', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [],
};
const environment: Environment = {
  id: '22222222-2222-4222-8222-222222222222', organizationId: target.organizationId, applicationId: 'app-1',
  name: 'default', cloudTargetId: target.id, protectionTier: 'standard',
};

// What the worker's apiOffCoverage writes for Cloud SQL when Google answers SERVICE_DISABLED.
const ENABLE_SQL = 'gcloud services enable sqladmin.googleapis.com --project=example-project';
const API_OFF = `Cloud SQL instances were not read: the sqladmin.googleapis.com API is turned off in this project. Turn it on in APIs & Services `
  + `(or: ${ENABLE_SQL}), then sync again.`;
const POLICY = 'Not read: closed to this project by a location policy.';

function coverage(status = 'partial', gaps: unknown[] = [
  { resourceType: 'database', scope: '*', status: 'unavailable', count: 0, message: API_OFF, service: 'sqladmin.googleapis.com', enableCommand: ENABLE_SQL },
  { resourceType: 'job', scope: 'me-central2', status: 'denied', count: 0, message: POLICY },
  { resourceType: 'job', scope: 'me-west1', status: 'denied', count: 0, message: POLICY },
  { resourceType: 'secret', scope: '*', status: 'denied', count: 0, message: 'Permission to list resources was denied.' },
], errorMessage: string | null = null) {
  return { discoveryId: 'run-1', status, completedAt: '2026-12-01T09:00:00.000Z', errorMessage, gaps };
}

function stub(inventoryCoverage: unknown) {
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
    const url = String(input);
    if (url.startsWith('/api/external-resources')) {
      return Response.json({
        resources: [], inventoryCoverage,
        architectureSummary: null, cloudTargets: [{ ...target, lastDiscoveredAt: '2026-12-01T09:00:00.000Z' }],
      });
    }
    if (url.endsWith('/workspace')) return workspaceSnapshotResponse();
    if (url.endsWith('/audit')) return Response.json([]);
    if (url.startsWith('/api/audit-log')) return Response.json({ entries: [], nextCursor: null });
    return Response.json({});
  }));
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('why a kind was not read', () => {
  it('names the reason plainly and merges the regions of one reason', () => {
    expect(coverageReason({ status: 'unavailable', message: API_OFF })).toBe('api_off');
    expect(coverageReason({ status: 'denied', message: POLICY })).toBe('location_policy');
    expect(coverageReason({ status: 'denied', message: 'Permission to list resources was denied.' })).toBe('denied');
    expect(coverageReason({ status: 'partial', message: 'The inventory listing was incomplete.' })).toBe('partial');
    expect(coverageReason({ status: 'failed', message: null })).toBe('failed');
    expect(coverageLines(coverage() as never).map(line => [line.kindLabel, line.reason, line.scopes.join(',')])).toEqual([
      ['Databases', 'api_off', ''], ['Jobs', 'location_policy', 'me-central2,me-west1'], ['Secrets', 'denied', ''],
    ]);
  });

  it('shows the reasons next to the Resources list, with how to turn the API on', async () => {
    stub(coverage());
    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} initialTab="resources">
        <ResourcesTab />
      </WorkspaceProvider>,
    );
    const note = within(await screen.findByRole('note', { name: 'Not read by the last sync' }));
    expect(note.getByText('Databases').parentElement!.textContent).toBe('Databases: API is turned off');
    expect(note.getByText(API_OFF)).toBeTruthy();
    expect(note.getByText('Jobs').parentElement!.textContent).toBe('Jobs: Closed by a location policy (me-central2, me-west1)');
    expect(note.getByText('Secrets').parentElement!.textContent).toBe('Secrets: Permission denied');
    // The command is in the sentence already: not shown twice.
    expect(note.queryAllByText(ENABLE_SQL)).toHaveLength(0);
  });

  it('shows the command that turns an API on when the sentence does not carry it, on Schedules too', async () => {
    const enableScheduler = 'gcloud services enable cloudscheduler.googleapis.com --project=example-project';
    stub(coverage('partial', [
      { resourceType: 'schedule', scope: 'europe-west1', status: 'unavailable', count: 0, message: null, service: 'cloudscheduler.googleapis.com', enableCommand: enableScheduler },
      // A sync stored before the service and command were recorded: no command, still a plain reason.
      { resourceType: 'bucket', scope: '*', status: 'unavailable', count: 0, message: 'Cloud Storage buckets were not read: the API is turned off.' },
    ]));
    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} initialTab="resources">
        <ResourcesTab />
      </WorkspaceProvider>,
    );
    const note = within(await screen.findByRole('note', { name: 'Not read by the last sync' }));
    expect(note.getByText('Schedules').parentElement!.textContent).toBe('Schedules: API is turned off (europe-west1)');
    expect(note.getByText(enableScheduler).tagName).toBe('CODE');
    expect(note.getByText('Buckets').parentElement!.textContent).toBe('Buckets: API is turned off');
    expect(note.getAllByRole('listitem')).toHaveLength(2);
  });

  it('shows them on the project Map list of resources in no environment too', async () => {
    stub(coverage());
    render(
      <WorkspaceProvider scope="project" contextEnvParam={environment.id} target={target} environment={environment}
        initialExternalResources={[]} initialAuditEntries={[]} initialLocation={{ tab: 'map', view: 'unassigned' }}>
        <MapTab />
      </WorkspaceProvider>,
    );
    const note = within(await screen.findByRole('note', { name: 'Not read by the last sync' }));
    expect(note.getByText(API_OFF)).toBeTruthy();
  });

  it('says so when the whole read failed, and shows nothing when everything was read', async () => {
    stub(coverage('failed', [], 'External Resource discovery failed.'));
    const { unmount } = render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} initialTab="resources">
        <ResourcesTab />
      </WorkspaceProvider>,
    );
    const note = await screen.findByRole('note', { name: 'Not read by the last sync' });
    expect(note.textContent).toContain('The last sync could not read the resources in this project');
    expect(note.textContent).toContain('External Resource discovery failed.');
    unmount();

    stub(coverage('succeeded', []));
    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[]} initialAuditEntries={[]} initialTab="resources">
        <ResourcesTab />
      </WorkspaceProvider>,
    );
    await screen.findByRole('group', { name: 'Filter by resource kind' });
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(screen.queryByRole('note', { name: 'Not read by the last sync' })).toBeNull();
  });
});
