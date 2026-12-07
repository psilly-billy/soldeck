// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  DetailSection,
  DetailSections,
  orderMenuItems,
  ResourceDetailLayout,
  useDetailRefresh,
  useDetailSection,
  type ResourceDetailLayoutProps,
} from '../apps/web/src/components/resource-detail/resource-detail-layout';
import {
  DETAIL_TAB_SPECS,
  detailTabs,
  resolveDetailTab,
} from '../apps/web/src/components/resource-detail/detail-tabs';
import { DetailEmptyState, DetailErrorState } from '../apps/web/src/components/resource-detail/detail-states';
import type { ManageableKind as ResourceKind } from '../apps/web/src/components/workspace/model';
import { isResourceDetailPath, resourceDetailHref } from '../apps/web/src/lib/workspace-urls';
import { makeStatus, STATUS_DEFINITIONS } from '../apps/web/src/lib/status';

afterEach(() => {
  cleanup();
  window.history.replaceState(null, '', '/');
});

const PROJECT = { id: '22222222-2222-4222-8222-222222222222', projectId: 'example-project' };
const ENVIRONMENT = { id: '33333333-3333-4333-8333-333333333333', name: 'staging' };

function tabLabels() {
  return within(screen.getByRole('tablist')).getAllByRole('tab').map(tab => tab.textContent);
}

describe('resourceDetailHref', () => {
  const id = '11111111-1111-4111-8111-111111111111';

  it('builds a page URL for every kind', () => {
    expect(resourceDetailHref({ kind: 'service', origin: 'managed', id })).toBe(`/services/managed/${id}`);
    expect(resourceDetailHref({ kind: 'job', origin: 'external', id })).toBe(`/jobs/external/${id}`);
    expect(resourceDetailHref({ kind: 'bucket', origin: 'managed', id })).toBe(`/buckets/managed/${id}`);
    expect(resourceDetailHref({ kind: 'database', origin: 'managed', id })).toBe(`/databases/managed/${id}`);
    expect(resourceDetailHref({ kind: 'secret', origin: 'external', id })).toBe(`/secrets/external/${id}`);
  });

  it('adds the tab, the action, and the context environment of a GCP-only resource', () => {
    expect(resourceDetailHref({ kind: 'database', origin: 'managed', id }, { tab: 'backups' }))
      .toBe(`/databases/managed/${id}?tab=backups`);
    expect(resourceDetailHref({ kind: 'database', origin: 'managed', id }, { tab: 'overview' }))
      .toBe(`/databases/managed/${id}`);
    expect(resourceDetailHref({ kind: 'job', origin: 'managed', id }, { action: 'run' }))
      .toBe(`/jobs/managed/${id}?action=run`);
    expect(resourceDetailHref({ kind: 'secret', origin: 'external', id }, { environmentId: ENVIRONMENT.id }))
      .toBe(`/secrets/external/${id}?env=${ENVIRONMENT.id}`);
    // A Managed resource has its own environment, so the context environment is left out.
    expect(resourceDetailHref({ kind: 'secret', origin: 'managed', id }, { environmentId: ENVIRONMENT.id }))
      .toBe(`/secrets/managed/${id}`);
  });

  it('recognises detail page paths', () => {
    expect(isResourceDetailPath(`/databases/managed/${id}`)).toBe(true);
    expect(isResourceDetailPath(`/secrets/external/${id}`)).toBe(true);
    expect(isResourceDetailPath('/activity')).toBe(false);
  });
});

const PRIMARY = { key: 'primary', label: 'Do the thing', onSelect: () => {} };

function layout(overrides: Partial<ResourceDetailLayoutProps> & Pick<ResourceDetailLayoutProps, 'kind'>) {
  return (
    <ResourceDetailLayout
      name="orders-db"
      origin="managed"
      project={PROJECT}
      environment={ENVIRONMENT}
      status={makeStatus('healthy')}
      primaryAction={PRIMARY}
      onRefresh={() => {}}
      overview={<p>Overview body</p>}
      {...overrides}
    />
  );
}

