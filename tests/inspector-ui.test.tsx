// @vitest-environment jsdom
/**
 * The one inspector inside a workspace: Deployments tab History rows stay compact and open the
 * Deployment through `?inspect=deployment:{id}`; the inspector reopens from the URL on any tab;
 * malformed ids never reach the API; and the Deployment actions are gated only by the Google
 * account's own GCP permissions.
 */
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Deployment } from '../packages/core/src';

let workspace: Record<string, unknown> = {};
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: () => workspace }));
vi.mock('@/components/workspace/workspace-context', () => ({ useWorkspace: () => workspace }));

import { resetInspectorForTests } from '../apps/web/src/components/activity/use-inspector';
import { resetServingRevisionsForTests } from '../apps/web/src/components/workspace/use-serving-revisions';
import { DeploymentsTab } from '../apps/web/src/components/workspace/deployments-tab';
import { DeploymentDiagnosticsPanel } from '../apps/web/src/components/workspace/deployment-diagnostics';
import { WorkspaceInspector } from '../apps/web/src/components/workspace/workspace-inspector';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { accessAnswer, allBut, deniedReason } from './project-access-fixtures';
import type { ReactNode } from 'react';

const CT = '11111111-1111-4111-8111-111111111111';
const ENV = '22222222-2222-4222-8222-222222222222';
const DEP = '44444444-4444-4444-8444-444444444444';
const SVC = '55555555-5555-4555-8555-555555555555';

function deployment(overrides: Partial<Deployment> = {}): Deployment {
  return {
    id: DEP, organizationId: 'org', environmentId: ENV, managedResourceId: SVC, sourceType: 'git_cloud_build', commitSha: 'abcdef1234567',
    actor: 'dev@example.com', status: 'succeeded', revisionName: 'web-00002', active: true, buildLogs: 'Step 1/3 FROM node',
    migrationLogs: '', rolloutLogs: 'Routing 100% to web-00002', errorMessage: null, createdAt: '2026-12-03T10:00:00.000Z',
    completedAt: '2026-12-03T10:04:00.000Z', mode: 'automatic', rolloutOutcome: 'promoted', ...overrides,
  };
}

function setWorkspace(overrides: Record<string, unknown> = {}) {
  workspace = {
    ready: true, deployments: [deployment()], deploymentSources: [], deploymentProtectionNames: {}, liveItems: [],
    environment: { id: ENV, name: 'staging', protectionTier: 'standard' }, target: { id: CT, projectId: 'alpha-prod' },
    protectedEnvironment: false,
    managed: [{ id: SVC, resourceType: 'service', name: 'web', status: 'healthy', spec: {} }],
    resourceName: (id: string) => (id === SVC ? { name: 'web', kind: 'service' } : undefined),
    refresh: vi.fn(async () => undefined), notify: vi.fn(),
    ...overrides,
  };
}

function stubFetch(record: Deployment | Response) {
  const urls: string[] = [];
  const fetchMock = vi.fn(async (input: string | URL) => {
    const url = String(input);
    urls.push(url);
    if (url.endsWith('/access')) return Response.json(accessAnswer({ cloudTargetId: CT, granted }));
    if (url.startsWith('/api/deployments/')) return record instanceof Response ? record : Response.json(record);
    return Response.json({});
  });
  vi.stubGlobal('fetch', fetchMock);
  return urls;
}

beforeEach(() => {
  resetInspectorForTests();
  resetServingRevisionsForTests();
  window.history.replaceState(null, '', `/projects/${CT}/environments/${ENV}?tab=deployments`);
  setWorkspace();
});

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  granted = undefined;
  vi.unstubAllGlobals();
});

/** What the signed-in Google account may do (every checked permission unless set). */
let granted: string[] | undefined;

function withAccess(children: ReactNode) {
  return <ProjectAccessProvider cloudTargetId={CT} project="Alpha">{children}</ProjectAccessProvider>;
}

