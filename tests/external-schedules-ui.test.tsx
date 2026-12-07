// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example/projects/11111111-1111-4111-8111-111111111111/environments/22222222-2222-4222-8222-222222222222"}

/**
 * Round 19: a Cloud Scheduler job made outside Soldeck is a "Schedule" row with the other
 * resources Soldeck did not create. It has no detail page: the row says when it runs, its state
 * and what it starts, and its menu deletes it from Google Cloud through the shared dialog.
 * Real WorkspaceProvider, only `fetch` stubbed.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloudTarget, Environment, ExternalResource, ManagedResource } from '../packages/core/src';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { MapTab } from '../apps/web/src/components/workspace/map-tab';
import {
  RESOURCE_KINDS, isExternalLinkedToEnvironment, isManageableKind, splitResourcesByEnvironment,
} from '../apps/web/src/components/workspace/model';
import { RemoveResourceDialog } from '../apps/web/src/components/workspace/remove-resource-dialog';
import { buildResourceMap } from '../apps/web/src/components/workspace/resource-map-model';
import { DELETE_PERMISSION, UPDATE_PERMISSION } from '../apps/web/src/components/workspace/resource-permissions';
import { ResourcesTab } from '../apps/web/src/components/workspace/resources-tab';
import { WorkspaceProvider } from '../apps/web/src/components/workspace/workspace-context';
import { statusFromExternalResource } from '../apps/web/src/lib/status';
import { hasResourceDetailPage, resourceDetailHrefIfAny } from '../apps/web/src/lib/workspace-urls';
import { accessAnswer, allBut, deniedReason } from './project-access-fixtures';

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
  id: '11111111-1111-4111-8111-111111111111',
  organizationId: '00000000-0000-4000-8000-000000000001',
  displayName: 'Sandbox',
  projectId: 'example-project',
  defaultRegion: 'us-central1',
  status: 'healthy',
  diagnostics: [],
};
const environment: Environment = {
  id: '22222222-2222-4222-8222-222222222222',
  organizationId: target.organizationId,
  applicationId: '44444444-4444-4444-8444-444444444444',
  cloudTargetId: target.id,
  name: 'staging',
  protectionTier: 'standard',
};

function schedule(name: string, metadata: Record<string, unknown>, status = 'enabled', region = 'europe-west3'): ExternalResource {
  return {
    id: `sched-${name}`, organizationId: target.organizationId, cloudTargetId: target.id, projectId: target.projectId,
    cloudTargetDisplayName: target.displayName, ownership: 'external',
    consoleUrl: `https://console.cloud.google.com/cloudscheduler/jobs/details/${region}/${name}?project=${target.projectId}`,
    lastSyncedAt: '2026-12-02T09:00:00.000Z', resourceType: 'schedule', nativeName: name, region, status,
    metadata: { schedule: '0 6 * * 1', timeZone: 'Europe/Berlin', ...metadata },
  } as unknown as ExternalResource;
}

const weekly = schedule('weekly-report', { targetKind: 'http', targetUri: 'https://reports.example.com/run', httpMethod: 'POST' });
const digest = schedule('publish-digest', { targetKind: 'pubsub', targetTopic: 'projects/example-project/topics/digest', timeZone: 'Etc/UTC' }, 'paused');
/** Starts a Job this environment manages. */
const starter = schedule('start-nightly', {
  targetKind: 'run_job', targetJob: { projectId: target.projectId, region: 'us-central1', name: 'nightly' },
}, 'enabled', 'us-central1');

const managedJob = {
  id: 'job-nightly', organizationId: target.organizationId, environmentId: environment.id, resourceType: 'job', name: 'nightly',
  computeDriver: 'cloud_run', status: 'healthy', spec: {}, consoleUrl: null,
  createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
} as unknown as ManagedResource;

const NOT_CREATED = { code: 'not_created_by_soldeck', message: "Soldeck didn't create this. Deleting it removes it from Google Cloud." };

