// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ManagedResource } from '../packages/core/src/index';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';
import { makeWorkspace as baseWorkspace } from './detail-workspace-fixtures';

const workspaceState: { current: WorkspaceValue } = { current: null as unknown as WorkspaceValue };

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));

import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';
import { DatabaseInstanceOverview } from '../apps/web/src/components/workspace/database-manage';
import { plainAuditNote } from '../apps/web/src/components/workspace/billing-tab';

function makeWorkspace(overrides: Partial<WorkspaceValue> = {}): WorkspaceValue {
  return baseWorkspace({
    target: {
      id: 'target-1', organizationId: 'org-1', projectId: 'soldeck-test-proj', displayName: 'Test Project',
      defaultRegion: 'us-central1', status: 'healthy', diagnostics: [],
    },
    environment: {
      id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: 'target-1', name: 'prod', protectionTier: 'standard',
    },
    form: { kind: 'database' },
    ...overrides,
  });
}

function costPanel() {
  return within(screen.getByRole('region', { name: 'Approximate monthly cost' }));
}

beforeEach(() => {
  if (!HTMLElement.prototype.scrollTo) HTMLElement.prototype.scrollTo = () => {};
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('cost in the create and edit forms', () => {
  test('a new database shows its monthly cost as it is chosen, and gets the default growth limit', async () => {
    const saveResource = vi.fn(async () => {});
    workspaceState.current = makeWorkspace({ saveResource });
    render(<ResourceFormSheet />);
    fireEvent.change(screen.getByLabelText(/^Name/i), { target: { value: 'orders' } });

    // us-central1: db-f1-micro $7.665 and 10 GB of SSD at $0.17.
    expect(costPanel().getByTestId('cost-amount').textContent).toBe('about $9 a month');
    expect(costPanel().getByText('Storage increases on its own up to 100 GB: at that size the disks cost about $17 a month.')).toBeTruthy();
    expect(costPanel().getByText(/Approximate, from Google's list prices of \d{4}-\d{2}-\d{2} for us-central1/)).toBeTruthy();
    const limit = screen.getByLabelText('Storage growth limit') as HTMLSelectElement;
    expect(limit.selectedOptions[0].textContent).toBe('Default: 100 GB (twice the size, at least 100 GB)');

    fireEvent.change(screen.getByLabelText('Machine size'), { target: { value: 'small' } });
    expect(costPanel().getByTestId('cost-amount').textContent).toBe('about $51 a month');

    fireEvent.click(screen.getByRole('button', { name: /Create Database/i }));
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource).toHaveBeenCalledWith('database', expect.objectContaining({ diskAutoresize: true, diskAutoresizeLimitGb: 100 }));
  });

  test('a database stored without a limit keeps none when edited, and the form says so', async () => {
    const saveResource = vi.fn(async () => {});
    const spec = {
      name: 'legacy', postgresVersion: 'POSTGRES_16', tierPreset: 'micro', storageGb: 10, privateNetworking: true,
      backupEnabled: true, diskAutoresize: true, boundWorkloads: [],
    };
    const managedDb = {
      id: 'db-1', organizationId: 'org-1', environmentId: 'env-1', resourceType: 'database', name: 'legacy', computeDriver: null,
      consoleUrl: null, status: 'healthy', spec, appliedSpec: spec, createdAt: '2026-01-01T00:00:00.000Z', updatedAt: '2026-01-01T00:00:00.000Z',
    } as ManagedResource;
    const resource: WorkspaceResource = {
      key: 'managed/db-1', id: 'db-1', origin: 'managed', kind: 'database', name: 'legacy', region: 'us-central1', status: 'healthy',
      statusLabel: 'Running', tone: 'success', provisioned: true, busy: false, lastError: null, consoleUrl: '', managed: managedDb,
      updatedAt: '2026-01-01T00:00:00.000Z',
    };
    workspaceState.current = makeWorkspace({
      managed: [managedDb], resources: [resource], form: { kind: 'database', resource }, saveResource,
      liveDatabaseStates: { 'db-1': { state: 'RUNNABLE', diskSizeGb: 10 } },
    });
    render(<ResourceFormSheet />);

    const limit = screen.getByLabelText('Storage growth limit') as HTMLSelectElement;
    expect(limit.selectedOptions[0].textContent).toBe('No limit');
    expect(costPanel().getByText('Storage increases on its own with no limit, and Cloud SQL storage can never be made smaller.')).toBeTruthy();

    fireEvent.change(screen.getAllByLabelText(/Storage \(GB\)/i)[0], { target: { value: '20' } });
    expect(costPanel().getByTestId('cost-amount').textContent).toBe('about $9 a month now, about $11 a month after this change');
    fireEvent.click(screen.getByRole('button', { name: /Save changes/i }));
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource).toHaveBeenCalledWith('database', expect.objectContaining({ storageGb: 20, diskAutoresizeLimitGb: 0 }));
  });

  test('a service with minimum instances shows what keeping them warm costs, and one without says charged by use', () => {
    workspaceState.current = makeWorkspace({ form: { kind: 'service' } });
    render(<ResourceFormSheet />);
    expect(costPanel().getByTestId('cost-amount').textContent).toBe('charged by use');
    fireEvent.change(screen.getByLabelText(/Minimum instances/i), { target: { value: '2' } });
    // Two idle instances of 1 vCPU and 512 MiB at $0.0000025 per vCPU-second and per GiB-second.
    expect(costPanel().getByTestId('cost-amount').textContent).toBe('about $20 a month');
  });

  test('the database page says when storage grows without a limit, and that Soldeck keeps it until someone sets one', () => {
    const details = {
      connectionName: 'p:us-central1:legacy', privateIp: null, publicIp: null, state: 'RUNNABLE', activationPolicy: 'ALWAYS',
      availabilityType: 'ZONAL', gceZone: 'us-central1-b', databaseVersion: 'POSTGRES_16', tier: 'db-f1-micro', diskSizeGb: 10,
      diskAutoresize: true, diskAutoresizeLimitGb: 0, backupEnabled: true, pointInTimeRecovery: false, iamAuthEnabled: false,
      serviceAccountEmailAddress: null, directPrivateConnectionUrlTemplate: null, cloudSqlProxyCommand: '', connectionUrlTemplate: '',
      projectId: 'p', environmentName: 'prod', protectionTier: 'standard' as const,
    };
    const resource = { key: 'managed/db-1', id: 'db-1', kind: 'database', name: 'legacy', managed: { spec: {} } } as unknown as WorkspaceResource;
    const view = render(<DatabaseInstanceOverview resource={resource} details={details} queue={async () => true} busy={false} />);
    expect(screen.getByText('No limit')).toBeTruthy();
    expect(screen.getByTestId('unlimited-storage-growth').textContent).toContain('Soldeck keeps it this way until you set a storage growth limit');
    view.unmount();
    render(<DatabaseInstanceOverview resource={resource} details={{ ...details, diskAutoresizeLimitGb: 100 }} queue={async () => true} busy={false} />);
    expect(screen.queryByTestId('unlimited-storage-growth')).toBeNull();
  });
});

test('the cost scan list keeps its plain wording when a note also says why there is no amount', () => {
  const reason = 'No amount: Soldeck has no list price for the Cloud SQL machine type db-c4a-highmem-4.';
  expect(plainAuditNote(reason)).toBe(reason);
  expect(plainAuditNote(`Managed Resource is in failed state and may have partial drift. ${reason}`))
    .toBe(`Its last change failed, so GCP may not match what Soldeck expects. ${reason}`);
  expect(plainAuditNote(`Exists in GCP and is not managed by Soldeck. ${reason}`)).toBe(reason);
});