describe('Deployments tab History → inspector', () => {
  it('keeps rows compact and opens the Deployment through ?inspect=, keeping the tab', async () => {
    const urls = stubFetch(deployment());
    render(<><DeploymentsTab /><WorkspaceInspector /></>);
    const history = screen.getByRole('region', { name: 'History' });
    // No inline logs or actions in the row.
    expect(within(history).queryByText('Step 1/3 FROM node')).toBeNull();
    expect(within(history).queryByRole('button', { name: /rollback/i })).toBeNull();

    await act(async () => { fireEvent.click(within(history).getByRole('button', { name: 'Open deployment of web abcdef1' })); });
    expect(window.location.search).toBe(`?tab=deployments&inspect=deployment:${DEP}`);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('heading', { name: 'Deploy web from commit abcdef1' });
    expect(urls).toContain(`/api/deployments/${DEP}`);
    expect(within(dialog).getByText('dev@example.com')).toBeTruthy();
    expect(within(dialog).getByText('Live').closest('[data-status-state]')?.getAttribute('data-status-state')).toBe('live');
    // Logs sit in the collapsed Technical details, with the provider output loaders.
    const technical = within(dialog).getByTestId('inspector-technical');
    expect(technical.hasAttribute('open')).toBe(false);
    expect(within(technical).getByText('Step 1/3 FROM node')).toBeTruthy();
    expect(within(technical).getByRole('button', { name: 'Load Cloud Build output' })).toBeTruthy();
    // Operators keep the rollback review.
    expect(within(dialog).getByRole('button', { name: 'Review rollback to this revision' })).toBeTruthy();
    expect(within(dialog).getByRole('link', { name: /Open web/ }).getAttribute('href')).toBe(`/services/managed/${SVC}`);

    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    await waitFor(() => expect(window.location.search).toBe('?tab=deployments'));
  });

  it('reopens from a shared link on any tab, and shows rollback only disabled, with the exact reason, when the account lacks the permission', async () => {
    window.history.replaceState(null, '', `/projects/${CT}/environments/${ENV}?tab=overview&inspect=deployment:${DEP}`);
    granted = allBut('run.services.update');
    stubFetch(deployment());
    render(withAccess(<WorkspaceInspector />));
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('heading', { name: 'Deploy web from commit abcdef1' });
    // The control stays visible but disabled, and says why.
    const rollback = within(dialog).getByRole('button', { name: /roll back|rollback/i });
    await waitFor(() => expect(rollback.closest('[data-gated]')?.getAttribute('title')).toBe(deniedReason('run.services.update', 'Alpha')));
    expect(rollback.getAttribute('aria-disabled')).toBe('true');
  });

  it('shows a protected staged Deployment as staged, not serving, with the way to promote it', async () => {
    window.history.replaceState(null, '', `/projects/${CT}/environments/${ENV}?tab=deployments&inspect=deployment:${DEP}`);
    stubFetch(deployment({ mode: 'candidate', rolloutOutcome: 'staged', rolloutReason: 'protected_environment', active: false }));
    setWorkspace({ protectedEnvironment: true, environment: { id: ENV, name: 'production', protectionTier: 'protected' } });
    render(<WorkspaceInspector />);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(/staged at 0% traffic\. Protected environments deploy without traffic/);
    expect(within(dialog).getByText('Staged · not serving').closest('[data-status-state]')?.getAttribute('data-status-state')).toBe('staged');
    expect(within(dialog).queryByText('Needs attention')).toBeNull();
    expect(within(dialog).getByRole('link', { name: /Promote it on the Service page/ }).getAttribute('href'))
      .toBe(`/services/managed/${SVC}?tab=deployments`);
  });

  it('shows "not found" for a malformed id without calling the API, and for an unknown one', async () => {
    window.history.replaceState(null, '', `/projects/${CT}/environments/${ENV}?tab=deployments&inspect=deployment:../../secrets`);
    const urls = stubFetch(new Response(JSON.stringify({ error: 'Deployment not found.' }), { status: 404 }));
    render(<WorkspaceInspector />);
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).getByTestId('inspector-not-found').textContent).toMatch(/This deployment was not found/);
    expect(urls.some(url => url.startsWith('/api/deployments/'))).toBe(false);

    await act(async () => {
      window.history.replaceState(null, '', `/projects/${CT}/environments/${ENV}?tab=deployments&inspect=deployment:${DEP}`);
      window.dispatchEvent(new PopStateEvent('popstate'));
    });
    await within(await screen.findByRole('dialog')).findByTestId('inspector-not-found');
    expect(urls).toContain(`/api/deployments/${DEP}`);
  });
});