function stubFetch(resources: ExternalResource[], granted?: readonly string[]) {
  const posts: { url: string; body: Record<string, unknown> }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/access')) {
      return Response.json(accessAnswer({ cloudTargetId: target.id, projectId: target.projectId, name: 'Sandbox', granted }));
    }
    const deletion = /^\/api\/external-resources\/([^/]+)\/delete$/.exec(url);
    if (deletion) {
      const resource = resources.find(item => item.id === deletion[1])!;
      if (init?.method !== 'POST') {
        return Response.json({
          resource: { id: resource.id, resourceType: 'schedule', nativeName: resource.nativeName },
          permission: 'cloudscheduler.jobs.delete', warnings: [NOT_CREATED], blocker: null,
        });
      }
      posts.push({ url, body: JSON.parse(String(init.body)) });
      return Response.json({ operation: { id: 'op-1', status: 'queued', result: null } }, { status: 202 });
    }
    if (url.includes('/api/operations/op-1')) {
      return Response.json({ id: 'op-1', status: 'succeeded', result: { deleted: {}, alreadyGone: false, finalBackup: null } });
    }
    if (url.startsWith('/api/external-resources')) {
      return Response.json({
        resources,
        architecture: { projectId: target.projectId, discoveredAt: '2026-12-02T09:00:00.000Z', nodes: [], edges: [], coverage: [] },
        cloudTargets: [{ ...target, lastDiscoveredAt: '2026-12-02T09:00:00.000Z' }],
      });
    }
    if (url === '/api/auth/session') return Response.json({ actor: { role: 'admin' } });
    if (url.startsWith('/api/audit-log')) return Response.json({ entries: [], nextCursor: null });
    if (url.startsWith('/api/operations')) return Response.json({ operations: [] });
    if (url.endsWith('/jobs')) return Response.json([managedJob]);
    if (/\/(services|databases|secrets|buckets|changes|teardown|audit)$/.test(url)) return Response.json([]);
    if (url.endsWith('/ownership-changes')) return Response.json({ changes: [] });
    if (url.endsWith('/deployments')) return Response.json({ deployments: [], nextCursor: null, sources: [], protectionNames: {} });
    return Response.json({});
  }));
  return posts;
}

async function settle() {
  await act(async () => { await Promise.resolve(); await Promise.resolve(); await Promise.resolve(); });
}

function renderMap(resources: ExternalResource[]) {
  window.history.replaceState(null, '', window.location.pathname);
  render(
    <WorkspaceProvider
      scope="project" contextEnvParam={environment.id} target={target} environment={environment}
      initialExternalResources={resources} initialAuditEntries={[]} initialLocation={{ tab: 'map', view: 'unassigned' }}
    >
      <MapTab />
      <RemoveResourceDialog />
    </WorkspaceProvider>,
  );
}

const rowOf = (name: string) => screen.getByText(name, { selector: 'span[title]' }).closest('li')!;
async function openMenu(name: string) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name: `More actions for ${name}` })); });
  return screen.findByRole('menu');
}

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

