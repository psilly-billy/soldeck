// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ResourceKind, WorkspaceResource } from '../apps/web/src/components/workspace/model';
import { unifyResources } from '../apps/web/src/components/workspace/model';
import type { ResourceKindFilter } from '../apps/web/src/lib/workspace-urls';

const { useWorkspaceMock } = vi.hoisted(() => ({
  useWorkspaceMock: vi.fn(),
}));

vi.mock('@/components/workspace/workspace-context', () => ({
  useWorkspace: useWorkspaceMock,
}));

import { ResourcesTab } from '../apps/web/src/components/workspace/resources-tab';
import { NewResourceMenu } from '../apps/web/src/components/workspace/new-resource-menu';

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
  window.history.replaceState(null, '', '/');
});

function makeResource(kind: ResourceKind, name: string, origin: 'managed' | 'external' = 'managed'): WorkspaceResource {
  return {
    key: `${origin}:${kind}:${name}`,
    id: `${kind}-${name}`,
    kind,
    origin,
    name,
    region: 'us-central1',
    status: 'healthy',
    statusLabel: 'Live',
    tone: 'success',
    provisioned: true,
    busy: false,
    lastError: null,
    updatedAt: '2026-12-03T12:00:00.000Z',
    consoleUrl: `https://console.cloud.google.com/${kind}/${name}`,
  };
}

function setupWorkspace(options: {
  resources: WorkspaceResource[];
  resourceKind?: ResourceKindFilter;
  setResourceKind?: ReturnType<typeof vi.fn>;
  ready?: boolean;
  locked?: boolean;
  lockReason?: string | null;
  liveDatabaseStates?: Record<string, { state: string; activationPolicy?: string }>;
  runOperation?: ReturnType<typeof vi.fn>;
}) {
  const setResourceKind = options.setResourceKind ?? vi.fn();
  const openForm = vi.fn();
  const askRemove = vi.fn();
  const notify = vi.fn();
  const rotate = vi.fn();
  useWorkspaceMock.mockReturnValue({
    resources: options.resources,
    resourceKind: options.resourceKind ?? 'all',
    setResourceKind,
    ready: options.ready ?? true,
    operations: [],
    managed: [],
    ownershipChanges: [],
    liveDatabaseStates: options.liveDatabaseStates ?? {},
    locked: options.locked ?? false,
    lockReason: options.lockReason ?? null,
    rotate,
    openForm,
    askRemove,
    openAdopt: vi.fn(),
    openRelease: vi.fn(),
    runOperation: options.runOperation ?? vi.fn(),
    notify,
    openActivity: vi.fn(),
    sync: vi.fn(),
    syncing: false,
    environment: { id: 'env-1', name: 'dev', protectionTier: 'standard' },
    target: { id: 't-1', projectId: 'example-project', displayName: 'Sandbox', status: 'healthy', defaultRegion: 'us-central1' },
  });
  return { setResourceKind, openForm, askRemove, notify, rotate };
}