/** Content for every kind-specific tab of a kind, so each renders. */
function kindTabs(kind: ResourceKind) {
  return DETAIL_TAB_SPECS[kind].tabs.map(tab => ({ id: tab.id, content: <p>{tab.label} body</p> }));
}

const KINDS: ResourceKind[] = ['service', 'job', 'database', 'secret', 'bucket'];

describe('ResourceDetailLayout', () => {
  it('renders the breadcrumb, header and tab bar in the shared order', async () => {
    render(layout({
      kind: 'database',
      consoleUrl: 'https://console.cloud.google.com/sql/instances/orders-db',
      tabs: [
        { id: 'connections', content: <p>Connections body</p> },
        { id: 'backups', badge: 3, content: <p>Backups body</p> },
      ],
      observability: <p>Observability body</p>,
      settings: <p>Settings body</p>,
      dangerZone: <p>Delete this database</p>,
      initialTab: null,
    }));

    const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    expect(crumbs.getByRole('link', { name: 'Projects' }).getAttribute('href')).toBe('/');
    expect(crumbs.getByRole('link', { name: 'staging' }).getAttribute('href'))
      .toBe(`/projects/${PROJECT.id}/environments/${ENVIRONMENT.id}?tab=resources&kind=database`);
    expect(crumbs.getByText('orders-db').getAttribute('aria-current')).toBe('page');

    expect(screen.getByRole('heading', { level: 1, name: 'orders-db' })).toBeTruthy();
    const badge = screen.getByText('Healthy');
    expect(badge.getAttribute('data-status-state')).toBe('healthy');
    expect(badge.getAttribute('title')).toBe(STATUS_DEFINITIONS.healthy.explanation);
    expect(document.querySelector('[data-detail-environment]')?.textContent).toBe('Environment staging');

    expect(tabLabels()).toEqual(['Overview', 'Connections', 'Backups & restore3', 'Logs & Metrics', 'Settings']);
    expect(screen.getByText('Overview body')).toBeTruthy();

    // "GCP Console" lives in the ⋯ menu, not as a header button.
    expect(screen.queryByRole('link', { name: /GCP Console/ })).toBeNull();
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'More actions for orders-db' }));
    });
    const consoleItem = within(await screen.findByRole('menu')).getByRole('menuitem', { name: /GCP Console/ });
    expect(consoleItem.getAttribute('href')).toBe('https://console.cloud.google.com/sql/instances/orders-db');
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });

    fireEvent.click(screen.getByRole('tab', { name: 'Settings' }));
    expect(screen.getByText('Settings body')).toBeTruthy();
    const danger = screen.getByRole('heading', { name: 'Danger zone' }).closest('section')!;
    expect(within(danger).getByText('Delete this database')).toBeTruthy();
    // The danger zone is the last thing on the Settings tab.
    expect(screen.getByText('Settings body').compareDocumentPosition(danger) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();
  });

  it('leaves out the environment crumb and the Logs & Metrics tab when there is none', () => {
    render(layout({
      kind: 'secret',
      name: 'api-key',
      origin: 'external',
      environment: null,
      contextEnvironmentId: ENVIRONMENT.id,
      initialTab: 'settings',
    }));

    const crumbs = within(screen.getByRole('navigation', { name: 'Breadcrumb' }));
    expect(crumbs.queryByText('staging')).toBeNull();
    expect(crumbs.getByRole('link', { name: 'example-project' }).getAttribute('href'))
      .toBe(`/projects/${PROJECT.id}/environments/${ENVIRONMENT.id}?tab=resources&kind=secret`);
    expect(document.querySelector('[data-detail-environment]')?.textContent).toBe('No environment (exists only in GCP)');
    expect(tabLabels()).toEqual(['Overview', 'Versions', 'Settings']);
    // `initialTab` opened Settings, which says so (with the shared empty state) when there is nothing to configure.
    const empty = screen.getByText(/Soldeck has no settings for this Secret/).closest('[data-detail-state]');
    expect(empty?.getAttribute('data-detail-state')).toBe('empty');
    expect(screen.queryByRole('button', { name: /More actions/ })).toBeNull();
  });

  it('maps old tab ids, falls back to Overview, and keeps Settings usable while unavailable', () => {
    const base = {
      kind: 'service' as const,
      name: 'api',
      status: makeStatus('updating'),
      tabs: [{ id: 'deployments', content: <p>Deployments body</p> }],
      observability: <p>Observability body</p>,
      settings: <p>Settings body</p>,
    };
    const { rerender } = render(layout({ ...base, initialTab: 'logs' }));
    expect(screen.getByText('Observability body')).toBeTruthy();

    rerender(layout({ ...base, unavailable: <p>Not provisioned in GCP yet</p>, tab: 'nonsense' }));
    expect(screen.getByRole('tab', { name: 'Overview' }).getAttribute('aria-selected')).toBe('true');
    expect(screen.getByText('Not provisioned in GCP yet')).toBeTruthy();
    expect(screen.queryByText('Overview body')).toBeNull();
    expect(tabLabels()).toEqual(['Overview', 'Deployments', 'Logs & Metrics', 'Settings']);
    // Settings stays usable while the resource is unavailable in GCP.
    rerender(layout({ ...base, unavailable: <p>Not provisioned in GCP yet</p>, tab: 'settings' }));
    expect(screen.getByText('Settings body')).toBeTruthy();
  });

  it('rewrites an old ?tab= id in the URL to the current tab and section', () => {
    window.history.replaceState(null, '', `/databases/managed/x?tab=users`);
    render(layout({ kind: 'database', tabs: kindTabs('database'), observability: <p>Observability body</p> }));
    expect(screen.getByRole('tab', { name: 'Connections' }).getAttribute('aria-selected')).toBe('true');
    expect(window.location.search).toBe('?tab=connections&section=users');

    cleanup();
    window.history.replaceState(null, '', `/services/managed/x?tab=revisions&action=edit`);
    render(layout({ kind: 'service', tabs: kindTabs('service'), observability: <p>Observability body</p> }));
    expect(screen.getByRole('tab', { name: 'Deployments' }).getAttribute('aria-selected')).toBe('true');
    // The action deep link is left for the page to spend.
    expect(window.location.search).toBe('?tab=deployments&action=edit');
  });
});