describe('Deployment actions keep their gates', () => {
  const stuck = deployment({ status: 'rolling_out', rolloutSubmitted: true, completedAt: null, active: false });

  it('offers rollout recovery in a protected environment (no Soldeck role)', async () => {
    window.history.replaceState(null, '', `/projects/${CT}/environments/${ENV}?inspect=deployment:${DEP}`);
    stubFetch(stuck);
    setWorkspace({ deploymentProtectionNames: { [SVC]: 'production' } });
    render(<WorkspaceInspector />);
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('heading', { name: 'Deploy web from commit abcdef1' });
    const recheck = await within(dialog).findByRole('button', { name: 'Recheck rollout' });
    expect(recheck.getAttribute('aria-disabled')).not.toBe('true');
    expect(recheck.closest('[data-gated]')).toBeNull();
    expect(dialog.textContent).not.toMatch(/administrator/i);
  });

  it('offers to recheck or end a deploy that waits to be tried again before anything reached Cloud Run', async () => {
    window.history.replaceState(null, '', `/projects/${CT}/environments/${ENV}?inspect=deployment:${DEP}`);
    stubFetch(deployment({ status: 'queued', rolloutSubmitted: false, completedAt: null, active: false,
      errorMessage: 'Artifact Registry did not answer while Soldeck looked for the Artifact Registry repository soldeck-ghcr. Try again in a minute.' }));
    setWorkspace({});
    render(<WorkspaceInspector />);
    const dialog = await screen.findByRole('dialog');
    expect(await within(dialog).findByRole('button', { name: 'Recheck rollout' })).toBeTruthy();
    expect(within(dialog).getByRole('button', { name: 'Mark rollout failed' })).toBeTruthy();
    expect(dialog.textContent).toContain('This deploy stopped on a problem Soldeck expects to clear, and Soldeck tries it again on its own.');
    expect(dialog.textContent).not.toContain('This rollout was sent to Cloud Run');
  });

  it('marks the rollout failed only after typing the environment name', async () => {
    window.history.replaceState(null, '', `/projects/${CT}/environments/${ENV}?inspect=deployment:${DEP}`);
    stubFetch(stuck);
    setWorkspace({ deploymentProtectionNames: { [SVC]: 'production' } });
    render(<WorkspaceInspector />);
    const dialog = await screen.findByRole('dialog');
    fireEvent.click(await within(dialog).findByRole('button', { name: 'Mark rollout failed' }));
    const confirm = within(dialog).getByRole<HTMLButtonElement>('button', { name: 'Confirm failure' });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(/Enter production to confirm/), { target: { value: 'staging' } });
    expect(confirm.disabled).toBe(true);
    fireEvent.change(within(dialog).getByLabelText(/Enter production to confirm/), { target: { value: 'production' } });
    expect(confirm.disabled).toBe(false);
  });
});

