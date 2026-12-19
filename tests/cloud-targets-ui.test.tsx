// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';
import { CloudTargets } from '../apps/web/src/app/cloud-targets';
import { DisconnectedProjects } from '../apps/web/src/app/disconnected-projects';
import { AccountProjects, groupProjects, summarySentence, type AccountDiscovery } from '../apps/web/src/app/account-projects';
import { soldeckProjectName } from '../apps/web/src/app/gcp-regions';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { ViewerContext } from '../apps/web/src/components/started-by';
import { API_OFF_NOTES, APIS_UNREADABLE_NOTE } from '../packages/core/src/verification-notes';

const mockRouter: AppRouterInstance = {
  back: vi.fn(),
  forward: vi.fn(),
  refresh: vi.fn(),
  push: vi.fn(),
  replace: vi.fn(),
  prefetch: vi.fn(),
  bfcacheId: 'test-bfcache',
};

function renderWithRouter(ui: ReactElement) {
  return render(<AppRouterContext.Provider value={mockRouter}>{ui}</AppRouterContext.Provider>);
}

beforeEach(() => {
  vi.clearAllMocks();
  resetProjectAccessCache();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.useRealTimers();
});

interface Call { url: string; method: string; body?: unknown }
function stubFetch(handler: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const call: Call = {
      url: String(input),
      method: init?.method ?? 'GET',
      ...(typeof init?.body === 'string' ? { body: JSON.parse(init.body) } : {}),
    };
    calls.push(call);
    return handler(call);
  }));
  return calls;
}

const connectedTarget = {
  id: '11111111-1111-4111-8111-111111111111',
  organizationId: 'org-1',
  projectId: 'acme-prod',
  displayName: 'Acme Production',
  defaultRegion: 'europe-west1',
  status: 'healthy' as const,
  diagnostics: ['Databases: view only.'],
};

const disconnectedSandbox = {
  id: '99999999-9999-4999-8999-999999999999',
  projectId: 'old-sandbox',
  displayName: 'Old Sandbox',
  disconnectedAt: new Date('2026-12-01T00:00:00Z'),
  environments: [{
    id: 'env-1',
    organizationId: 'org-1',
    applicationId: 'app-1',
    cloudTargetId: '99999999-9999-4999-8999-999999999999',
    name: 'default',
    protectionTier: 'standard' as const,
    applicationName: 'old-sandbox',
    isDefault: true,
  }],
};

const full = (projectId: string) => summarizeProjectAccess(projectId, ALL_CHECKED_PERMISSIONS, 'you@example.com');
const partial = (projectId: string) => summarizeProjectAccess(projectId, ['run.services.list', 'run.services.update', 'resourcemanager.projects.get'], 'you@example.com');
const readOnly = (projectId: string) => summarizeProjectAccess(projectId, ['resourcemanager.projects.get', 'run.services.list'], 'you@example.com');

