// @vitest-environment jsdom
/**
 * Who started an Operation, Deployment or Activity event: the label for each kind ("Started by
 * you", "Scheduled sync", "GitHub push by <login>", "System"), and where it shows: Activity
 * timeline rows, the inspector header, and the Deployments tab History.
 */
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { AuditLogEntry } from '../packages/core/src/audit-log';
import type { Deployment } from '../packages/core/src/deployments';
import type { OperationRecord } from '../packages/core/src/operations';
import {
  parseStartedBy, startedByDescription, startedByFromActor, startedByLabel, type StartedBy,
} from '../packages/core/src/started-by';

let workspace: Record<string, unknown> = {};
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: () => workspace }));
vi.mock('@/components/workspace/workspace-context', () => ({ useWorkspace: () => workspace }));

import { buildActivityEvents } from '../apps/web/src/lib/activity';
import { operationView } from '../apps/web/src/lib/inspector-model';
import { ActivityTimeline } from '../apps/web/src/components/activity/activity-timeline';
import { StartedByText, ViewerContext } from '../apps/web/src/components/started-by';
import { resetInspectorForTests } from '../apps/web/src/components/activity/use-inspector';
import { resetServingRevisionsForTests } from '../apps/web/src/components/workspace/use-serving-revisions';
import { DeploymentsTab } from '../apps/web/src/components/workspace/deployments-tab';
import { WorkspaceInspector } from '../apps/web/src/components/workspace/workspace-inspector';

const CT = '11111111-1111-4111-8111-111111111111';
const ENV = '22222222-2222-4222-8222-222222222222';
const DEP = '44444444-4444-4444-8444-444444444444';
const SVC = '55555555-5555-4555-8555-555555555555';

