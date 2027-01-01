// @vitest-environment jsdom
/**
 * Resource form permission gates driven by `savePermissions(...)`:
 * services, jobs (with schedules), databases (with private network and bound workloads),
 * Internal service callers (private DNS zone and network), and conservative unknown handling.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { ManagedResource } from '../packages/core/src/index';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import type { ManageableKind, WorkspaceResource } from '../apps/web/src/components/workspace/model';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { accessAnswer, allBut, deniedReason } from './project-access-fixtures';

const workspaceState: { current: WorkspaceValue } = { current: null as unknown as WorkspaceValue };

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => <a href={href} {...props}>{children}</a>,
}));

import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';

function serviceSpec(name: string, overrides: Record<string, unknown> = {}) {
  return {
    name,
    port: 8080,
    cpuPreset: '1',
    memoryPreset: '512Mi',
    minInstances: 0,
    maxInstances: 3,
    computeDriver: 'cloud_run',
    ingress: 'public',
    ...overrides,
  };
}

function makeManaged(
  id: string,
  resourceType: 'service' | 'job' | 'database',
  name: string,
  spec: Record<string, unknown>,
  appliedSpec: Record<string, unknown> | null = spec,
): ManagedResource {
  return {
    id,
    organizationId: 'org-1',
    environmentId: 'env-1',
    resourceType,
    name,
    computeDriver: 'cloud_run',
    consoleUrl: null,
    status: appliedSpec ? 'healthy' : 'failed',
    spec,
    appliedSpec,
    appliedTopology: {},
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

function toWorkspaceResource(item: ManagedResource): WorkspaceResource {
  return {
    key: `managed:${item.id}`,
    id: item.id,
    origin: 'managed',
    kind: item.resourceType as ManageableKind,
    name: item.name,
    region: 'us-central1',
    status: item.status,
    statusLabel: 'Live',
    tone: 'success',
    provisioned: item.appliedSpec !== null,
    busy: false,
    lastError: null,
    consoleUrl: null,
    managed: item,
    updatedAt: item.updatedAt,
  };
}

function stubAccess(options: {
  granted?: string[];
  error?: string;
  unknown?: string[];
} = {}) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('/access')) {
      const answer = accessAnswer({ granted: options.granted, error: options.error, projectId: 'p' });
      return Response.json({
        ...answer,
        access: {
          ...answer.access,
          ...(options.unknown ? { unknown: options.unknown } : {}),
        },
      });
    }
    return Response.json({});
  }));
}

function renderForm(options: {
  kind: Exclude<ManageableKind, 'topic' | 'alert'>;
  resource?: WorkspaceResource;
  managed?: ManagedResource[];
}) {
  const saveResource = vi.fn(async () => ({}));
  workspaceState.current = {
    target: { id: 'target-1', organizationId: 'org-1', projectId: 'p', displayName: 'P', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [] },
    environment: { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: 'target-1', name: 'dev', protectionTier: 'standard' },
    protectedEnvironment: false,
    managed: options.managed ?? (options.resource?.managed ? [options.resource.managed] : []),
    external: [],
    ownershipChanges: [],
    operations: [],
    locked: false,
    lockReason: null,
    saveResource,
    closeForm: vi.fn(),
    liveDatabaseStates: {},
    form: { kind: options.kind, resource: options.resource },
  } as unknown as WorkspaceValue;
  render(
    <ProjectAccessProvider cloudTargetId="target-1" project="P">
      <ResourceFormSheet />
    </ProjectAccessProvider>,
  );
  return { saveResource };
}

function submitButton() {
  return screen.getByRole('button', { name: /^(Create |Save changes)/ }) as HTMLButtonElement;
}

function submitGateReason() {
  return submitButton().closest('[data-gated="true"]')?.getAttribute('title') ?? null;
}

beforeEach(() => {
  if (!HTMLElement.prototype.scrollTo) HTMLElement.prototype.scrollTo = () => {};
});

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('Resource form savePermissions gates', () => {
  test('new service disables Save when iam.serviceAccounts.create is missing; editing an applied service does not', async () => {
    stubAccess({ granted: allBut('iam.serviceAccounts.create') });
    renderForm({ kind: 'service' });
    const expected = deniedReason('iam.serviceAccounts.create', 'P');
    await waitFor(() => expect(submitGateReason()).toBe(expected));
    expect(screen.getByTestId('save-permission-denied').textContent).toBe(expected);

    cleanup();
    resetProjectAccessCache();
    stubAccess({ granted: allBut('iam.serviceAccounts.create') });
    const svc = makeManaged('svc-1', 'service', 'api', serviceSpec('api'));
    renderForm({ kind: 'service', resource: toWorkspaceResource(svc), managed: [svc] });
    await waitFor(() => expect(submitGateReason()).toBeNull());
    expect(screen.queryByTestId('save-permission-denied')).toBeNull();
  });

  test('editing a job disables Save when adding a schedule without cloudscheduler.jobs.create, and re-enables when cleared', async () => {
    stubAccess({ granted: allBut('cloudscheduler.jobs.create') });
    const job = makeManaged('job-1', 'job', 'nightly', {
      name: 'nightly', command: [], args: [], cpuPreset: '1', memoryPreset: '512Mi',
    });
    renderForm({ kind: 'job', resource: toWorkspaceResource(job), managed: [job] });
    await waitFor(() => expect(submitGateReason()).toBeNull());

    const scheduleInput = screen.getByLabelText(/^Schedule/);
    fireEvent.change(scheduleInput, { target: { value: '0 3 * * *' } });
    const expected = deniedReason('cloudscheduler.jobs.create', 'P');
    expect(submitGateReason()).toBe(expected);
    expect(screen.getByTestId('save-permission-denied').textContent).toBe(expected);

    fireEvent.change(scheduleInput, { target: { value: '' } });
    expect(submitGateReason()).toBeNull();
    expect(screen.queryByTestId('save-permission-denied')).toBeNull();
  });

  test('editing a job that already has an applied schedule does not require cloudscheduler.jobs.create', async () => {
    stubAccess({ granted: allBut('cloudscheduler.jobs.create') });
    const job = makeManaged('job-1', 'job', 'nightly', {
      name: 'nightly', command: [], args: [], cpuPreset: '1', memoryPreset: '512Mi', schedule: '0 3 * * *',
    });
    renderForm({ kind: 'job', resource: toWorkspaceResource(job), managed: [job] });
    await waitFor(() => expect(submitGateReason()).toBeNull());
    fireEvent.change(screen.getByLabelText(/^Schedule/), { target: { value: '0 4 * * *' } });
    expect(submitGateReason()).toBeNull();
  });

  test('first database disables Save when compute.networks.create is missing; second database does not', async () => {
    stubAccess({ granted: allBut('compute.networks.create') });
    renderForm({ kind: 'database', managed: [] });
    const expected = deniedReason('compute.networks.create', 'P');
    await waitFor(() => expect(submitGateReason()).toBe(expected));
    expect(screen.getByTestId('save-permission-denied').textContent).toBe(expected);

    cleanup();
    resetProjectAccessCache();
    stubAccess({ granted: allBut('compute.networks.create') });
    const existingDb = makeManaged('db-1', 'database', 'main-db', {
      name: 'main-db', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 10, boundWorkloads: [],
    });
    renderForm({ kind: 'database', managed: [existingDb] });
    await waitFor(() => expect(submitGateReason()).toBeNull());
  });

  test('database bound workloads gate Save on resourcemanager.projects.setIamPolicy only when attaching a new workload', async () => {
    stubAccess({ granted: allBut('resourcemanager.projects.setIamPolicy') });
    const api = makeManaged('svc-api', 'service', 'api', serviceSpec('api'));
    const worker = makeManaged('svc-worker', 'service', 'worker', serviceSpec('worker'));
    const db = makeManaged('db-1', 'database', 'app-db', {
      name: 'app-db', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 10, boundWorkloads: ['api'],
    });
    renderForm({ kind: 'database', resource: toWorkspaceResource(db), managed: [api, worker, db] });

    const expected = deniedReason('resourcemanager.projects.setIamPolicy', 'P');
    // Without adding a new workload, Save stays enabled (and existing bindings can be removed),
    // while the hint explains why new bindings need the permission.
    await waitFor(() => expect(screen.getByTestId('database-bind-denied').textContent).toBe(expected));
    expect(submitGateReason()).toBeNull();

    const boundGroup = screen.getByRole('group', { name: /Bound workloads/ });
    // Unticking an already-bound workload stays allowed.
    fireEvent.click(within(boundGroup).getByRole('checkbox', { name: /api/ }));
    expect(submitGateReason()).toBeNull();

    // Ticking a new workload disables Save with resourcemanager.projects.setIamPolicy.
    fireEvent.click(within(boundGroup).getByRole('checkbox', { name: /worker/ }));
    expect(submitGateReason()).toBe(expected);
    expect(screen.getByTestId('save-permission-denied').textContent).toBe(expected);
  });

  test('Internal service first caller gates callers and Save on dns.managedZones.create and compute.networks.create', async () => {
    stubAccess({ granted: allBut('dns.managedZones.create') });
    const peer = makeManaged('svc-web', 'service', 'web', serviceSpec('web'));
    const internalSvc = makeManaged('svc-api', 'service', 'api', serviceSpec('api', { ingress: 'private' }));
    renderForm({ kind: 'service', resource: toWorkspaceResource(internalSvc), managed: [internalSvc, peer] });

    const expectedDns = deniedReason('dns.managedZones.create', 'P');
    await waitFor(() => expect(screen.getByTestId('invokers-denied').textContent).toBe(expectedDns));
    const callersGroup = screen.getByRole('group', { name: /Services that may call it/ });
    expect((within(callersGroup).getByRole('checkbox', { name: /web/ }) as HTMLInputElement).disabled).toBe(true);
    // Saving unrelated settings on the Internal service with no callers is still allowed.
    expect(submitGateReason()).toBeNull();

    // Switching an Authenticated service with an existing caller to Internal disables Save while
    // keeping the caller uncheckable.
    cleanup();
    resetProjectAccessCache();
    stubAccess({ granted: allBut('dns.managedZones.create') });
    const authWithCaller = makeManaged('svc-api', 'service', 'api', serviceSpec('api', { ingress: 'public', invokers: ['web'] }));
    renderForm({ kind: 'service', resource: toWorkspaceResource(authWithCaller), managed: [authWithCaller, peer] });
    await waitFor(() => expect(submitGateReason()).toBeNull());
    const reach = screen.getByRole('group', { name: 'Who can reach it' });
    fireEvent.click(within(reach).getByRole('radio', { name: /^Internal/ }));
    expect(submitGateReason()).toBe(expectedDns);
    const callersAfter = screen.getByRole('group', { name: /Services that may call it/ });
    const webBox = within(callersAfter).getByRole('checkbox', { name: /web/ }) as HTMLInputElement;
    expect(webBox.disabled).toBe(false);
    fireEvent.click(webBox);
    expect(submitGateReason()).toBeNull();
  });

  test('Internal service first caller does not ask for compute.networks.create when an applied database exists, and asks neither when private calls already exist', async () => {
    stubAccess({ granted: allBut('compute.networks.create') });
    const peer = makeManaged('svc-web', 'service', 'web', serviceSpec('web'));
    const db = makeManaged('db-1', 'database', 'app-db', {
      name: 'app-db', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 10, boundWorkloads: [],
    });
    const internalSvc = makeManaged('svc-api', 'service', 'api', serviceSpec('api', { ingress: 'private' }));
    renderForm({ kind: 'service', resource: toWorkspaceResource(internalSvc), managed: [internalSvc, peer, db] });

    const callersGroup = screen.getByRole('group', { name: /Services that may call it/ });
    await waitFor(() => expect((within(callersGroup).getByRole('checkbox', { name: /web/ }) as HTMLInputElement).disabled).toBe(false));
    fireEvent.click(within(callersGroup).getByRole('checkbox', { name: /web/ }));
    expect(submitGateReason()).toBeNull();

    // When private calls are already applied in the environment, dns.managedZones.create is not needed either.
    cleanup();
    resetProjectAccessCache();
    stubAccess({ granted: allBut('dns.managedZones.create', 'compute.networks.create') });
    const existingPrivate = makeManaged('svc-api', 'service', 'api', serviceSpec('api', { ingress: 'private', invokers: ['web'] }));
    renderForm({ kind: 'service', resource: toWorkspaceResource(existingPrivate), managed: [existingPrivate, peer] });
    await waitFor(() => expect(submitGateReason()).toBeNull());
  });

  test('unknown permissions or check errors keep Save enabled conservatively', async () => {
    // Cached access answer from an older version where compute.networks.create was never checked.
    stubAccess({ granted: allBut('compute.networks.create'), unknown: ['compute.networks.create'] });
    renderForm({ kind: 'database', managed: [] });
    await waitFor(() => expect(submitGateReason()).toBeNull());

    cleanup();
    resetProjectAccessCache();
    stubAccess({ granted: [], error: 'Google Cloud could not be reached.' });
    renderForm({ kind: 'service' });
    await waitFor(() => expect(submitGateReason()).toBeNull());
  });

  test('tells how to get another name for a resource that was never created', async () => {
    stubAccess({ granted: allBut() });
    const failed = makeManaged('svc-1', 'service', 'api', serviceSpec('api'), null);
    renderForm({ kind: 'service', resource: toWorkspaceResource(failed), managed: [failed] });
    await waitFor(() => expect(document.body.textContent).toContain('To use another name, delete this Service and create a new one.'));

    cleanup();
    resetProjectAccessCache();
    stubAccess({ granted: allBut() });
    const made = makeManaged('svc-1', 'service', 'api', serviceSpec('api'));
    renderForm({ kind: 'service', resource: toWorkspaceResource(made), managed: [made] });
    await waitFor(() => expect(document.body.textContent).toContain('The name cannot be changed after creation.'));
  });
});