describe('CloudTargets (managed projects)', () => {
  it('lists managed projects with their notes and what the account can do, and links to the project', async () => {
    const calls = stubFetch(({ url }) => {
      if (url === '/api/cloud-targets') return Response.json([connectedTarget]);
      if (url.endsWith('/access')) {
        return Response.json({ project: { cloudTargetId: connectedTarget.id, projectId: 'acme-prod', name: 'Acme Production' }, access: partial('acme-prod') });
      }
      return Response.json({});
    });
    renderWithRouter(<CloudTargets />);
    expect(await screen.findByText('Acme Production')).toBeTruthy();
    expect(screen.getByText(/managed projects/)).toBeTruthy();
    expect(screen.getByText('Connected')).toBeTruthy();
    expect(screen.getByText('Databases: view only.')).toBeTruthy();
    expect(await screen.findByText('Partial control')).toBeTruthy();
    const chips = screen.getByRole('list', { name: 'Limited access in this project' });
    expect(within(chips).getByText('Deploy')).toBeTruthy();
    expect(within(chips).queryByText('Full')).toBeNull();
    expect(screen.getByRole('link', { name: /Acme Production/ }).getAttribute('href')).toBe(`/projects/${connectedTarget.id}`);
    // No Disconnect, no setup command, no "Set it up for me".
    expect(screen.queryByRole('button', { name: /Disconnect|Set it up/i })).toBeNull();
    expect(screen.queryByText(/gcloud/)).toBeNull();
    expect(calls.every(call => call.method === 'GET')).toBe(true);
  });

  it('shows only the Full control pill with no capability chips when every capability is full', async () => {
    stubFetch(({ url }) => {
      if (url === '/api/cloud-targets') return Response.json([connectedTarget]);
      if (url.endsWith('/access')) {
        return Response.json({ project: { cloudTargetId: connectedTarget.id, projectId: 'acme-prod', name: 'Acme Production' }, access: full('acme-prod') });
      }
      return Response.json({});
    });
    renderWithRouter(<CloudTargets />);
    expect(await screen.findByText('Full control')).toBeTruthy();
    expect(screen.queryByRole('list', { name: 'Limited access in this project' })).toBeNull();
    expect(screen.queryByText('Full')).toBeNull();
  });

  it('for read-only projects, shows only the limited capabilities and omits full ones', async () => {
    const readOnlyWithFullBilling = summarizeProjectAccess(
      'acme-prod',
      ['resourcemanager.projects.get', 'run.services.list', 'billing.resourceCosts.get', 'logging.logEntries.list', 'monitoring.timeSeries.list'],
      'you@example.com',
    );
    stubFetch(({ url }) => {
      if (url === '/api/cloud-targets') return Response.json([connectedTarget]);
      if (url.endsWith('/access')) {
        return Response.json({ project: { cloudTargetId: connectedTarget.id, projectId: 'acme-prod', name: 'Acme Production' }, access: readOnlyWithFullBilling });
      }
      return Response.json({});
    });
    renderWithRouter(<CloudTargets />);
    expect(await screen.findByText('Read-only')).toBeTruthy();
    const chips = screen.getByRole('list', { name: 'Limited access in this project' });
    expect(within(chips).getByText('Deploy')).toBeTruthy();
    expect(within(chips).queryByText('Billing')).toBeNull();
    expect(within(chips).queryByText('Logs & metrics')).toBeNull();
    expect(within(chips).queryByText('Full')).toBeNull();
  });

  it('shows "full control" as information, not in the red list of problems; the APIs that are off stay there', async () => {
    const notes = ['Your Google account has full control in acme-prod.', 'Cloud Run API is off: needed to deploy services and jobs.'];
    stubFetch(({ url }) => {
      if (url === '/api/cloud-targets') return Response.json([{ ...connectedTarget, diagnostics: notes }]);
      if (url.endsWith('/access')) {
        return Response.json({ project: { cloudTargetId: connectedTarget.id, projectId: 'acme-prod', name: 'Acme Production' }, access: full('acme-prod') });
      }
      return Response.json({});
    });
    renderWithRouter(<CloudTargets />);
    expect(await screen.findByText('Acme Production')).toBeTruthy();
    expect(screen.getByTestId('verification-info').textContent).toBe(notes[0]);
    const problems = screen.getByTestId('verification-problems');
    expect(problems.className).toContain('diagnostics');
    expect(problems.textContent).toBe(notes[1]);
  });

  it('"Check again" starts the read-only check with no request body', async () => {
    const calls = stubFetch(({ url, method }) => {
      if (url === '/api/cloud-targets') return Response.json([connectedTarget]);
      if (method === 'POST') return new Response(null, { status: 202 });
      return Response.json({ project: { cloudTargetId: connectedTarget.id, projectId: 'acme-prod', name: 'x' }, access: full('acme-prod') });
    });
    renderWithRouter(<CloudTargets />);
    const checkAgain = await screen.findByRole('button', { name: 'Check again' });
    await act(async () => { fireEvent.click(checkAgain); });
    const posts = calls.filter(call => call.method === 'POST');
    expect(posts).toEqual([{ url: `/api/cloud-targets/${connectedTarget.id}`, method: 'POST' }]);
  });

  it('without managed projects, points to "Add projects"', async () => {
    stubFetch(() => Response.json([]));
    renderWithRouter(<CloudTargets />);
    expect((await screen.findByRole('link', { name: 'Add projects' })).getAttribute('href')).toBe('/?add=1');
  });
});