describe('Staged Deployments read Live once their revision serves traffic', () => {
  const OLD = '66666666-6666-4666-8666-666666666666';
  const staged = deployment({
    mode: 'candidate', rolloutOutcome: 'staged', rolloutReason: 'protected_environment', active: false, revisionName: 'web-00003',
    createdAt: '2026-12-03T12:00:00.000Z',
  });
  const automatic = deployment({ id: OLD, revisionName: 'web-00002', commitSha: '1111111aaaa', createdAt: '2026-12-02T10:00:00.000Z' });

  function stubTraffic(revision: string) {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      urls.push(url);
      if (url.endsWith('/access')) return Response.json(accessAnswer({ cloudTargetId: CT, granted }));
      if (url.startsWith(`/api/deployments/${DEP}`)) return Response.json(staged);
      if (url.includes('/observe?')) {
        return Response.json({ serviceOverview: { effectiveTraffic: [{ type: 'revision', revision, percent: 100 }], desiredTraffic: [] } });
      }
      return Response.json({});
    }));
    return urls;
  }

  it('shows a promoted staged Deployment as Live everywhere and the older one as Superseded', async () => {
    const urls = stubTraffic('web-00003');
    setWorkspace({ deployments: [staged, automatic], protectedEnvironment: true });
    render(<><DeploymentsTab /><WorkspaceInspector /></>);
    const history = screen.getByRole('region', { name: 'History' });
    const promotedRow = within(history).getByRole('button', { name: 'Open deployment of web abcdef1' });
    await waitFor(() => expect(within(promotedRow).getByText('Live')).toBeTruthy());
    expect(within(within(history).getByRole('button', { name: 'Open deployment of web 1111111' })).getByText('Superseded')).toBeTruthy();
    const sources = screen.getByRole('region', { name: 'Sources' });
    expect(within(sources).getByText('Live')).toBeTruthy();
    expect(within(sources).queryByRole('link', { name: 'Promote web' })).toBeNull();
    await act(async () => { fireEvent.click(promotedRow); });
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByText(/has since been promoted/);
    expect(within(dialog).getByText('Live').closest('[data-status-state]')?.getAttribute('data-status-state')).toBe('live');
    expect(within(dialog).queryByRole('link', { name: /Promote it/ })).toBeNull();
    // One traffic read, shared by the tab and the inspector, without logs.
    expect(urls.filter(url => url.includes('/observe?'))).toEqual([
      `/api/environments/${ENV}/observe?resourceId=${SVC}&includeLogs=false&revisionsPageSize=1`,
    ]);
  });

  it('keeps a staged Deployment that does not serve traffic staged, with Promote on its Source row', async () => {
    stubTraffic('web-00002');
    setWorkspace({ deployments: [staged, automatic], protectedEnvironment: true });
    render(<DeploymentsTab />);
    const history = screen.getByRole('region', { name: 'History' });
    await waitFor(() => expect(within(history).getByText('Staged · not serving')).toBeTruthy());
    expect(within(history).queryByText('Needs attention')).toBeNull();
    // The automatic Deployment still serves traffic, so it stays Live rather than Superseded.
    expect(within(within(history).getByRole('button', { name: 'Open deployment of web 1111111' })).getByText('Live')).toBeTruthy();
    const sources = screen.getByRole('region', { name: 'Sources' });
    expect(within(sources).getByText('Staged · not serving')).toBeTruthy();
    expect(within(sources).getByRole('link', { name: 'Promote web' }).getAttribute('href')).toBe(`/services/managed/${SVC}?tab=deployments`);
  });

  it('disables Promote with the exact permission sentence instead of hiding it', async () => {
    granted = allBut('run.services.update');
    stubTraffic('web-00002');
    setWorkspace({ deployments: [staged, automatic] });
    render(withAccess(<DeploymentsTab />));
    const promote = await within(screen.getByRole('region', { name: 'Sources' })).findByRole<HTMLButtonElement>('button', { name: 'Promote web' });
    await waitFor(() => expect(promote.closest('[data-gated]')?.getAttribute('title')).toBe(deniedReason('run.services.update', 'Alpha')));
    expect(promote.getAttribute('aria-disabled')).toBe('true');
  });

  it('keeps Promote enabled when Google could not be asked what the account can do', async () => {
    granted = [];
    stubTraffic('web-00002');
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) => {
      const url = String(input);
      if (url.endsWith('/access')) return Response.json(accessAnswer({ cloudTargetId: CT, granted: [], error: 'Google did not answer.' }));
      if (url.includes('/observe?')) {
        return Response.json({ serviceOverview: { effectiveTraffic: [{ type: 'revision', revision: 'web-00002', percent: 100 }], desiredTraffic: [] } });
      }
      return Response.json({});
    }));
    setWorkspace({ deployments: [staged, automatic] });
    render(withAccess(<DeploymentsTab />));
    // Enabled, Promote is the link to the Service page that holds the traffic review.
    const promote = await within(screen.getByRole('region', { name: 'Sources' })).findByRole('link', { name: 'Promote web' });
    expect(promote.getAttribute('href')).toBe(`/services/managed/${SVC}?tab=deployments`);
    expect(screen.queryByRole('button', { name: 'Promote web' })).toBeNull();
  });

  it('makes no traffic read when no staged Deployment is newer than the live one', async () => {
    const urls = stubTraffic('web-00002');
    setWorkspace({ deployments: [automatic] });
    render(<DeploymentsTab />);
    await screen.findAllByText('Live');
    expect(urls.some(url => url.includes('/observe'))).toBe(false);
  });
});