describe('a schedule made outside Soldeck on the project Map', () => {
  it('is a plain row: name, region, when it runs, its state and what it starts', async () => {
    stubFetch([weekly, digest]);
    renderMap([weekly, digest]);
    await settle();
    const view = await screen.findByRole('region', { name: 'Not in any environment' });
    expect(within(view).getByRole('region', { name: 'Schedules' })).toBeTruthy();

    const row = rowOf('weekly-report');
    // No detail page: the name is text, not a link, and nothing in the row links into Soldeck.
    expect(within(row).queryByRole('link', { name: 'weekly-report' })).toBeNull();
    expect(row.querySelectorAll('a[href^="/"]')).toHaveLength(0);
    expect(row.textContent).toContain('Existing in GCP');
    expect(row.textContent).toContain('Cloud Scheduler job');
    expect(row.textContent).toContain('0 6 * * 1 (Europe/Berlin)');
    expect(row.textContent).toContain('Enabled');
    expect(row.textContent).toContain('Calls https://reports.example.com/run');
    expect(row.textContent).toContain('europe-west3');

    const paused = rowOf('publish-digest');
    expect(paused.textContent).toContain('0 6 * * 1 (Etc/UTC)');
    expect(paused.textContent).toContain('Paused');
    expect(paused.textContent).toContain('Publishes to topic digest');
    // Plain words only.
    expect(view.textContent).not.toMatch(/—|cron job/i);
  });

  it('its menu deletes it from Google Cloud through the shared dialog, with the warning and the typed name', async () => {
    const posts = stubFetch([weekly]);
    renderMap([weekly]);
    await settle();
    const menu = await openMenu('weekly-report');
    // Soldeck does not open, change or take over a schedule it did not create.
    for (const name of ['Open details', 'Edit', 'Adopt into Soldeck', 'Delete']) {
      expect(within(menu).queryByRole('menuitem', { name })).toBeNull();
    }
    expect(within(menu).getByRole('menuitem', { name: /Console/ }).getAttribute('href')).toBe(weekly.consoleUrl);
    const item = within(menu).getByRole('menuitem', { name: 'Delete from Google Cloud' });
    expect(item.getAttribute('aria-disabled')).not.toBe('true');
    await act(async () => { fireEvent.click(item); });

    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Delete schedule weekly-report?');
    expect(dialog.textContent).toContain(
      'This deletes the Cloud Scheduler job (what it starts stays as it is) from example-project, using your Google account. This cannot be undone.');
    expect((await screen.findByTestId('external-delete-warnings')).textContent).toContain(NOT_CREATED.message);
    // Nothing that belongs to a database or a bucket.
    expect(within(dialog).queryByRole('radio')).toBeNull();
    expect(within(dialog).queryByRole('checkbox')).toBeNull();
    expect(dialog.textContent).not.toMatch(/—|cron job/i);

    const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Delete schedule' });
    expect(submit.disabled).toBe(true);
    const field = screen.getByLabelText('Type weekly-report to confirm');
    fireEvent.change(field, { target: { value: 'weekly' } });
    expect(submit.disabled).toBe(true);
    expect(posts).toEqual([]);
    fireEvent.change(field, { target: { value: 'weekly-report' } });
    expect(submit.disabled).toBe(false);

    vi.useFakeTimers();
    await act(async () => { fireEvent.click(submit); });
    expect(posts).toEqual([{
      url: '/api/external-resources/sched-weekly-report/delete',
      body: { nameConfirmation: 'weekly-report', confirmOverrides: ['not_created_by_soldeck'] },
    }]);
    expect(screen.getByText('Deleting weekly-report…')).toBeTruthy();
    await act(async () => { await vi.advanceTimersByTimeAsync(2600); });
    expect(screen.getByText('Deleted weekly-report')).toBeTruthy();
    expect(screen.getByRole('dialog').textContent).toContain("The schedule is gone from Google Cloud and from Soldeck's lists.");
  });

  it('without cloudscheduler.jobs.delete the menu item stays, disabled, with the exact reason', async () => {
    const posts = stubFetch([weekly], allBut('cloudscheduler.jobs.delete'));
    renderMap([weekly]);
    await settle();
    const reason = "Your Google account doesn't have cloudscheduler.jobs.delete in Sandbox.";
    expect(reason).toBe(deniedReason('cloudscheduler.jobs.delete', 'Sandbox'));
    await waitFor(async () => {
      const menu = await openMenu('weekly-report');
      expect(within(menu).getByText(reason)).toBeTruthy();
      await act(async () => { fireEvent.keyDown(menu, { key: 'Escape' }); });
    });
    const menu = await openMenu('weekly-report');
    const item = within(menu).getByRole('menuitem', { name: 'Delete from Google Cloud' });
    expect(item.getAttribute('aria-disabled')).toBe('true');
    await act(async () => { fireEvent.click(item); });
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(posts).toEqual([]);
  });

  it('every other permission missing does not disable it: only the delete permission decides', async () => {
    stubFetch([weekly], ['resourcemanager.projects.get', 'cloudscheduler.jobs.delete']);
    renderMap([weekly]);
    await settle();
    await waitFor(async () => {
      const menu = await openMenu('weekly-report');
      expect(within(menu).getByRole('menuitem', { name: 'Delete from Google Cloud' }).getAttribute('aria-disabled')).not.toBe('true');
      await act(async () => { fireEvent.keyDown(menu, { key: 'Escape' }); });
    });
  });
});

describe('on an Environment\'s Resources tab', () => {
  it('lists a schedule that starts one of its Jobs, counts it, and leaves the others to the project Map', async () => {
    stubFetch([weekly, starter]);
    window.history.replaceState(null, '', window.location.pathname);
    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[weekly, starter]} initialAuditEntries={[]} initialTab="resources">
        <ResourcesTab />
      </WorkspaceProvider>,
    );
    await settle();
    await screen.findByText('nightly');
    const chips = within(screen.getByRole('group', { name: 'Filter by resource kind' }));
    expect(chips.getByRole('button', { name: /^Schedules/ }).textContent).toBe('Schedules1');
    expect(chips.getByRole('button', { name: /^All/ }).textContent).toBe('All2');
    const section = screen.getByRole('region', { name: 'Schedules' });
    expect(within(section).getByText('start-nightly')).toBeTruthy();
    expect(rowOf('start-nightly').textContent).toContain('Runs job nightly');
    // Nothing offers to create a schedule here: a Job made in Soldeck has its own.
    expect(within(section).queryByRole('button', { name: /New|Create|Add/ })).toBeNull();
    expect(screen.queryByText('weekly-report')).toBeNull();
    expect(screen.getByRole('link', { name: /1 project resource not in any environment/ })).toBeTruthy();
  });

  it('shows no Schedules filter when the environment has none', async () => {
    stubFetch([weekly]);
    window.history.replaceState(null, '', window.location.pathname);
    render(
      <WorkspaceProvider target={target} environment={environment} initialExternalResources={[weekly]} initialAuditEntries={[]} initialTab="resources">
        <ResourcesTab />
      </WorkspaceProvider>,
    );
    await settle();
    await screen.findByText('nightly');
    const chips = within(screen.getByRole('group', { name: 'Filter by resource kind' }));
    expect(chips.queryByRole('button', { name: /^Schedules/ })).toBeNull();
    expect(screen.queryByRole('region', { name: 'Schedules' })).toBeNull();
  });
});