describe('DisconnectedProjects', () => {
  it('reconnects after confirmation via POST /api/cloud-targets/{id}/reconnect and never creates a new project', async () => {
    const calls = stubFetch(({ url, method }) => {
      if (url === `/api/cloud-targets/${disconnectedSandbox.id}/reconnect` && method === 'POST') {
        return Response.json({ ...connectedTarget, id: disconnectedSandbox.id, projectId: 'old-sandbox', status: 'verifying' });
      }
      return Response.json({});
    });
    renderWithRouter(<DisconnectedProjects projects={[disconnectedSandbox]} />);
    expect(screen.getByText(/Reconnecting changes nothing in Google Cloud\./)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect old-sandbox' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByText('Reconnect old-sandbox?')).toBeTruthy();
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Reconnect' })); });
    await waitFor(() => expect(mockRouter.refresh).toHaveBeenCalledTimes(1));
    expect(calls.filter(call => call.method === 'POST').map(call => call.url))
      .toEqual([`/api/cloud-targets/${disconnectedSandbox.id}/reconnect`]);
  });

  it('shows the server error when reconnecting fails', async () => {
    stubFetch(() => Response.json({ error: 'This GCP project is already connected as a separate project record. Disconnect that one first.' }, { status: 409 }));
    renderWithRouter(<DisconnectedProjects projects={[disconnectedSandbox]} />);
    fireEvent.click(screen.getByRole('button', { name: 'Reconnect old-sandbox' }));
    const dialog = await screen.findByRole('dialog');
    await act(async () => { fireEvent.click(within(dialog).getByRole('button', { name: 'Reconnect' })); });
    expect(await within(dialog).findByText('This GCP project is already connected as a separate project record. Disconnect that one first.')).toBeTruthy();
    expect(mockRouter.refresh).not.toHaveBeenCalled();
  });
});

function discovery(overrides: Partial<AccountDiscovery> = {}): AccountDiscovery {
  return {
    account: 'you@example.com',
    organizations: [{ name: 'organizations/1', displayName: 'example.com' }],
    folders: [
      { name: 'folders/10', displayName: 'Shop', parent: 'organizations/1' },
      { name: 'folders/11', displayName: 'Prod', parent: 'folders/10' },
    ],
    projects: [
      { projectId: 'shop-prod', projectNumber: '1', displayName: 'Shop prod', parent: 'folders/11', access: full('shop-prod'), managed: null },
      { projectId: 'shop-dev', projectNumber: '2', displayName: 'Shop dev', parent: 'folders/10', access: partial('shop-dev'), managed: null },
      { projectId: 'acme-prod', projectNumber: '3', displayName: 'Acme Production', parent: 'organizations/1', access: readOnly('acme-prod'),
        managed: { cloudTargetId: connectedTarget.id, name: 'Acme Production', status: 'healthy' } },
      { projectId: 'my-sandbox', projectNumber: '4', displayName: 'My sandbox', parent: null, access: null, managed: null },
    ],
    noOrganization: false,
    notes: [],
    summary: { total: 3, full: 1, partial: 1, readOnly: 1, none: 0, unknown: 0, unchecked: 1 },
    check: { running: false, checked: 0, total: 0, error: null },
    ...overrides,
  };
}

describe('summarySentence and groupProjects', () => {
  it('says how many projects and how much control', () => {
    expect(summarySentence(discovery())).toBe('You can see 4 projects: full control in 1, partial in 1, read-only in 1.');
    expect(summarySentence(discovery({ projects: discovery().projects.slice(0, 1), summary: { total: 1, full: 1, partial: 0, readOnly: 0, none: 0, unknown: 2, unchecked: 0 } })))
      .toBe('You can see 1 project: full control in 1, partial in 0, read-only in 0. Could not check 2.');
  });

  it('groups by organisation, then folder path, then the projects with no organisation', () => {
    const value = discovery();
    const groups = groupProjects(value, value.projects);
    expect(groups.map(group => group.label)).toEqual(['example.com', 'No organisation']);
    expect(groups[0]!.sections.map(section => [section.path, section.projects.map(project => project.projectId)])).toEqual([
      ['', ['acme-prod']],
      ['Shop', ['shop-dev']],
      ['Shop / Prod', ['shop-prod']],
    ]);
    const hidden = groupProjects({ organizations: [], folders: [] }, [{ ...value.projects[0]!, parent: 'folders/999' }]);
    expect(hidden[0]!.label).toBe('In folders or organisations you cannot list');
  });
});

describe('AccountProjects (choose your projects)', () => {
  function stubDiscovery(options: {
    first?: AccountDiscovery;
    next?: () => AccountDiscovery;
    onCreate?: (body: { projectId: string }) => Response;
  } = {}) {
    let created = 0;
    return stubFetch(({ url, method, body }) => {
      if (url.startsWith('/api/account/discovery/check')) return Response.json(options.first ?? discovery(), { status: 202 });
      if (url === '/api/account/discovery') return Response.json(options.next?.() ?? discovery());
      if (url === '/api/cloud-targets' && method === 'POST') {
        created++;
        return options.onCreate?.(body as { projectId: string })
          ?? Response.json({ ...connectedTarget, id: `22222222-2222-4222-8222-00000000000${created}`, ...(body as object) }, { status: 201 });
      }
      if (url.startsWith('/api/cloud-targets/') && method === 'POST') return new Response(null, { status: 202 });
      return Response.json({});
    });
  }

  it('shows the summary, the reassurance, groups and chips; opening the page asks for a check', async () => {
    const calls = stubDiscovery();
    renderWithRouter(<AccountProjects />);
    expect(await screen.findByTestId('access-summary')).toBeTruthy();
    expect(screen.getByTestId('access-summary').textContent).toBe('You can see 4 projects: full control in 1, partial in 1, read-only in 1.');
    expect(screen.getAllByText('Choosing a project changes nothing in Google Cloud.').length).toBeGreaterThan(0);
    expect(screen.getByRole('region', { name: 'Organisation' })).toBeTruthy();
    expect(screen.getByRole('region', { name: 'No organisation' })).toBeTruthy();
    const folderToggles = screen.getAllByRole('button', { name: 'Hidden folder. Press Enter to show.' });
    for (const toggle of folderToggles) fireEvent.click(toggle);
    expect(folderToggles.some(toggle => toggle.textContent?.includes('Shop / Prod'))).toBe(true);
    // The managed project has no checkbox, a link instead.
    expect(screen.queryByRole('checkbox', { name: 'Manage Acme Production with Soldeck' })).toBeNull();
    expect(screen.getByRole('link', { name: 'Managed · Open' }).getAttribute('href')).toBe(`/projects/${connectedTarget.id}`);
    expect(screen.getAllByText('Full control').length).toBeGreaterThan(0);
    expect(screen.getByText('Not checked yet')).toBeTruthy();
    expect(calls[0]).toEqual({ url: '/api/account/discovery/check', method: 'POST', body: {} });
  });

  it('says when the projects belong to the account directly', async () => {
    stubDiscovery({ first: discovery({ organizations: [], folders: [], noOrganization: true }) });
    renderWithRouter(<AccountProjects />);
    expect(await screen.findByText('No organisation: these projects belong to your account directly.')).toBeTruthy();
  });

  it('fills in progressively while the check runs', async () => {
    vi.useFakeTimers({ toFake: ['setInterval', 'clearInterval'] });
    let polls = 0;
    const running = discovery({
      projects: discovery().projects.map(project => ({ ...project, access: null })),
      summary: { total: 0, full: 0, partial: 0, readOnly: 0, none: 0, unknown: 0, unchecked: 4 },
      check: { running: true, checked: 0, total: 4, error: null },
    });
    stubDiscovery({ first: running, next: () => (++polls >= 1 ? discovery({ check: { running: false, checked: 4, total: 4, error: null } }) : running) });
    renderWithRouter(<AccountProjects />);
    expect(await screen.findByText('Checking what your account can do: 0 of 4')).toBeTruthy();
    expect(screen.getAllByText('Checking…').length).toBe(4);
    await act(async () => { await vi.advanceTimersByTimeAsync(1600); });
    await waitFor(() => expect(screen.getByTestId('access-summary').textContent).toContain('full control in 1'));
    expect(screen.queryByText(/Checking what your account can do/)).toBeNull();
  });

  it('"Check my access again" asks for a full re-check', async () => {
    const calls = stubDiscovery();
    renderWithRouter(<AccountProjects />);
    const again = await screen.findByRole('button', { name: 'Check my access again' });
    await act(async () => { fireEvent.click(again); });
    expect(calls.filter(call => call.method === 'POST').map(call => call.url))
      .toEqual(['/api/account/discovery/check', '/api/account/discovery/check?refresh=1']);
  });

  it('searches and filters', async () => {
    stubDiscovery();
    renderWithRouter(<AccountProjects />);
    await screen.findByTestId('access-summary');
    fireEvent.change(screen.getByPlaceholderText('Name or project ID'), { target: { value: 'shop' } });
    expect(screen.getAllByTestId('discovered-project')).toHaveLength(2);
    fireEvent.change(screen.getByLabelText('Show'), { target: { value: 'partial' } });
    expect(screen.getAllByTestId('discovered-project').map(row => row.textContent)).toEqual([expect.stringContaining('shop-dev')]);
    fireEvent.change(screen.getByPlaceholderText('Name or project ID'), { target: { value: 'nothing-like-this' } });
    expect(screen.getByText('No project matches.')).toBeTruthy();
  });

  it('choosing projects creates them in Soldeck, nothing else: the server queues each read-only check itself', async () => {
    const calls = stubDiscovery();
    renderWithRouter(<AccountProjects />);
    await screen.findByTestId('access-summary');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Manage Shop prod with Soldeck' }));
    fireEvent.click(screen.getByRole('checkbox', { name: 'Manage My sandbox with Soldeck' }));
    const bar = screen.getByTestId('selection-bar');
    expect(within(bar).getByText('2 projects selected')).toBeTruthy();
    expect(within(bar).getByText('Choosing a project changes nothing in Google Cloud.')).toBeTruthy();
    // The default region is asked once, for all of them.
    fireEvent.change(within(bar).getByLabelText('Default region for new services'), { target: { value: 'us-central1' } });
    await act(async () => { fireEvent.click(within(bar).getByRole('button', { name: 'Manage with Soldeck' })); });

    await waitFor(() => expect(screen.getByTestId('add-results').textContent).toContain('my-sandbox'));
    const posts = calls.filter(call => call.method === 'POST' && !call.url.startsWith('/api/account/'));
    expect(posts).toEqual([
      { url: '/api/cloud-targets', method: 'POST', body: { projectId: 'shop-prod', displayName: 'Shop prod', defaultRegion: 'us-central1' } },
      { url: '/api/cloud-targets', method: 'POST', body: { projectId: 'my-sandbox', displayName: 'My sandbox', defaultRegion: 'us-central1' } },
    ]);
    expect(window.localStorage.getItem('soldeck-default-region')).toBe('us-central1');
    expect(screen.getAllByRole('link', { name: 'Open' })[0]!.getAttribute('href')).toBe('/projects/22222222-2222-4222-8222-000000000001');
    expect(mockRouter.refresh).toHaveBeenCalled();
  });

  it('on the start page, the first project added keeps its result line: the page moves to "Add projects", not to the list', async () => {
    stubDiscovery();
    renderWithRouter(<AccountProjects startPage />);
    await screen.findByTestId('access-summary');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Manage Shop prod with Soldeck' }));
    await act(async () => { fireEvent.click(within(screen.getByTestId('selection-bar')).getByRole('button', { name: 'Manage with Soldeck' })); });
    await waitFor(() => expect(mockRouter.replace).toHaveBeenCalledWith('/?add=1', { scroll: false }));
    // A refresh would turn the start page into the Projects list and the line would vanish at once.
    expect(mockRouter.refresh).not.toHaveBeenCalled();
    expect(screen.getByTestId('add-results').textContent).toContain('shop-prod: Added. Soldeck is reading what is there.');
  });

  it('remembers the region chosen last time', async () => {
    window.localStorage.setItem('soldeck-default-region', 'asia-east1');
    stubDiscovery();
    renderWithRouter(<AccountProjects />);
    await screen.findByTestId('access-summary');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Manage Shop prod with Soldeck' }));
    expect((screen.getByLabelText('Default region for new services') as HTMLSelectElement).value).toBe('asia-east1');
  });

  it('shows why one project could not be added and keeps it selected', async () => {
    stubDiscovery({ onCreate: () => Response.json({ error: 'This project is already connected.' }, { status: 409 }) });
    renderWithRouter(<AccountProjects />);
    await screen.findByTestId('access-summary');
    fireEvent.click(screen.getByRole('checkbox', { name: 'Manage Shop prod with Soldeck' }));
    await act(async () => { fireEvent.click(within(screen.getByTestId('selection-bar')).getByRole('button', { name: 'Manage with Soldeck' })); });
    expect(await screen.findByText(/This project is already connected\./)).toBeTruthy();
    expect((screen.getByRole('checkbox', { name: 'Manage Shop prod with Soldeck' }) as HTMLInputElement).checked).toBe(true);
  });

  it('adds a project by its ID, in the region the user chose: none is filled in', async () => {
    window.localStorage.setItem('soldeck-default-region', 'asia-east1');
    const calls = stubDiscovery();
    renderWithRouter(<AccountProjects />);
    await screen.findByTestId('access-summary');
    const input = screen.getByPlaceholderText('my-shop-prod');
    fireEvent.change(input, { target: { value: 'Not An Id' } });
    await act(async () => { fireEvent.submit(input.closest('form')!); });
    expect(screen.getByText(/Enter a Google Cloud project ID/)).toBeTruthy();

    // No region is chosen for the user, not even the one remembered from the list above.
    fireEvent.change(input, { target: { value: 'hidden-project-1' } });
    const region = screen.getByTestId('manual-region') as HTMLSelectElement;
    expect(region.value).toBe('');
    expect((screen.getAllByRole('button', { name: 'Manage with Soldeck' }).at(-1) as HTMLButtonElement).disabled).toBe(true);
    await act(async () => { fireEvent.submit(input.closest('form')!); });
    expect(screen.getByText(/Choose the region where Soldeck creates new services/)).toBeTruthy();
    expect(calls.some(call => call.url === '/api/cloud-targets' && call.method === 'POST')).toBe(false);

    fireEvent.change(region, { target: { value: 'us-east1' } });
    await act(async () => { fireEvent.submit(input.closest('form')!); });
    await waitFor(() => expect(calls.some(call => call.url === '/api/cloud-targets' && call.method === 'POST')).toBe(true));
    expect(calls.filter(call => call.method === 'POST' && !call.url.startsWith('/api/account/')))
      .toEqual([{ url: '/api/cloud-targets', method: 'POST', body: { projectId: 'hidden-project-1', displayName: 'hidden-project-1', defaultRegion: 'us-east1' } }]);
  });

  it('offers Reconnect for a project Soldeck managed before, instead of adding it twice', async () => {
    const calls = stubDiscovery({
      first: discovery({ projects: [{ projectId: 'old-sandbox', projectNumber: '9', displayName: 'Old Sandbox', parent: null, access: null, managed: null }] }),
    });
    renderWithRouter(<AccountProjects disconnected={[disconnectedSandbox]} />);
    const row = (await screen.findAllByTestId('discovered-project'))[0]!;
    expect(within(row).queryByRole('checkbox')).toBeNull();
    await act(async () => { fireEvent.click(within(row).getByRole('button', { name: 'Reconnect' })); });
    await waitFor(() => expect(calls.some(call => call.url.endsWith('/reconnect'))).toBe(true));
    expect(calls.some(call => call.url === '/api/cloud-targets' && call.method === 'POST')).toBe(false);
  });

  it('makes a valid Soldeck name from any Google project name', () => {
    expect(soldeckProjectName('Shop prod', 'shop-prod')).toBe('Shop prod');
    expect(soldeckProjectName('', 'shop-prod')).toBe('shop-prod');
    expect(soldeckProjectName('x'.repeat(200), 'shop-prod').length).toBeLessThanOrEqual(80);
  });
});

describe('Project card: "Turn on the APIs Soldeck needs"', () => {
  const ID = connectedTarget.id;
  const ALL = ['serviceusage.googleapis.com', 'cloudresourcemanager.googleapis.com', 'storage.googleapis.com',
    'run.googleapis.com', 'sqladmin.googleapis.com', 'secretmanager.googleapis.com'];
  const SUMMARY = 'Your Google account has full control in acme-prod.';
  const SERVICE_USAGE_OFF = `${APIS_UNREADABLE_NOTE} Service Usage API has not been used in project acme-prod before or it is disabled.`;
  const TERMS = 'https://console.developers.google.com/terms/cloud';

  /** The notes a connection check gives for the APIs on (`on`): Service Usage off hides the others. */
  function notesFor(on: ReadonlySet<string>): string[] {
    if (!on.has('serviceusage.googleapis.com')) return [SUMMARY, API_OFF_NOTES['serviceusage.googleapis.com']];
    return [SUMMARY, ...Object.entries(API_OFF_NOTES).filter(([name]) => !on.has(name)).map(([, note]) => note)];
  }

  /**
   * The card's requests: the project list, its access, its APIs (`on`), turning one on and the
   * connection check. Like Soldeck, the check makes the project `verifying` with no notes at once;
   * the third read after it (the card's first poll) shows it healthy again with the notes for the APIs on then.
   */
  function stubCard({ notes, access = full('acme-prod'), on, refuse, listFails, hold }: {
    notes: string[];
    access?: ReturnType<typeof full>;
    /** APIs on; without Service Usage the list cannot be read. */
    on: Set<string>;
    refuse?: (serviceName: string) => Response | null;
    /** The list of APIs is not given (503), even with Service Usage on. */
    listFails?: boolean;
    /** Waits before answering a request (the APIs list, an API turned on). */
    hold?: (url: string) => Promise<void> | undefined;
  }) {
    const enables: string[] = [];
    let card: { status: 'healthy' | 'verifying'; diagnostics: string[] } = { status: 'healthy', diagnostics: notes };
    let verifyingReads = 0;
    const calls = stubFetch(async ({ url, method, body }) => {
      await hold?.(url);
      if (url === '/api/cloud-targets') {
        if (card.status === 'verifying' && ++verifyingReads > 2) card = { status: 'healthy', diagnostics: notesFor(on) };
        return Response.json([{ ...connectedTarget, ...card }]);
      }
      if (url.endsWith('/access')) return Response.json({ project: { cloudTargetId: ID, projectId: 'acme-prod', name: 'Acme Production' }, access });
      if (url === `/api/cloud-targets/${ID}/apis`) {
        if (!on.has('serviceusage.googleapis.com')) {
          return Response.json({ error: 'Service Usage API has not been used in project acme-prod before or it is disabled.' }, { status: 403 });
        }
        if (listFails) return Response.json({ error: 'Google did not answer in time.' }, { status: 503 });
        return Response.json({ cloudTargetId: ID, projectId: 'acme-prod', complete: true,
          services: [...on].map(serviceName => ({ serviceName, title: serviceName, state: 'ENABLED' })) });
      }
      if (url === `/api/cloud-targets/${ID}/apis/enable` && method === 'POST') {
        const serviceName = (body as { serviceName: string }).serviceName;
        enables.push(serviceName);
        const refused = refuse?.(serviceName) ?? null;
        if (refused) return refused;
        on.add(serviceName);
        return Response.json({ status: 'enabled', serviceName });
      }
      if (url === `/api/cloud-targets/${ID}` && method === 'POST') {
        card = { status: 'verifying', diagnostics: [] };
        verifyingReads = 0;
        return new Response(null, { status: 202 });
      }
      return Response.json({});
    });
    return { calls, enables, checks: () => calls.filter(call => call.url === `/api/cloud-targets/${ID}` && call.method === 'POST').length };
  }

  const BUTTON = 'Turn on the APIs Soldeck needs';
  const billingRefusal = (serviceName: string) => Response.json({
    error: 'Google turns this API on once the project has billing.', code: 'billing_required', details: { serviceName, projectId: 'acme-prod' },
  }, { status: 400 });
  /** The card's check ends: healthy again (the stub answers verifying until the card's first poll, 1.8 s later). */
  const checkEnded = { timeout: 5000 };

  function renderCard(viewer: string | null = null) {
    return renderWithRouter(<ViewerContext.Provider value={viewer}><CloudTargets /></ViewerContext.Provider>);
  }

  it('shows the button and what it turns on only when needed APIs are off; nothing is turned on without the click', async () => {
    const { calls } = stubCard({
      notes: [SUMMARY, API_OFF_NOTES['run.googleapis.com'], API_OFF_NOTES['sqladmin.googleapis.com']],
      on: new Set(ALL.filter(name => !['run.googleapis.com', 'sqladmin.googleapis.com'].includes(name))),
    });
    renderCard();
    expect(await screen.findByRole('button', { name: 'Turn on the APIs Soldeck needs' })).toBeTruthy();
    expect(screen.getByTestId('needed-apis-line').textContent).toBe('This turns on Cloud Run and Cloud SQL in this project, one at a time.');
    // The red lines stay: the button is offered next to them.
    expect(screen.getByTestId('verification-problems').textContent).toContain('Cloud Run API is off');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 20)); });
    expect(calls.every(call => call.method === 'GET')).toBe(true);
  });

  it('no button when nothing Soldeck needs is off', async () => {
    stubCard({ notes: [SUMMARY], on: new Set(ALL) });
    renderCard();
    expect(await screen.findByText('Full control')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Turn on the APIs Soldeck needs' })).toBeNull();
    expect(screen.queryByTestId('turn-on-needed-apis')).toBeNull();
  });

  it('no button when the account may not turn APIs on there: it says why instead', async () => {
    const { calls } = stubCard({ notes: [SUMMARY, API_OFF_NOTES['run.googleapis.com']], access: partial('acme-prod'), on: new Set(['serviceusage.googleapis.com']) });
    renderCard();
    const denied = await screen.findByTestId('needed-apis-denied');
    expect(denied.textContent).toContain("Your Google account doesn't have serviceusage.services.enable in Acme Production.");
    expect(screen.queryByRole('button', { name: 'Turn on the APIs Soldeck needs' })).toBeNull();
    expect(calls.every(call => call.method === 'GET')).toBe(true);
  });

  it('Service Usage off: the click turns it on first, reads the list, turns on only the others that are off, then checks the project again', async () => {
    const on = new Set(['cloudresourcemanager.googleapis.com', 'storage.googleapis.com']);
    const api = stubCard({ notes: [SUMMARY, SERVICE_USAGE_OFF], on });
    renderCard();
    const button = await screen.findByRole('button', { name: 'Turn on the APIs Soldeck needs' });
    expect(screen.getByTestId('needed-apis-line').textContent).toMatch(/^This turns on Service Usage first, so Soldeck can see which APIs are on/);
    const listReads = api.calls.filter(call => call.url === '/api/cloud-targets').length;
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => expect(api.checks()).toBe(1));
    expect(api.enables).toEqual(['serviceusage.googleapis.com', 'run.googleapis.com', 'sqladmin.googleapis.com', 'secretmanager.googleapis.com']);
    const lines = screen.getByTestId('setup-apis').textContent!;
    expect(lines).toContain('Service Usage turned on');
    expect(lines).toContain('Cloud Resource Manager was already on');
    expect(lines).toContain('Cloud Storage was already on');
    expect(lines).toContain('Secret Manager turned on');
    // The card is read again once the check started.
    await waitFor(() => expect(api.calls.filter(call => call.url === '/api/cloud-targets').length).toBeGreaterThan(listReads));
  });

  it('Google wants its terms first: the card shows the terms step with a link for the signed-in account, and tries again on return', async () => {
    let accepted = false;
    const api = stubCard({
      notes: [SUMMARY, API_OFF_NOTES['run.googleapis.com']],
      on: new Set(ALL.filter(name => name !== 'run.googleapis.com')),
      refuse: serviceName => (accepted ? null : Response.json({
        error: "Google Cloud needs you to accept its terms once before APIs can be turned on.", code: 'terms_not_accepted',
        details: { serviceName, projectId: 'acme-prod', termsUrl: TERMS, tosId: 'cloud' },
      }, { status: 400 })),
    });
    renderCard('new.user@example.com');
    const button = await screen.findByRole('button', { name: 'Turn on the APIs Soldeck needs' });
    await act(async () => { fireEvent.click(button); });
    const terms = await screen.findByTestId('needed-apis-terms');
    expect(within(terms).getByText("Accept Google Cloud's terms")).toBeTruthy();
    const link = within(terms).getByRole('link', { name: /Open Google's terms page/ });
    expect(link.getAttribute('href')).toBe(`${TERMS}?authuser=new.user%40example.com`);
    expect(within(terms).getByTestId('google-account-note').textContent).toMatch(/^Make sure Google shows you signed in as \S+ on that page\.$/);
    expect(api.checks()).toBe(0);

    accepted = true;
    fireEvent.click(link);
    await act(async () => {
      window.dispatchEvent(new Event('focus'));
      document.dispatchEvent(new Event('visibilitychange'));
    });
    await waitFor(() => expect(api.checks()).toBe(1));
    // Asked once before the terms and once after: focus and visibility on the way back are one retry.
    expect(api.enables).toEqual(['run.googleapis.com', 'run.googleapis.com']);
    expect(screen.queryByTestId('needed-apis-terms')).toBeNull();
  });
  it('billing refused: the run\'s lines and "waits for billing" stay through the check it starts, and the button is offered again', async () => {
    const api = stubCard({
      notes: [SUMMARY, API_OFF_NOTES['storage.googleapis.com'], API_OFF_NOTES['run.googleapis.com']],
      on: new Set(ALL.filter(name => !['storage.googleapis.com', 'run.googleapis.com'].includes(name))),
      refuse: serviceName => (serviceName === 'run.googleapis.com' ? billingRefusal(serviceName) : null),
    });
    renderCard();
    const button = await screen.findByRole('button', { name: BUTTON });
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => expect(api.checks()).toBe(1));
    expect(api.enables).toEqual(['storage.googleapis.com', 'run.googleapis.com']);
    // The check is running: the card's notes are gone, the run's outcome is not.
    await waitFor(() => expect(screen.getByText('Checking…')).toBeTruthy());
    expect(screen.getByTestId('setup-billing-wait').textContent).toContain('Cloud Run turns on once the project has billing.');
    // The check ended: the new notes, the run's outcome still there, the button offered for what is still off.
    await waitFor(() => expect(screen.getByText('Connected')).toBeTruthy(), checkEnded);
    expect(screen.getByTestId('verification-problems').textContent).toBe(API_OFF_NOTES['run.googleapis.com']);
    expect(screen.getByTestId('setup-billing-wait').textContent).toContain('Cloud Run turns on once the project has billing.');
    expect(screen.getByRole('link', { name: 'Open Cost & Billing' })).toBeTruthy();
    expect(screen.getByTestId('setup-apis').textContent).toContain('Cloud Storage turned on');
    expect(screen.getByTestId('needed-apis-line').textContent).toBe('This turns on Cloud Run in this project.');
    expect(screen.getByRole('button', { name: BUTTON })).toBeTruthy();
    expect(api.checks()).toBe(1);
  });

  it('nothing turned on (all wait for billing): no check runs, the outcome stays and the button stays', async () => {
    const api = stubCard({
      notes: [SUMMARY, API_OFF_NOTES['run.googleapis.com'], API_OFF_NOTES['sqladmin.googleapis.com']],
      on: new Set(ALL.filter(name => !['run.googleapis.com', 'sqladmin.googleapis.com'].includes(name))),
      refuse: billingRefusal,
    });
    renderCard();
    const button = await screen.findByRole('button', { name: BUTTON });
    await act(async () => { fireEvent.click(button); });
    expect((await screen.findByTestId('setup-billing-wait')).textContent).toContain('Cloud Run and Cloud SQL turn on once the project has billing.');
    await act(async () => { await new Promise(resolve => setTimeout(resolve, 50)); });
    expect(api.checks()).toBe(0);
    expect(screen.getByRole('button', { name: BUTTON })).toBeTruthy();
  });

  it('"Check again" waits while APIs are being turned on; the first read shows "Checking which APIs are on…"', async () => {
    let releaseList!: () => void;
    let releaseEnable!: () => void;
    const listed = new Promise<void>(resolve => { releaseList = resolve; });
    const enabled = new Promise<void>(resolve => { releaseEnable = resolve; });
    const api = stubCard({
      notes: [SUMMARY, API_OFF_NOTES['run.googleapis.com']],
      on: new Set(ALL.filter(name => name !== 'run.googleapis.com')),
      hold: url => (url.endsWith('/apis') ? listed : url.endsWith('/apis/enable') ? enabled : undefined),
    });
    renderCard();
    const button = await screen.findByRole('button', { name: BUTTON });
    await act(async () => { fireEvent.click(button); });
    const busy = screen.getByRole<HTMLButtonElement>('button', { name: 'Checking which APIs are on…' });
    expect(busy.disabled).toBe(true);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Check again' }).disabled).toBe(true);
    await act(async () => { releaseList(); });
    await waitFor(() => expect(api.calls.filter(call => call.url.endsWith('/apis/enable')).map(call => call.body)).toEqual([{ serviceName: 'run.googleapis.com' }]));
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Turning on APIs…' }).disabled).toBe(true);
    const checkAgain = screen.getByRole<HTMLButtonElement>('button', { name: 'Check again' });
    expect(checkAgain.disabled).toBe(true);
    fireEvent.click(checkAgain);
    expect(api.checks()).toBe(0);
    await act(async () => { releaseEnable(); });
    await waitFor(() => expect(api.checks()).toBe(1));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Check again' }).disabled).toBe(false), checkEnded);
    expect(screen.queryByTestId('turn-on-needed-apis')).toBeNull();
  });

  it('asks only for the APIs the sentence named, even when the live list shows more off; the next check offers the rest', async () => {
    const api = stubCard({
      notes: [SUMMARY, API_OFF_NOTES['run.googleapis.com']],
      on: new Set(ALL.filter(name => !['run.googleapis.com', 'sqladmin.googleapis.com'].includes(name))),
    });
    renderCard();
    expect((await screen.findByTestId('needed-apis-line')).textContent).toBe('This turns on Cloud Run in this project.');
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: BUTTON })); });
    await waitFor(() => expect(api.checks()).toBe(1));
    expect(api.enables).toEqual(['run.googleapis.com']);
    await waitFor(() => expect(screen.getByTestId('needed-apis-line').textContent).toBe('This turns on Cloud SQL in this project.'), checkEnded);
    expect(api.enables).toEqual(['run.googleapis.com']);
  });

  it('a list that cannot be read is not "turn them all on": only what the sentence named is asked', async () => {
    const api = stubCard({ notes: [SUMMARY, API_OFF_NOTES['secretmanager.googleapis.com']], on: new Set(ALL.filter(name => name !== 'secretmanager.googleapis.com')), listFails: true });
    renderCard();
    const button = await screen.findByRole('button', { name: BUTTON });
    await act(async () => { fireEvent.click(button); });
    await waitFor(() => expect(api.checks()).toBe(1));
    expect(api.enables).toEqual(['secretmanager.googleapis.com']);
  });

  it('Service Usage turned on but the list still not given: it stops there and says so, instead of asking for every API', async () => {
    const api = stubCard({ notes: [SUMMARY, API_OFF_NOTES['serviceusage.googleapis.com']], on: new Set(), listFails: true });
    renderCard();
    expect((await screen.findByTestId('needed-apis-line')).textContent).toMatch(/^This turns on Service Usage first/);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: BUTTON })); });
    expect((await screen.findByTestId('setup-apis-list-unread')).textContent).toMatch(/^Service Usage is on, but Google did not say yet/);
    expect(api.enables).toEqual(['serviceusage.googleapis.com']);
    expect(screen.getByTestId('setup-apis').textContent).toBe('Service Usage turned on');
    await waitFor(() => expect(api.checks()).toBe(1));
  });

  it('after "needs your confirmation" the button is not offered again: the APIs tab is', async () => {
    const api = stubCard({
      notes: [SUMMARY, API_OFF_NOTES['run.googleapis.com'], API_OFF_NOTES['sqladmin.googleapis.com']],
      on: new Set(ALL.filter(name => !['run.googleapis.com', 'sqladmin.googleapis.com'].includes(name))),
      refuse: () => Response.json({ error: 'Confirm first.', code: 'confirmation_required' }, { status: 409 }),
    });
    renderCard();
    const button = await screen.findByRole('button', { name: BUTTON });
    await act(async () => { fireEvent.click(button); });
    expect(await screen.findByTestId('setup-apis-confirm')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Open the APIs tab' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: BUTTON })).toBeNull();
    expect(api.enables).toEqual(['run.googleapis.com']);
    expect(api.checks()).toBe(0);
  });

  it('Google did not say which APIs are on (not Service Usage off): no button to turn anything on, only Check again', async () => {
    const api = stubCard({ notes: [SUMMARY, `${APIS_UNREADABLE_NOTE} Google did not answer in time. Try again in a minute.`], on: new Set(ALL) });
    renderCard();
    const unreadable = await screen.findByTestId('needed-apis-unreadable');
    expect(unreadable.textContent).toContain('Google did not say which APIs are on in this project');
    expect(screen.queryByRole('button', { name: BUTTON })).toBeNull();
    await act(async () => { fireEvent.click(within(unreadable).getByRole('button', { name: 'Check again' })); });
    await waitFor(() => expect(api.checks()).toBe(1));
    expect(api.enables).toEqual([]);
    await waitFor(() => expect(screen.queryByTestId('needed-apis-unreadable')).toBeNull(), checkEnded);
  });
});