beforeEach(() => {
  resetInspectorForTests();
  resetServingRevisionsForTests();
  Element.prototype.scrollIntoView = vi.fn();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('started-by labels', () => {
  it('names each kind in one short phrase', () => {
    expect(startedByLabel({ kind: 'operator', name: 'local operator' }, 'local operator')).toBe('Started by you');
    expect(startedByLabel({ kind: 'operator', name: 'admin@example.com' }, 'local operator')).toBe('Started by admin@example.com');
    expect(startedByLabel({ kind: 'scheduled_sync', name: 'discovery scheduler' })).toBe('Scheduled sync');
    expect(startedByLabel({ kind: 'scheduled_sync', name: 'github-branch-poller', repository: 'acme/web', branch: 'main' }))
      .toBe('GitHub branch update');
    expect(startedByLabel({ kind: 'github_push', login: 'octocat', repository: 'acme/web' })).toBe('GitHub push by octocat');
    expect(startedByLabel({ kind: 'github_push' })).toBe('GitHub push');
    expect(startedByLabel({ kind: 'system', name: 'operations worker' })).toBe('System');
    expect(startedByLabel(null)).toBe('Unknown');
  });

  it('reads older Audit Log actors without inventing anyone', () => {
    expect(startedByFromActor('github:octocat')).toEqual({ kind: 'github_push', login: 'octocat' });
    expect(startedByFromActor('github')).toEqual({ kind: 'github_push' });
    expect(startedByFromActor('discovery scheduler')).toEqual({ kind: 'scheduled_sync', name: 'discovery scheduler' });
    // The discovery worker runs every sync, so on its own it does not mean a schedule started it.
    expect(startedByFromActor('discovery worker')).toEqual({ kind: 'system', name: 'discovery worker' });
    expect(startedByFromActor('github-branch-poller')).toEqual({ kind: 'scheduled_sync', name: 'github-branch-poller' });
    expect(startedByFromActor('structural worker')).toEqual({ kind: 'system', name: 'structural worker' });
    expect(startedByFromActor('operations reconciler')).toEqual({ kind: 'system', name: 'operations reconciler' });
    expect(startedByFromActor('local operator')).toEqual({ kind: 'operator', name: 'local operator' });
    expect(startedByFromActor('')).toBeNull();
  });

  it('rejects malformed stored values', () => {
    expect(parseStartedBy({ kind: 'admin', name: 'x' })).toBeNull();
    expect(parseStartedBy('operator')).toBeNull();
    expect(parseStartedBy({ kind: 'github_push', login: 7, repository: 'acme/web' })).toEqual({ kind: 'github_push', repository: 'acme/web' });
  });

  it('says "you" only for the signed-in operator, and nothing when unknown', () => {
    const operator: StartedBy = { kind: 'operator', name: 'dev@example.com' };
    const { container, rerender } = render(<ViewerContext.Provider value="dev@example.com"><StartedByText startedBy={operator} /></ViewerContext.Provider>);
    expect(container.textContent).toBe('Started by you');
    rerender(<ViewerContext.Provider value="other@example.com"><StartedByText startedBy={operator} /></ViewerContext.Provider>);
    expect(container.textContent).toContain('Started by ');
    fireEvent.click(screen.getByRole('button', { name: 'Hidden email address. Press Enter to show.' }));
    expect(screen.getByText('dev@example.com')).toBeTruthy();
    rerender(<StartedByText startedBy={null} />);
    expect(container.textContent).toBe('');
    rerender(<StartedByText startedBy={null} unknown="Unknown" />);
    expect(container.textContent).toBe('Unknown');
    rerender(<StartedByText startedBy={{ kind: 'github_push', login: 'octocat', repository: 'acme/web', branch: 'main' }} />);
    const pushNode = container.querySelector('[data-started-by="github_push"]') as HTMLElement;
    expect(pushNode.getAttribute('title')).toBe('Push to ••••/web @ main');
    fireEvent.click(within(pushNode).getByRole('button', { name: 'Hidden GitHub account. Press Enter to show.' }));
    expect(within(pushNode).getByText('octocat')).toBeTruthy();
  });

  it('labels a branch-poll deployment as a GitHub branch update with the repository and branch', () => {
    const polled: StartedBy = { kind: 'scheduled_sync', name: 'github-branch-poller', repository: 'acme/web', branch: 'main' };
    expect(startedByDescription(polled)).toBe('acme/web @ main');
    expect(startedByDescription({ kind: 'scheduled_sync', name: 'github-branch-poller' })).toBeNull();
    expect(startedByLabel(startedByFromActor('github-branch-poller'))).toBe('GitHub branch update');
    expect(startedByLabel(startedByFromActor('discovery scheduler'))).toBe('Scheduled sync');
    render(<StartedByText startedBy={polled} />);
    const label = screen.getByText('GitHub branch update');
    expect(label.getAttribute('title')).toBe('••••/web @ main');
    expect(label.getAttribute('data-started-by')).toBe('scheduled_sync');
  });
});

function entry(id: string, actor: string, action: string, details: Record<string, unknown>): AuditLogEntry {
  return {
    id, organizationId: 'org', applicationId: null, applicationName: null, environmentId: ENV, environmentName: 'staging',
    cloudTargetId: CT, cloudTargetName: 'Alpha', cloudTargetProjectId: 'alpha-prod', actor, action, outcome: 'queued',
    details, occurredAt: `2026-12-03T10:0${id}:00.000Z`,
  };
}

describe('Activity timeline', () => {
  it('shows who started each event', () => {
    const events = buildActivityEvents([
      entry('5', 'structural worker', 'custom_worker_action', {}),
      entry('4', 'discovery scheduler', 'discovery_requested', { discoveryId: 'sync-1' }),
      entry('3', 'github:octocat', 'deployment_requested', {
        deploymentId: 'dep-1', commitSha: 'a'.repeat(40),
        startedBy: { kind: 'github_push', login: 'octocat', repository: 'acme/web', branch: 'main' },
      }),
      entry('2', 'local operator', 'operation_requested', { operationId: 'op-1', operationType: 'job_run', resourceName: 'migrate' }),
      entry('1', 'admin@example.com', 'operation_requested', { operationId: 'op-2', operationType: 'db_backup', resourceName: 'db' }),
    ]);
    render(
      <ViewerContext.Provider value="local operator">
        <ActivityTimeline scope="project" events={events} category="all" onCategoryChange={() => {}} raw={false}
          onRawChange={() => {}} onSelect={() => {}} />
      </ViewerContext.Provider>,
    );
    const labels = [...document.querySelectorAll('[data-started-by]')].map(node => [
      node.getAttribute('data-started-by'),
      node.querySelector('[data-sensitive-state="hidden"]') ? `${node.firstChild?.textContent?.trim() ?? ''} [hidden]` : node.textContent,
    ]);
    expect(labels).toEqual([
      ['system', 'System'],
      ['scheduled_sync', 'Scheduled sync'],
      ['github_push', 'GitHub push by [hidden]'],
      ['operator', 'Started by you'],
      ['operator', 'Started by [hidden]'],
    ]);
  });
});

describe('Operation inspector', () => {
  const operation = {
    id: 'op-1', organizationId: 'org', operationType: 'db_backup', ownership: 'managed', resourceId: 'db-1', resourceName: 'orders',
    cloudTargetId: CT, applicationId: null, environmentId: ENV, targetEnvironmentName: 'staging', status: 'succeeded',
    previewSummary: null, parameters: {}, logs: [], exitCode: null, result: null, errorMessage: null, confirmedAt: null,
    createdAt: '2026-12-03T10:00:00.000Z', completedAt: '2026-12-03T10:01:00.000Z',
  } satisfies OperationRecord;

  it('prefers the stored initiator and falls back to the activity row', () => {
    expect(operationView({ ...operation, startedBy: { kind: 'operator', name: 'local operator' } },
      { startedBy: { kind: 'system' } }).startedBy).toEqual({ kind: 'operator', name: 'local operator' });
    expect(operationView({ ...operation, startedBy: null }, { startedBy: { kind: 'system' } }).startedBy).toEqual({ kind: 'system' });
    expect(operationView(operation).startedBy).toBeNull();
  });
});

describe('Deployments tab and inspector', () => {
  function deployment(overrides: Partial<Deployment> = {}): Deployment {
    return {
      id: DEP, organizationId: 'org', environmentId: ENV, managedResourceId: SVC, sourceType: 'git_cloud_build', commitSha: 'abcdef1234567',
      actor: 'github:octocat', status: 'succeeded', revisionName: 'web-00002', active: true, buildLogs: '', migrationLogs: '',
      rolloutLogs: '', errorMessage: null, createdAt: '2026-12-03T10:00:00.000Z', completedAt: '2026-12-03T10:04:00.000Z',
      mode: 'automatic', rolloutOutcome: 'promoted',
      startedBy: { kind: 'github_push', login: 'octocat', repository: 'acme/web', branch: 'main' }, ...overrides,
    };
  }

  beforeEach(() => {
    window.history.replaceState(null, '', `/projects/${CT}/environments/${ENV}?tab=deployments`);
    workspace = {
      ready: true, deployments: [deployment()], deploymentSources: [], deploymentProtectionNames: {}, liveItems: [],
      environment: { id: ENV, name: 'staging', protectionTier: 'standard' }, target: { id: CT, projectId: 'alpha-prod' },
      protectedEnvironment: false,
      managed: [{ id: SVC, resourceType: 'service', name: 'web', status: 'healthy', spec: {} }],
      resourceName: (id: string) => (id === SVC ? { name: 'web', kind: 'service' } : undefined),
      refresh: vi.fn(async () => undefined), notify: vi.fn(),
    };
  });

  it('shows who started a Deployment in History and in the inspector', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL) =>
      String(input).startsWith('/api/deployments/') ? Response.json(deployment()) : Response.json({})));
    render(<><DeploymentsTab /><WorkspaceInspector /></>);
    const history = screen.getByRole('region', { name: 'History' });
    const historyPush = history.querySelector('[data-started-by="github_push"]') as HTMLElement;
    expect(historyPush.textContent).toContain('GitHub push by ');
    expect(historyPush.querySelector('[data-sensitive-state="hidden"]')).toBeTruthy();
    await act(async () => { fireEvent.click(within(history).getByRole('button', { name: 'Open deployment of web abcdef1' })); });
    const dialog = await screen.findByRole('dialog');
    await within(dialog).findByRole('heading', { name: 'Deploy web from commit abcdef1' });
    const dialogPush = dialog.querySelector('[data-started-by="github_push"]') as HTMLElement;
    expect(dialogPush.getAttribute('title')).toBe('Push to ••••/web @ main');
    fireEvent.click(within(dialogPush).getByRole('button', { name: 'Hidden GitHub account. Press Enter to show.' }));
    expect(within(dialogPush).getByText('octocat')).toBeTruthy();
  });

  it('keeps the recorded actor when the initiator is unknown', () => {
    workspace = { ...workspace, deployments: [deployment({ actor: 'legacy-name', startedBy: null })] };
    render(<DeploymentsTab />);
    expect(within(screen.getByRole('region', { name: 'History' })).getByText('legacy-name')).toBeTruthy();
  });

  it('shows a GitHub branch update and a signed-in operator', () => {
    workspace = { ...workspace, deployments: [
      deployment({ id: '44444444-4444-4444-8444-444444444445', actor: 'github-branch-poller',
        startedBy: { kind: 'scheduled_sync', name: 'github-branch-poller', repository: 'acme/web', branch: 'main' } }),
      deployment({ id: '44444444-4444-4444-8444-444444444446', active: false, startedBy: { kind: 'operator', name: 'local operator' } }),
    ] };
    render(<ViewerContext.Provider value="local operator"><DeploymentsTab /></ViewerContext.Provider>);
    const history = screen.getByRole('region', { name: 'History' });
    expect(within(history).getByText('GitHub branch update').getAttribute('title')).toBe('••••/web @ main');
    expect(within(history).queryByText('Scheduled sync')).toBeNull();
    expect(within(history).getByText('Started by you')).toBeTruthy();
  });
});