describe('ResourcesTab', () => {
  const sampleResources: WorkspaceResource[] = [
    makeResource('service', 'web-api', 'managed'),
    makeResource('job', 'nightly-sync', 'external'),
    makeResource('database', 'orders-db', 'managed'),
    makeResource('bucket', 'uploads-bkt', 'managed'),
    makeResource('secret', 'jwt-key', 'external'),
  ];

  it('renders kind chips with counts and orders sections Services, Jobs, Databases, Buckets, Secrets under All', () => {
    const { setResourceKind } = setupWorkspace({ resources: sampleResources, resourceKind: 'all' });
    const { container } = render(<ResourcesTab />);

    const chipGroup = screen.getByRole('group', { name: 'Filter by resource kind' });
    const chips = within(chipGroup).getAllByRole('button');
    expect(chips.map(chip => chip.textContent)).toEqual([
      'All5',
      'Services1',
      'Jobs1',
      'Databases1',
      'Buckets1',
      'Secrets1',
      'Topics0',
      'Alerts0',
    ]);
    expect(chips[0].getAttribute('aria-pressed')).toBe('true');
    for (const chip of chips.slice(1)) {
      expect(chip.getAttribute('aria-pressed')).toBe('false');
    }

    const sections = [...container.querySelectorAll('section[aria-label]')].map(el => el.getAttribute('aria-label'));
    expect(sections).toEqual(['Services', 'Jobs', 'Databases', 'Buckets', 'Secrets']);

    // 5 resources is at the threshold, so search/origin toolbar stays hidden while chips stay visible.
    expect(screen.queryByLabelText('Filter resources by name')).toBeNull();

    fireEvent.click(within(chipGroup).getByRole('button', { name: /^Databases/ }));
    expect(setResourceKind).toHaveBeenCalledWith('database');
  });

  it('has one Deploy: the Services section adds none of its own, other kinds keep their "New" button', () => {
    setupWorkspace({ resources: sampleResources, resourceKind: 'all' });
    const { container } = render(<ResourcesTab />);
    const services = container.querySelector<HTMLElement>('section[aria-label="Services"]')!;
    expect(within(services).queryByRole('link', { name: /Deploy/ })).toBeNull();
    expect(within(services).queryByRole('button', { name: /Deploy/ })).toBeNull();
    const jobs = container.querySelector<HTMLElement>('section[aria-label="Jobs"]')!;
    expect(within(jobs).getByRole('button', { name: /New Job/ })).toBeTruthy();
  });

  it('New resource → Service opens Deploy instead of the empty-service form', async () => {
    const { openForm } = setupWorkspace({ resources: [] });
    render(<NewResourceMenu />);
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: /New resource/ }));
    });
    const service = await screen.findByRole('menuitem', { name: /Service/ });
    expect(service.getAttribute('href')).toBe('/projects/t-1/environments/env-1/deploy');
    expect(service.textContent).toContain('Opens Deploy');
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: /Job/ }));
    });
    expect(openForm).toHaveBeenCalledWith('job');
    expect(openForm).not.toHaveBeenCalledWith('service');
  });

  it('supports the workloads group preset by showing Services & Jobs and marking both chips selected', () => {
    setupWorkspace({ resources: sampleResources, resourceKind: 'workloads' });
    const { container } = render(<ResourcesTab />);

    const chipGroup = screen.getByRole('group', { name: 'Filter by resource kind' });
    expect(within(chipGroup).getByRole('button', { name: /^All/ }).getAttribute('aria-pressed')).toBe('false');
    expect(within(chipGroup).getByRole('button', { name: /^Services/ }).getAttribute('aria-pressed')).toBe('true');
    expect(within(chipGroup).getByRole('button', { name: /^Jobs/ }).getAttribute('aria-pressed')).toBe('true');
    expect(within(chipGroup).getByRole('button', { name: /^Databases/ }).getAttribute('aria-pressed')).toBe('false');
    expect(within(chipGroup).getByRole('button', { name: /^Buckets/ }).getAttribute('aria-pressed')).toBe('false');
    expect(within(chipGroup).getByRole('button', { name: /^Secrets/ }).getAttribute('aria-pressed')).toBe('false');

    const sections = [...container.querySelectorAll('section[aria-label]')].map(el => el.getAttribute('aria-label'));
    expect(sections).toEqual(['Services', 'Jobs']);
    expect(screen.getByText('web-api')).toBeTruthy();
    expect(screen.getByText('nightly-sync')).toBeTruthy();
    expect(screen.queryByText('orders-db')).toBeNull();
  });

  it('supports the data group preset by showing Databases, Buckets, Secrets, Topics, Alerts and marking all five chips selected', () => {
    setupWorkspace({ resources: sampleResources, resourceKind: 'data' });
    const { container } = render(<ResourcesTab />);

    const chipGroup = screen.getByRole('group', { name: 'Filter by resource kind' });
    expect(within(chipGroup).getByRole('button', { name: /^All/ }).getAttribute('aria-pressed')).toBe('false');
    expect(within(chipGroup).getByRole('button', { name: /^Services/ }).getAttribute('aria-pressed')).toBe('false');
    expect(within(chipGroup).getByRole('button', { name: /^Jobs/ }).getAttribute('aria-pressed')).toBe('false');
    expect(within(chipGroup).getByRole('button', { name: /^Databases/ }).getAttribute('aria-pressed')).toBe('true');
    expect(within(chipGroup).getByRole('button', { name: /^Buckets/ }).getAttribute('aria-pressed')).toBe('true');
    expect(within(chipGroup).getByRole('button', { name: /^Secrets/ }).getAttribute('aria-pressed')).toBe('true');
    expect(within(chipGroup).getByRole('button', { name: /^Topics/ }).getAttribute('aria-pressed')).toBe('true');
    expect(within(chipGroup).getByRole('button', { name: /^Alerts/ }).getAttribute('aria-pressed')).toBe('true');

    const sections = [...container.querySelectorAll('section[aria-label]')].map(el => el.getAttribute('aria-label'));
    expect(sections).toEqual(['Databases', 'Buckets', 'Secrets', 'Topics', 'Alerts']);
    expect(screen.getByText('orders-db')).toBeTruthy();
    expect(screen.getByText('uploads-bkt')).toBeTruthy();
    expect(screen.getByText('jwt-key')).toBeTruthy();
    expect(screen.queryByText('web-api')).toBeNull();
  });

  it('shows search and origin filter above 5 resources and filters within the active selection', () => {
    const sixResources = [
      ...sampleResources,
      makeResource('service', 'worker-api', 'external'),
    ];
    setupWorkspace({ resources: sixResources, resourceKind: 'all' });
    render(<ResourcesTab />);

    const searchInput = screen.getByLabelText('Filter resources by name');
    fireEvent.change(searchInput, { target: { value: 'api' } });
    expect(screen.getByText('web-api')).toBeTruthy();
    expect(screen.getByText('worker-api')).toBeTruthy();
    expect(screen.queryByText('orders-db')).toBeNull();

    const originGroup = screen.getByRole('group', { name: 'Filter by origin' });
    fireEvent.click(within(originGroup).getByRole('button', { name: /Existing in GCP/ }));
    expect(screen.queryByText('web-api')).toBeNull();
    expect(screen.getByText('worker-api')).toBeTruthy();
  });

  it('links row names for all five kinds (including unprovisioned), removes Details/Manage, and keeps at most one quick action per row', async () => {
    const unprovisionedDb: WorkspaceResource = {
      ...makeResource('database', 'pending-db', 'managed'),
      provisioned: false,
    };
    const { rotate } = setupWorkspace({ resources: [...sampleResources, unprovisionedDb], resourceKind: 'all' });
    render(<ResourcesTab />);

    // Row name links to detail page for all five kinds, provisioned or not, with ?env= on external.
    expect(screen.getByRole('link', { name: 'web-api' }).getAttribute('href')).toBe('/services/managed/service-web-api');
    expect(screen.getByRole('link', { name: 'nightly-sync' }).getAttribute('href')).toBe('/jobs/external/job-nightly-sync?env=env-1');
    expect(screen.getByRole('link', { name: 'orders-db' }).getAttribute('href')).toBe('/databases/managed/database-orders-db');
    expect(screen.getByRole('link', { name: 'pending-db' }).getAttribute('href')).toBe('/databases/managed/database-pending-db');
    expect(screen.getByRole('link', { name: 'uploads-bkt' }).getAttribute('href')).toBe('/buckets/managed/bucket-uploads-bkt');
    expect(screen.getByRole('link', { name: 'jwt-key' }).getAttribute('href')).toBe('/secrets/external/secret-jwt-key?env=env-1');

    // No Details or Manage buttons anywhere.
    expect(screen.queryByRole('button', { name: /Details for/ })).toBeNull();
    expect(screen.queryByRole('button', { name: /Manage / })).toBeNull();

    // One quick action per kind: service -> Logs, job -> Run, database -> Back up, secret -> Rotate, bucket -> none.
    expect(screen.getByRole('link', { name: 'Logs for web-api' }).getAttribute('href'))
      .toBe('/services/managed/service-web-api?tab=observability');
    expect(screen.getByRole('link', { name: 'Run nightly-sync' }).getAttribute('href'))
      .toBe('/jobs/external/job-nightly-sync?action=run&env=env-1');
    expect(screen.getByRole('button', { name: 'Back up orders-db' })).toBeTruthy();
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Back up pending-db' }).disabled).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: 'Rotate jwt-key' }));
    expect(rotate).toHaveBeenCalledWith(sampleResources[4]);

    // Bucket row has no quick action button besides the "⋯" menu.
    const bucketRow = screen.getByRole('link', { name: 'uploads-bkt' }).closest('li')!;
    expect(within(bucketRow).getAllByRole('button')).toHaveLength(1);
    expect(within(bucketRow).getByRole('button', { name: 'More actions for uploads-bkt' })).toBeTruthy();

    // First item of "⋯" menu is "Open details".
    await act(async () => {
      fireEvent.click(within(bucketRow).getByRole('button', { name: 'More actions for uploads-bkt' }));
    });
    const menu = await screen.findByRole('menu');
    const items = within(menu).getAllByRole('menuitem');
    expect(items[0].textContent).toContain('Open details');
    expect(items[0].getAttribute('href')).toBe('/buckets/managed/bucket-uploads-bkt');
  });

  it('opens edit/delete from ?resource=&action= deep links and strips query params', () => {
    const svc = makeResource('service', 'web-api', 'managed');
    window.history.replaceState(null, '', '/projects/t-1/environments/env-1?tab=resources&kind=service&resource=service-web-api&action=edit');
    const { openForm, askRemove, notify } = setupWorkspace({ resources: [svc], resourceKind: 'service' });
    render(<ResourcesTab />);
    expect(openForm).toHaveBeenCalledWith('service', svc);
    expect(askRemove).not.toHaveBeenCalled();
    expect(notify).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?tab=resources&kind=service');

    cleanup();
    window.history.replaceState(null, '', '/projects/t-1/environments/env-1?tab=resources&kind=service&resource=service-web-api&action=delete');
    const del = setupWorkspace({ resources: [svc], resourceKind: 'service' });
    render(<ResourcesTab />);
    expect(del.askRemove).toHaveBeenCalledWith(svc);
    expect(del.openForm).not.toHaveBeenCalled();
    expect(window.location.search).toBe('?tab=resources&kind=service');
  });

  it('a resource Soldeck did not create has "Delete <kind>…" in its row menu, for every kind, also while changes are paused', async () => {
    const kinds: ResourceKind[] = ['service', 'job', 'database', 'secret', 'bucket'];
    const external = kinds.map(kind => makeResource(kind, `found-${kind}`, 'external'));
    const { askRemove, openForm } = setupWorkspace({ resources: external, locked: true, lockReason: 'A structural change is applying.' });
    render(<ResourcesTab />);
    for (const resource of external) {
      await act(async () => {
        fireEvent.click(screen.getByRole('button', { name: `More actions for ${resource.name}` }));
      });
      const menu = await screen.findByRole('menu');
      // No Edit: Soldeck does not configure what it did not create.
      expect(within(menu).queryByRole('menuitem', { name: 'Edit' })).toBeNull();
      const item = within(menu).getByRole('menuitem', { name: `Delete ${resource.kind}…` });
      expect(item.getAttribute('aria-disabled')).not.toBe('true');
      await act(async () => { fireEvent.click(item); });
      expect(askRemove).toHaveBeenLastCalledWith(resource);
      await waitFor(() => expect(screen.queryByRole('menu')).toBeNull());
    }
    expect(askRemove).toHaveBeenCalledTimes(5);
    expect(openForm).not.toHaveBeenCalled();
  });

  it('a ?action=delete deep link for a resource Soldeck did not create opens its delete dialog', () => {
    const found = makeResource('secret', 'legacy-token', 'external');
    window.history.replaceState(null, '', '/projects/t-1/environments/env-1?tab=resources&resource=secret-legacy-token&action=delete');
    const { askRemove, notify } = setupWorkspace({ resources: [found] });
    render(<ResourcesTab />);
    expect(askRemove).toHaveBeenCalledWith(found);
    expect(notify).not.toHaveBeenCalled();
  });

  it('blocks ?resource=&action= deep links when resource is busy, workspace is locked, or resource is adopted', () => {
    const busySvc: WorkspaceResource = { ...makeResource('service', 'busy-api', 'managed'), busy: true };
    window.history.replaceState(null, '', '/projects/t-1/environments/env-1?tab=resources&resource=service-busy-api&action=edit');
    const busyWs = setupWorkspace({ resources: [busySvc] });
    render(<ResourcesTab />);
    expect(busyWs.openForm).not.toHaveBeenCalled();
    expect(busyWs.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Cannot edit busy-api' }));
    expect(window.location.search).toBe('?tab=resources');

    cleanup();
    const svc = makeResource('service', 'locked-api', 'managed');
    window.history.replaceState(null, '', '/projects/t-1/environments/env-1?tab=resources&resource=service-locked-api&action=delete');
    const lockedWs = setupWorkspace({ resources: [svc], locked: true, lockReason: 'A structural change is applying.' });
    render(<ResourcesTab />);
    expect(lockedWs.askRemove).not.toHaveBeenCalled();
    expect(lockedWs.notify).toHaveBeenCalledWith(expect.objectContaining({
      title: 'Cannot delete locked-api',
      description: 'A structural change is applying.',
    }));

    cleanup();
    const adoptedSvc: WorkspaceResource = { ...makeResource('service', 'adopted-api', 'managed'), adopted: true };
    window.history.replaceState(null, '', '/projects/t-1/environments/env-1?tab=resources&resource=service-adopted-api&action=edit');
    const adoptedWs = setupWorkspace({ resources: [adoptedSvc] });
    render(<ResourcesTab />);
    expect(adoptedWs.openForm).not.toHaveBeenCalled();
    expect(adoptedWs.notify).toHaveBeenCalledWith(expect.objectContaining({ title: 'Cannot edit adopted-api' }));
  });

  it('applies ?origin=external on mount even below the toolbar threshold and clears back to all', () => {
    const smallList: WorkspaceResource[] = [
      makeResource('service', 'managed-api', 'managed'),
      makeResource('service', 'legacy-api', 'external'),
    ];
    window.history.replaceState(null, '', '/projects/t-1/environments/env-1?tab=resources&origin=external');
    setupWorkspace({ resources: smallList, resourceKind: 'all' });
    render(<ResourcesTab />);

    const originGroup = screen.getByRole('group', { name: 'Filter by origin' });
    expect(within(originGroup).getByRole('button', { name: /Existing in GCP/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('legacy-api')).toBeTruthy();
    expect(screen.queryByText('managed-api')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Clear filter' }));
    expect(screen.getByText('managed-api')).toBeTruthy();
    expect(screen.getByText('legacy-api')).toBeTruthy();
    expect(window.location.search).toBe('?tab=resources');
    // Toolbar hides again once cleared below the 5-resource threshold.
    expect(screen.queryByRole('group', { name: 'Filter by origin' })).toBeNull();
  });

  it('accepts ?origin=managed and falls back to all for unknown origin values', () => {
    const smallList: WorkspaceResource[] = [
      makeResource('service', 'managed-api', 'managed'),
      makeResource('service', 'legacy-api', 'external'),
    ];
    window.history.replaceState(null, '', '/projects/t-1/environments/env-1?tab=resources&origin=managed');
    setupWorkspace({ resources: smallList, resourceKind: 'all' });
    render(<ResourcesTab />);

    const originGroup = screen.getByRole('group', { name: 'Filter by origin' });
    expect(within(originGroup).getByRole('button', { name: /Managed by Soldeck/ }).getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('managed-api')).toBeTruthy();
    expect(screen.queryByText('legacy-api')).toBeNull();

    cleanup();
    window.history.replaceState(null, '', '/projects/t-1/environments/env-1?tab=resources&origin=bogus');
    setupWorkspace({ resources: smallList, resourceKind: 'all' });
    render(<ResourcesTab />);

    expect(screen.queryByRole('group', { name: 'Filter by origin' })).toBeNull();
    expect(screen.getByText('managed-api')).toBeTruthy();
    expect(screen.getByText('legacy-api')).toBeTruthy();
  });
});

describe('Back up row action', () => {
  it('asks for confirmation before starting a backup; Cancel starts nothing', async () => {
    const runOperation = vi.fn(async () => ({ id: 'op-1', status: 'queued' }));
    setupWorkspace({ resources: [makeResource('database', 'orders-db')], resourceKind: 'database', runOperation });
    render(<ResourcesTab />);

    fireEvent.click(screen.getByRole('button', { name: 'Back up orders-db' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Back up orders-db now?')).toBeTruthy();
    expect(within(dialog).getByText(/billed for the storage/)).toBeTruthy();
    expect(runOperation).not.toHaveBeenCalled();

    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(runOperation).not.toHaveBeenCalled();

    fireEvent.click(screen.getByRole('button', { name: 'Back up orders-db' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Back up now' }));
    await waitFor(() => expect(runOperation).toHaveBeenCalledWith({
      operationType: 'db_backup', ownership: 'managed', resourceId: 'database-orders-db',
    }));
    expect(runOperation).toHaveBeenCalledTimes(1);
  });

  it('disables Back up on a stopped database with a reason, and shows the live status', () => {
    setupWorkspace({
      resources: [makeResource('database', 'test-db')],
      resourceKind: 'database',
      liveDatabaseStates: { 'database-test-db': { state: 'RUNNABLE', activationPolicy: 'NEVER' } },
    });
    render(<ResourcesTab />);
    const button = screen.getByRole<HTMLButtonElement>('button', { name: 'Back up test-db' });
    const reason = 'This Database is stopped. Start it before backing it up.';
    expect(button.disabled).toBe(true);
    expect(button.parentElement?.getAttribute('title')).toBe(reason);
    const describedBy = button.getAttribute('aria-describedby');
    expect(describedBy && document.getElementById(describedBy)?.textContent).toBe(reason);
    expect(screen.getAllByText('Stopped').length).toBeGreaterThan(0);
  });
});

describe('Secret without a value', () => {
  it('reads "Needs value" with a "Set value" action instead of Healthy and "Rotate"', () => {
    const empty = { ...makeResource('secret', 'api-key'), managed: { spec: { boundWorkloads: ['web'] } } as never };
    const set = { ...makeResource('secret', 'db-url'), managed: { spec: { version: '2' } } as never };
    const { rotate } = setupWorkspace({ resources: [empty, set], resourceKind: 'secret' });
    render(<ResourcesTab />);

    const emptyRow = screen.getByRole('link', { name: 'api-key' }).closest('li')!;
    const badges = within(emptyRow).getAllByText('Needs value');
    expect(badges.length).toBeGreaterThan(0);
    for (const badge of badges) {
      expect(badge.closest('[data-status-state]')?.getAttribute('data-status-state')).toBe('needs_value');
      expect(badge.closest('[title]')?.getAttribute('title')).toMatch(/first value/);
    }
    expect(within(emptyRow).queryByText('Needs attention')).toBeNull();
    expect(within(emptyRow).queryByText('Healthy')).toBeNull();
    expect(within(emptyRow).queryByText('Live')).toBeNull();
    expect(within(emptyRow).getByText(/set a value to mount it/)).toBeTruthy();
    fireEvent.click(within(emptyRow).getByRole('button', { name: 'Set value api-key' }));
    expect(rotate).toHaveBeenCalledWith(empty);

    const setRow = screen.getByRole('link', { name: 'db-url' }).closest('li')!;
    expect(within(setRow).getAllByText('Healthy').length).toBeGreaterThan(0);
    expect(within(setRow).queryByText('Live')).toBeNull();
    expect(within(setRow).getByRole('button', { name: 'Rotate db-url' })).toBeTruthy();
  });

  it('shows the variable name each bound workload reads: the default, a chosen one, or each one when they differ', () => {
    const plain = { ...makeResource('secret', 'api-key'), managed: { spec: { boundWorkloads: ['web'], version: '2' } } as never };
    const chosen = { ...makeResource('secret', 'db-url'), managed: { spec: { boundWorkloads: ['web'], variables: { web: 'DATABASE_URL' }, version: '2' } } as never };
    const split = { ...makeResource('secret', 'app-key'), managed: { spec: { boundWorkloads: ['web', 'jobs'], variables: { web: 'WEB_KEY' }, version: '2' } } as never };
    setupWorkspace({ resources: [plain, chosen, split], resourceKind: 'secret' });
    render(<ResourcesTab />);
    const row = (name: string) => screen.getByRole('link', { name }).closest('li')!;
    expect(within(row('api-key')).getByText('API_KEY')).toBeTruthy();
    expect(within(row('db-url')).getByText('DATABASE_URL')).toBeTruthy();
    const both = within(row('app-key')).getByText('APP_KEY, WEB_KEY');
    expect(both.closest('[title]')?.getAttribute('title')).toBe('APP_KEY on jobs, WEB_KEY on web');
  });
});

describe('ResourcesTab row actions menu, buckets, and jobs', () => {
  async function openMenu(name: string) {
    const trigger = screen.getByRole('button', { name: `More actions for ${name}` });
    await act(async () => {
      fireEvent.click(trigger);
    });
    return screen.findByRole('menu');
  }

  it('a bucket row says its storage class, or what kind of thing it is when nothing more is known', () => {
    const managed = (name: string, spec: Record<string, unknown>) => ({
      id: `bucket-${name}`, kind: 'bucket', name, status: 'active', spec, updatedAt: '2026-12-03T12:00:00.000Z',
    }) as never;
    const nearline: WorkspaceResource = { ...makeResource('bucket', 'archive-bkt'), managed: managed('archive-bkt', { storageClass: 'NEARLINE' }) };
    const plain: WorkspaceResource = { ...makeResource('bucket', 'plain-bkt'), managed: managed('plain-bkt', { location: 'US' }) };
    setupWorkspace({ resources: [nearline, plain], resourceKind: 'all' });
    render(<ResourcesTab />);

    const nearlineRow = screen.getByRole('link', { name: 'archive-bkt' }).closest('li')!;
    expect(within(nearlineRow).getByText('Nearline storage')).toBeTruthy();
    expect(within(nearlineRow).queryByText('Cloud Storage bucket')).toBeNull();
    const plainRow = screen.getByRole('link', { name: 'plain-bkt' }).closest('li')!;
    expect(within(plainRow).getByText('Cloud Storage bucket')).toBeTruthy();
  });

  it('links managed/external buckets and jobs and disables Run on unprovisioned jobs', () => {
    const managedBucket = makeResource('bucket', 'managed-bucket-1', 'managed');
    const externalBucket = makeResource('bucket', 'external-bucket-2', 'external');
    const managedJob = makeResource('job', 'nightly-etl', 'managed');
    const unprovisionedJob: WorkspaceResource = {
      ...makeResource('job', 'pending-job', 'external'),
      provisioned: false,
      status: 'provisioning',
      statusLabel: 'Provisioning',
      tone: 'progress',
    };
    setupWorkspace({ resources: [managedBucket, externalBucket, managedJob, unprovisionedJob], resourceKind: 'all' });
    render(<ResourcesTab />);

    expect(screen.getByRole('link', { name: 'managed-bucket-1' }).getAttribute('href')).toBe('/buckets/managed/bucket-managed-bucket-1');
    expect(screen.getByRole('link', { name: 'external-bucket-2' }).getAttribute('href')).toBe('/buckets/external/bucket-external-bucket-2?env=env-1');
    expect(screen.queryByRole('button', { name: 'Edit managed-bucket-1' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Delete managed-bucket-1' })).toBeNull();

    expect(screen.getByRole('link', { name: 'nightly-etl' }).getAttribute('href')).toBe('/jobs/managed/job-nightly-etl');
    expect(screen.getByRole('link', { name: 'Run nightly-etl' }).getAttribute('href')).toBe('/jobs/managed/job-nightly-etl?action=run');
    expect(screen.getByRole('link', { name: 'pending-job' }).getAttribute('href')).toBe('/jobs/external/job-pending-job?env=env-1');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Run pending-job' }).disabled).toBe(true);
  });

  it('offers labelled Edit and Delete items in the row menu that open the sheet and dialog', async () => {
    const managedBucket = makeResource('bucket', 'managed-bucket-1', 'managed');
    const ws = setupWorkspace({ resources: [managedBucket], resourceKind: 'data' });
    render(<ResourcesTab />);

    await openMenu('managed-bucket-1');
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Edit' }));
    });
    expect(ws.openForm).toHaveBeenCalledWith('bucket', managedBucket);

    await openMenu('managed-bucket-1');
    await act(async () => {
      fireEvent.click(screen.getByRole('menuitem', { name: 'Delete bucket…' }));
    });
    expect(ws.askRemove).toHaveBeenCalledWith(managedBucket);
  });

  it('disables Edit and Delete in the row menu and shows the lock reason while structural changes are paused', async () => {
    const managedBucket = makeResource('bucket', 'managed-bucket-1', 'managed');
    setupWorkspace({ resources: [managedBucket], resourceKind: 'data', locked: true, lockReason: 'A structural change is applying.' });
    render(<ResourcesTab />);

    const menu = await openMenu('managed-bucket-1');
    expect(menu.textContent).toContain('A structural change is applying.');
    expect(screen.getByRole('menuitem', { name: 'Edit' }).getAttribute('aria-disabled')).toBe('true');
    expect(screen.getByRole('menuitem', { name: 'Delete bucket…' }).getAttribute('aria-disabled')).toBe('true');
  });
});

describe('Service and job rows show what runs now', () => {
  const service = (name: string, spec: Record<string, unknown>, appliedSpec: Record<string, unknown> | null, pendingChange?: WorkspaceResource['pendingChange']) => ({
    ...makeResource('service', name), ...(pendingChange ? { pendingChange } : {}),
    managed: { resourceType: 'service', spec, appliedSpec } as never,
  });

  it('shows the live settings and says a newer change waits; a service not created yet shows its settings', () => {
    setupWorkspace({
      resources: [
        service('orders-api', { memoryPreset: '2Gi', minInstances: 1, maxInstances: 6 }, { memoryPreset: '1Gi', minInstances: 0, maxInstances: 3 }, 'awaiting_confirmation'),
        service('billing', { memoryPreset: '1Gi', minInstances: 0, maxInstances: 2 }, { memoryPreset: '512Mi', minInstances: 0, maxInstances: 2 }, 'applying'),
        service('fresh', { memoryPreset: '4Gi', minInstances: 0, maxInstances: 5 }, null),
      ],
      resourceKind: 'service',
    });
    render(<ResourcesTab />);
    const row = (name: string) => screen.getByRole('link', { name }).closest('li')!.textContent ?? '';
    expect(row('orders-api')).toContain('1Gi');
    expect(row('orders-api')).toContain('0–3 instances');
    expect(row('orders-api')).not.toContain('2Gi');
    expect(row('orders-api')).toContain('Change waiting for approval');
    expect(row('billing')).toContain('512Mi');
    expect(row('billing')).toContain('Change being applied');
    expect(row('fresh')).toContain('4Gi');
    expect(row('fresh')).not.toMatch(/Change (waiting|being)/);
  });

  it('marks a change only while it waits or runs on a resource that exists, and never a deletion', () => {
    const managed = { id: 'svc-1', resourceType: 'service', name: 'orders-api', status: 'healthy', spec: {}, appliedSpec: {} } as never;
    const change = (status: string, action = 'plan_apply') => [{ id: 'c-1', resourceId: 'svc-1', status, action }] as never;
    expect(unifyResources([managed], [], change('awaiting_confirmation'), 'us-central1')[0].pendingChange).toBe('awaiting_confirmation');
    expect(unifyResources([managed], [], change('applying'), 'us-central1')[0].pendingChange).toBe('applying');
    expect(unifyResources([managed], [], change('succeeded'), 'us-central1')[0].pendingChange).toBeUndefined();
    expect(unifyResources([managed], [], change('awaiting_confirmation', 'destroy'), 'us-central1')[0].pendingChange).toBeUndefined();
  });
});