describe('Inspector history: Back closes it', () => {
  it('pushes one entry when it opens, replaces it when switching records, and Back closes it', async () => {
    const OTHER = '77777777-7777-4777-8777-777777777777';
    stubFetch(deployment());
    setWorkspace({ deployments: [deployment(), deployment({ id: OTHER, commitSha: '2222222bbbb', createdAt: '2026-12-02T10:00:00.000Z' })] });
    render(<><DeploymentsTab /><WorkspaceInspector /></>);
    const history = screen.getByRole('region', { name: 'History' });
    // Earlier tests leave forward entries; start from a fresh one so the length counts this test's entries.
    window.history.pushState(null, '', `/projects/${CT}/environments/${ENV}?tab=deployments`);
    const before = window.history.length;

    await act(async () => { fireEvent.click(within(history).getByRole('button', { name: 'Open deployment of web abcdef1' })); });
    expect(window.history.length).toBe(before + 1);
    expect(window.history.state).toMatchObject({ soldeckInspector: true });
    expect(window.location.search).toBe(`?tab=deployments&inspect=deployment:${DEP}`);
    await screen.findByRole('dialog');

    // Switching records while open replaces the entry: one Back still returns to the closed page.
    await act(async () => { fireEvent.click(within(history).getByRole('button', { name: 'Open deployment of web 2222222', hidden: true })); });
    expect(window.history.length).toBe(before + 1);
    expect(window.history.state).toMatchObject({ soldeckInspector: true });
    expect(window.location.search).toBe(`?tab=deployments&inspect=deployment:${OTHER}`);

    await act(async () => { window.history.back(); });
    await waitFor(() => expect(window.location.search).toBe('?tab=deployments'));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  it('opens a record chosen while the closing Back step is still pending, once that step lands', async () => {
    const OTHER = '77777777-7777-4777-8777-777777777777';
    stubFetch(deployment());
    setWorkspace({ deployments: [deployment(), deployment({ id: OTHER, commitSha: '2222222bbbb', createdAt: '2026-12-02T10:00:00.000Z' })] });
    render(<><DeploymentsTab /><WorkspaceInspector /></>);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open deployment of web abcdef1' })); });
    fireEvent.keyDown(await screen.findByRole('dialog'), { key: 'Escape' });
    fireEvent.click(screen.getByRole('button', { name: 'Open deployment of web 2222222', hidden: true }));
    await waitFor(() => expect(window.location.search).toBe(`?tab=deployments&inspect=deployment:${OTHER}`));
    expect(window.history.state).toMatchObject({ soldeckInspector: true });
    await screen.findByRole('dialog');
  });

  it('keeps Next.js router state on the pushed entry and marks it as the inspector entry', async () => {
    window.history.replaceState({ __NA: true, __PRIVATE_NEXTJS_INTERNALS_TREE: { tree: 'x' }, app: 1 }, '', `/projects/${CT}/environments/${ENV}?tab=deployments`);
    stubFetch(deployment());
    render(<><DeploymentsTab /><WorkspaceInspector /></>);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Open deployment of web abcdef1' })); });
    // The router's own keys are left for its patched pushState to copy, so it applies the new URL.
    expect(window.history.state).toEqual({ app: 1, soldeckInspector: true });
    const dialog = await screen.findByRole('dialog');
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(window.location.search).toBe('?tab=deployments'));
    expect(window.history.state).toMatchObject({ __NA: true, app: 1 });
  });

  it('closing an inspector opened from a shared link only strips the parameter and stays on the page', async () => {
    window.history.replaceState(null, '', `/projects/${CT}/environments/${ENV}?tab=overview&inspect=deployment:${DEP}`);
    stubFetch(deployment());
    const back = vi.spyOn(window.history, 'back');
    render(<WorkspaceInspector />);
    const dialog = await screen.findByRole('dialog');
    const before = window.history.length;
    fireEvent.keyDown(dialog, { key: 'Escape' });
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(back).not.toHaveBeenCalled();
    expect(window.location.pathname).toBe(`/projects/${CT}/environments/${ENV}`);
    expect(window.location.search).toBe('?tab=overview');
    expect(window.history.length).toBe(before);
    back.mockRestore();
  });
});

describe('DeploymentDiagnosticsPanel', () => {
  it('loads provider output on demand and leaves the other phase idle', async () => {
    const consoleUrl = 'https://console.cloud.google.com/cloud-build/builds/example?project=sandbox-project';
    const fetchMock = vi.fn().mockResolvedValue(Response.json({ status: 'no_data', entries: [], consoleUrl }));
    vi.stubGlobal('fetch', fetchMock);
    render(<DeploymentDiagnosticsPanel deploymentId="a-deployment" />);
    expect(fetchMock).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: 'Load Cloud Build output' }));
    expect((await screen.findByRole('link', { name: 'Open Cloud Build in Google Cloud' })).getAttribute('href')).toBe(consoleUrl);
    expect(screen.getByText(/Cloud Build may store its logs in Cloud Storage/)).toBeTruthy();
    expect(fetchMock).toHaveBeenCalledOnce();
    expect(fetchMock).toHaveBeenCalledWith('/api/deployments/a-deployment/diagnostics?phase=build', expect.anything());
    expect(screen.getByRole('button', { name: 'Load Migration Job output' })).toBeTruthy();
  });
});
