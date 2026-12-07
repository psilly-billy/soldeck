// @vitest-environment jsdom
/**
 * Activity rows and the inspector show a link whose page is gone (flagged by the server) as
 * plain text with "(removed)", never as a link that 404s. Covers the org page, the timeline used
 * by the environment Activity tab, and the inspector Recent activity opens.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditLogEntry, AuditLogFilterOptions } from '../packages/core/src/audit-log';
import {
  activityEventFromEntries, activityMissingTargets, type ActivityEvent, type ActivityMissingTargetLists, type ActivityPage,
} from '../apps/web/src/lib/activity';
import { operationView, deploymentView } from '../apps/web/src/lib/inspector-model';

const { useWorkspaceMock } = vi.hoisted(() => ({ useWorkspaceMock: vi.fn() }));
vi.mock('@/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));

import { OrgActivity } from '../apps/web/src/components/activity/org-activity';
import { ActivityTimeline } from '../apps/web/src/components/activity/activity-timeline';
import { resetInspectorForTests } from '../apps/web/src/components/activity/use-inspector';

const SERVICE = '00000000-0000-4000-8000-00000000c0de';

beforeEach(() => {
  resetInspectorForTests();
  window.history.replaceState(null, '', '/activity');
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

const base: AuditLogEntry = {
  id: '40',
  organizationId: 'org-1',
  applicationId: 'app-1',
  applicationName: 'Alpha',
  environmentId: 'env-1',
  environmentName: 'default',
  cloudTargetId: 'ct-1',
  cloudTargetName: 'Alpha Prod',
  cloudTargetProjectId: 'alpha-prod',
  actor: 'admin@example.com',
  action: 'managed_service_upsert',
  outcome: 'succeeded',
  details: { resourceType: 'service', managedResourceId: SERVICE, resourceName: 'web', origin: 'managed' },
  occurredAt: '2026-12-03T10:00:00.000Z',
};

const gone: ActivityMissingTargetLists = {
  projects: { 'ct-gone': 'disconnected' }, environments: [], deployments: [], operations: [],
  resources: [`service:managed:${SERVICE}`, `*:managed:${SERVICE}`],
};

function event(entry: AuditLogEntry): ActivityEvent {
  return activityEventFromEntries([entry], { missing: activityMissingTargets(gone) });
}

const filterOptions: AuditLogFilterOptions = {
  actions: ['managed_service_upsert'], outcomes: ['succeeded'], applications: [], environments: [], cloudTargets: [],
};

describe('links to removed pages', () => {
  it('shows a removed resource as plain text on an org row and in the inspector', async () => {
    const removed = event(base);
    expect(removed).toMatchObject({ resourceHref: null, resourceRemoved: true });
    const initialPage: ActivityPage = { events: [removed], nextCursor: null };
    vi.stubGlobal('fetch', vi.fn(async (url: string) => Response.json(String(url).includes('/api/audit-log/') ? base : initialPage)));
    render(<OrgActivity filterOptions={filterOptions} initialPage={initialPage} />);

    const row = document.querySelector(`[data-event-id="${removed.id}"]`) as HTMLElement;
    expect(within(row).getByText('web (removed)')).toBeTruthy();
    expect(within(row).queryByRole('link', { name: /Open/ })).toBeNull();
    // The environment still exists, so its link stays.
    expect(within(row).getByRole('link', { name: 'alpha-prod / default' }).getAttribute('href')).toBe('/projects/ct-1/environments/env-1');

    await act(async () => { fireEvent.click(within(row).getByRole('button')); });
    const dialog = screen.getByRole('dialog');
    expect(within(dialog).getByText('web (removed)')).toBeTruthy();
    expect(within(dialog).getByText('Resource: web (removed)')).toBeTruthy();
    for (const link of within(dialog).queryAllByRole('link')) {
      expect(link.getAttribute('href')).not.toContain(SERVICE);
    }
  });

  it('shows a disconnected project with nothing left as text, with no <a>', () => {
    const lonely = event({
      ...base, id: '41', environmentId: null, environmentName: null, cloudTargetId: 'ct-gone', cloudTargetProjectId: 'gone-project',
      action: 'gcp_api_enable', details: { serviceName: 'run.googleapis.com' },
    });
    expect(lonely).toMatchObject({ href: null, hrefRemoved: 'disconnected', resourceHref: null });
    render(<OrgActivity filterOptions={filterOptions} initialPage={{ events: [lonely], nextCursor: null }} />);
    const row = document.querySelector(`[data-event-id="${lonely.id}"]`) as HTMLElement;
    expect(within(row).getByText('gone-project (disconnected)')).toBeTruthy();
    expect(row.querySelector('a')).toBeNull();
  });

  it('renders no <a> for a removed resource in the timeline the environment Activity tab uses', () => {
    const removed = event(base);
    render(
      <ActivityTimeline
        scope="project" events={[removed]} category="all" onCategoryChange={() => {}}
        raw={false} onRawChange={() => {}} onSelect={() => {}}
      />,
    );
    const row = document.querySelector(`[data-event-id="${removed.id}"]`) as HTMLElement;
    expect(row.querySelector('a')).toBeNull();
    expect(within(row).getByText('web (removed)')).toBeTruthy();
  });

  it('marks removed resources in the Operation and Deployment inspector views', () => {
    const operation = operationView({
      id: 'op-1', organizationId: 'org-1', operationType: 'db_restore', ownership: 'managed', resourceId: 'db-1',
      resourceName: 'orders-db', cloudTargetId: 'ct-1', applicationId: 'app-1', environmentId: 'env-1', targetEnvironmentName: 'prod',
      status: 'succeeded', previewSummary: null, parameters: {}, logs: [], exitCode: 0, result: null, errorMessage: null,
      confirmedAt: null, createdAt: '2026-12-03T10:00:00.000Z', completedAt: null,
    } as never, { removedTargets: ['resource:database:managed:db-1'] });
    expect(operation.links[0]).toEqual({ label: 'orders-db', href: '', removed: 'removed' });

    const deployment = deploymentView({
      id: 'dep-1', environmentId: 'env-1', managedResourceId: SERVICE, status: 'succeeded', commitSha: 'fe0822bcafe',
    } as never, { resource: { name: 'web', kind: 'service' }, removedTargets: [`resource:*:managed:${SERVICE}`] });
    expect(deployment.links[0]).toEqual({ label: 'web', href: '', removed: 'removed' });
  });
});

describe('Activity filters and intro', () => {
  it('lists a request and its result as one Action option and has one intro (N16, N17)', () => {
    const options: AuditLogFilterOptions = {
      ...filterOptions,
      actions: ['discovery_requested', 'discovered', 'cloud_audit_requested', 'cloud_audit_completed', 'gcp_api_disable', 'gcp_api_disable_requested'],
    };
    render(<OrgActivity filterOptions={options} initialPage={{ events: [], nextCursor: null }} />);
    const select = screen.getByLabelText('Action') as HTMLSelectElement;
    const labels = [...select.options].map(option => option.textContent);
    expect(labels.filter(label => label === 'Sync project')).toHaveLength(1);
    expect(labels).not.toContain('Request project sync');
    expect(labels).not.toContain('Request cost scan');
    expect(labels).not.toContain('GCP API disable requested');
    expect(labels).toEqual(expect.arrayContaining(['Run cost scan', 'Disable API']));
    expect(screen.queryByText(/across every project/)).toBeNull();
  });
});