describe('detail page contract (all five kinds)', () => {
  it.each(KINDS)('%s: one header with name, status, environment, one primary action, one Refresh and tabs in contract order', kind => {
    render(layout({
      kind,
      name: `${kind}-one`,
      consoleUrl: 'https://console.cloud.google.com/',
      menuItems: [{ key: 'edit', label: 'Edit configuration', onSelect: () => {} }],
      tabs: kindTabs(kind),
      observability: <p>Observability body</p>,
      settings: <p>Settings body</p>,
      autoRefresh: { on: false, onChange: () => {}, seconds: 30 },
    }));

    const header = screen.getByRole('banner');
    expect(within(header).getByRole('heading', { level: 1, name: `${kind}-one` })).toBeTruthy();
    expect(within(header).getByText('Healthy')).toBeTruthy();
    expect(header.querySelector('[data-detail-environment]')?.textContent).toBe('Environment staging');
    expect(document.querySelectorAll('[data-primary-action]')).toHaveLength(1);
    // Exactly one Refresh on the whole page, in the header.
    expect(screen.getAllByRole('button', { name: /^Refresh/ })).toHaveLength(1);
    expect(within(header).getByRole('button', { name: 'Refresh' })).toBeTruthy();
    expect(within(header).getAllByRole('switch', { name: 'Auto-refresh' })).toHaveLength(1);
    expect(within(header).getByRole('button', { name: `More actions for ${kind}-one` })).toBeTruthy();

    const labels = tabLabels();
    expect(labels).toEqual(detailTabs(kind).map(tab => tab.label));
    expect(labels[0]).toBe('Overview');
    expect(labels.at(-1)).toBe('Settings');
    if (DETAIL_TAB_SPECS[kind].observability) expect(labels.at(-2)).toBe('Logs & Metrics');
    else expect(labels).not.toContain('Logs & Metrics');
  });

  it('names the service tab "Deployments" and leaves Logs & Metrics off Secrets, Jobs and Buckets', () => {
    expect(detailTabs('service').map(tab => tab.label)).toEqual(['Overview', 'Deployments', 'Logs & Metrics', 'Settings']);
    expect(detailTabs('database').map(tab => tab.label))
      .toEqual(['Overview', 'Connections', 'Backups & restore', 'Logs & Metrics', 'Settings']);
    expect(detailTabs('secret').map(tab => tab.label)).toEqual(['Overview', 'Versions', 'Settings']);
    expect(detailTabs('job').map(tab => tab.label)).toEqual(['Overview', 'Executions', 'Schedule', 'Settings']);
    expect(detailTabs('bucket').map(tab => tab.label)).toEqual(['Overview', 'Settings']);
  });

  it('the header Refresh calls the page and bumps the refresh key every panel reads', () => {
    const onRefresh = vi.fn();
    const seen: number[] = [];
    function Panel() {
      const { refreshKey, inDetailPage } = useDetailRefresh();
      seen.push(refreshKey);
      return <p>{inDetailPage ? `panel ${refreshKey}` : 'outside'}</p>;
    }
    render(layout({ kind: 'bucket', onRefresh, overview: <Panel /> }));
    expect(screen.getByText('panel 0')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    expect(onRefresh).toHaveBeenCalledTimes(1);
    expect(screen.getByText('panel 1')).toBeTruthy();
  });

  it('a blocked primary action is disabled and says why; a busy Refresh is disabled', () => {
    render(layout({
      kind: 'job',
      primaryAction: { ...PRIMARY, label: 'Run job', disabled: true, reason: 'Viewers cannot run jobs.' },
      refreshing: true,
    }));
    const primary = screen.getByRole<HTMLButtonElement>('button', { name: 'Run job' });
    expect(primary.disabled).toBe(true);
    expect(primary.getAttribute('aria-describedby')).toBeTruthy();
    expect(document.getElementById(primary.getAttribute('aria-describedby')!)?.textContent).toBe('Viewers cannot run jobs.');
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Refreshing…' }).disabled).toBe(true);
  });

  it('orders the ⋯ menu: ordinary items, then GCP Console, then destructive items after a separator', () => {
    const items = orderMenuItems([
      { key: 'delete', label: 'Delete', destructive: true },
      { key: 'edit', label: 'Edit configuration' },
      { key: 'logs', label: 'Logs in GCP Console', href: 'https://x', external: true },
    ], 'https://console');
    expect(items.map(item => item.label)).toEqual(['Edit configuration', 'Logs in GCP Console', 'GCP Console', 'Delete']);
    expect(items.find(item => item.key === 'delete')?.separatorBefore).toBe(true);
    expect(orderMenuItems([], null)).toEqual([]);
    expect(orderMenuItems([], 'https://console').map(item => item.label)).toEqual(['GCP Console']);
  });
});

describe('resolveDetailTab', () => {
  it('keeps current ids and opens Overview for none', () => {
    expect(resolveDetailTab('service', null)).toEqual({ tab: 'overview', rewritten: false });
    expect(resolveDetailTab('service', 'deployments')).toEqual({ tab: 'deployments', rewritten: false });
    expect(resolveDetailTab('database', 'connections', 'users')).toEqual({ tab: 'connections', section: 'users', rewritten: false });
  });

  it('maps every old id to its new tab and section', () => {
    expect(resolveDetailTab('service', 'revisions')).toEqual({ tab: 'deployments', rewritten: true });
    expect(resolveDetailTab('service', 'logs')).toEqual({ tab: 'observability', rewritten: true });
    expect(resolveDetailTab('service', 'metrics')).toEqual({ tab: 'observability', rewritten: true });
    for (const section of ['connect', 'users', 'databases', 'replicas', 'migrations']) {
      expect(resolveDetailTab('database', section)).toEqual({ tab: 'connections', section, rewritten: true });
    }
    expect(resolveDetailTab('database', 'backups')).toEqual({ tab: 'backups', rewritten: false });
    expect(resolveDetailTab('database', 'transfer')).toEqual({ tab: 'backups', section: 'transfer', rewritten: true });
    expect(resolveDetailTab('database', 'import')).toEqual({ tab: 'backups', section: 'transfer', rewritten: true });
    expect(resolveDetailTab('database', 'logs')).toEqual({ tab: 'observability', rewritten: true });
    expect(resolveDetailTab('secret', 'observability')).toEqual({ tab: 'versions', rewritten: true });
    expect(resolveDetailTab('secret', 'logs')).toEqual({ tab: 'versions', rewritten: true });
    expect(resolveDetailTab('job', 'logs')).toEqual({ tab: 'executions', rewritten: true });
    // An explicit section wins over the alias's section.
    expect(resolveDetailTab('database', 'users', 'replicas')).toEqual({ tab: 'connections', section: 'replicas', rewritten: true });
  });

  it('opens Overview for unknown ids and for tabs another kind has', () => {
    expect(resolveDetailTab('bucket', 'nonsense')).toEqual({ tab: 'overview', rewritten: true });
    expect(resolveDetailTab('bucket', 'observability')).toEqual({ tab: 'overview', rewritten: true });
    expect(resolveDetailTab('secret', 'deployments')).toEqual({ tab: 'overview', rewritten: true });
  });
});

describe('grouped tab sections', () => {
  it('lists the sections with aria-current on the one the URL names and moves it on click', () => {
    window.history.replaceState(null, '', '/databases/managed/x?tab=transfer');
    function Probe() {
      return <p>section={useDetailSection().section ?? 'none'}</p>;
    }
    render(layout({
      kind: 'database',
      initialTab: 'transfer',
      tabs: [{
        id: 'backups',
        content: (
          <DetailSections label="Backups & restore sections" sections={[{ id: 'backups', label: 'Backups' }, { id: 'transfer', label: 'Import / Export' }]}>
            <DetailSection id="backups" title="Backups"><Probe /></DetailSection>
            <DetailSection id="transfer" title="Import / Export"><p>Transfer body</p></DetailSection>
          </DetailSections>
        ),
      }],
    }));
    expect(screen.getByRole('tab', { name: 'Backups & restore' }).getAttribute('aria-selected')).toBe('true');
    const nav = screen.getByRole('navigation', { name: 'Backups & restore sections' });
    expect(within(nav).getByRole('link', { name: 'Import / Export' }).getAttribute('aria-current')).toBe('true');
    expect(within(nav).getByRole('link', { name: 'Backups' }).getAttribute('aria-current')).toBeNull();
    expect(screen.getByRole('heading', { level: 2, name: 'Import / Export' })).toBeTruthy();
    expect(screen.getByText('section=transfer')).toBeTruthy();

    fireEvent.click(within(nav).getByRole('link', { name: 'Backups' }));
    expect(screen.getByText('section=backups')).toBeTruthy();
    expect(new URLSearchParams(window.location.search).get('section')).toBe('backups');
  });
});

describe('shared detail states', () => {
  it('the empty state shows the message, cause and at most one action', () => {
    const onSelect = vi.fn();
    render(<DetailEmptyState title="No deployments yet" cause="Deploy to create the first one." action={{ label: 'Deploy', onSelect }} />);
    const empty = screen.getByText('No deployments yet').closest('[data-detail-state]')!;
    expect(empty.getAttribute('data-detail-state')).toBe('empty');
    expect(within(empty as HTMLElement).getByText('Deploy to create the first one.')).toBeTruthy();
    fireEvent.click(within(empty as HTMLElement).getByRole('button', { name: 'Deploy' }));
    expect(onSelect).toHaveBeenCalled();
  });

  it('the error state is an alert with the cause and one "Try again"', () => {
    const onRetry = vi.fn();
    const { rerender } = render(<DetailErrorState title="Could not load logs" cause="Permission denied" onRetry={onRetry} />);
    const alert = screen.getByRole('alert');
    expect(alert.getAttribute('data-detail-state')).toBe('error');
    expect(within(alert).getByText('Permission denied')).toBeTruthy();
    fireEvent.click(within(alert).getByRole('button', { name: 'Try again' }));
    expect(onRetry).toHaveBeenCalledTimes(1);
    rerender(<DetailErrorState title="Could not load logs" onRetry={onRetry} retrying />);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Trying again…' }).disabled).toBe(true);
  });
});