describe('the model', () => {
  it('names the kind "Schedule" and gives it a delete permission, no detail page and nothing to edit', () => {
    expect(RESOURCE_KINDS.schedule).toMatchObject({ label: 'Schedule', plural: 'Schedules', gcpName: 'Cloud Scheduler job' });
    expect(JSON.stringify(RESOURCE_KINDS.schedule)).not.toMatch(/cron|—/i);
    expect(DELETE_PERMISSION.schedule).toBe('cloudscheduler.jobs.delete');
    expect(UPDATE_PERMISSION.schedule).toBeNull();
    expect(isManageableKind('schedule')).toBe(false);
    expect(hasResourceDetailPage('schedule')).toBe(false);
    expect(resourceDetailHrefIfAny({ kind: 'schedule', origin: 'external', id: 'sched-1' }, { environmentId: environment.id })).toBeNull();
    expect(resourceDetailHrefIfAny({ kind: 'secret', origin: 'external', id: 's-1' }, {})).toBe('/secrets/external/s-1');
  });

  it('reads Cloud Scheduler\'s state in the shared status words', () => {
    const status = (value: string) => statusFromExternalResource({ status: value, resourceType: 'schedule' });
    expect(status('enabled')).toMatchObject({ tone: 'success', explanation: 'Enabled in Cloud Scheduler: it runs at its set times.' });
    expect(status('paused').explanation).toBe('Paused in Cloud Scheduler: it does not run until it is resumed there.');
    expect(status('paused').tone).toBe(status('disabled').tone);
    expect(status('failed').tone).toBe('danger');
    for (const value of ['enabled', 'paused', 'disabled', 'failed']) expect(status(value).explanation).not.toMatch(/—|cron job/i);
  });

  it('links a schedule to an environment only when it starts a Job that environment manages, in the same project', () => {
    const jobs = new Set(['us-central1/nightly']);
    expect(isExternalLinkedToEnvironment(starter, environment.id, new Set(), jobs)).toBe(true);
    expect(isExternalLinkedToEnvironment(starter, environment.id, new Set(), new Set(['europe-west1/nightly']))).toBe(false);
    expect(isExternalLinkedToEnvironment(weekly, environment.id, new Set(), jobs)).toBe(false);
    const elsewhere = schedule('other-project', { targetJob: { projectId: 'another-project', region: 'us-central1', name: 'nightly' } });
    expect(isExternalLinkedToEnvironment(elsewhere, environment.id, new Set(), jobs)).toBe(false);

    const split = splitResourcesByEnvironment([managedJob], [weekly, starter, elsewhere], [], 'us-central1', environment.id);
    expect(split.environment.map(row => `${row.kind}:${row.name}`).sort()).toEqual(['job:nightly', 'schedule:start-nightly']);
    expect(split.unassigned.map(row => row.name).sort()).toEqual(['other-project', 'weekly-report']);
    expect(split.all.find(row => row.name === 'weekly-report')).toMatchObject({ kind: 'schedule', origin: 'external', region: 'europe-west3' });
  });

  it('the project resource map lists them with the workloads and says what they start, without drawing a line', () => {
    const map = buildResourceMap({
      managed: [], external: [weekly, starter], changes: [], environmentId: null,
      targetId: target.id, projectId: target.projectId, region: 'us-central1',
    });
    expect(map.nodes.map(node => `${node.kind}:${node.name}`).sort()).toEqual(['schedule:start-nightly', 'schedule:weekly-report']);
    expect(map.nodes.find(node => node.name === 'weekly-report')).toMatchObject({
      origin: 'external', region: 'europe-west3', runs: '0 6 * * 1 (Europe/Berlin)', starts: 'Calls https://reports.example.com/run',
    });
    expect(map.nodes.find(node => node.name === 'start-nightly')).toMatchObject({ starts: 'Runs job nightly' });
    expect(map.connections).toEqual([]);
  });
});
