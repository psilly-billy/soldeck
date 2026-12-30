// @vitest-environment jsdom
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ManagedResource } from '../packages/core/src/index';
import { cpuMemoryProblem } from '../packages/core/src/managed-resources';
import { DEFAULT_SCHEDULE_TIME_ZONE } from '../packages/core/src/schedule-time-zones';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';
import { ENV_ID, PROJECT, makeJobResource, makeWorkspace, stubBrowserApis } from './detail-workspace-fixtures';

const workspaceState: { current: WorkspaceValue } = { current: null as unknown as WorkspaceValue };

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));

import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';
import { ResourceSection } from '../apps/web/src/components/workspace/resource-list';
import { ResourceMap } from '../apps/web/src/components/workspace/resource-map-tab';
import { buildResourceMap } from '../apps/web/src/components/workspace/resource-map-model';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { buildSpec, initialValues, validate } from '../apps/web/src/components/workspace/resource-form-model';
import { DEFAULT_SERVICE_SIZING, validateImageDeploy } from '../apps/web/src/components/services/container-image-deploy-model';

function formWorkspace(overrides: Partial<WorkspaceValue> = {}): WorkspaceValue {
  return makeWorkspace({
    protectedEnvironment: false,
    environment: {
      id: ENV_ID,
      organizationId: 'org-1',
      applicationId: 'app-1',
      cloudTargetId: PROJECT.id,
      name: 'prod',
      protectionTier: 'standard',
    },
    form: { kind: 'service' },
    ...overrides,
  });
}

function makeScheduledJob(id: string, name: string, spec: Record<string, unknown>): WorkspaceResource {
  const managed: ManagedResource = {
    id,
    organizationId: 'org-1',
    environmentId: ENV_ID,
    resourceType: 'job',
    name,
    computeDriver: 'cloud_run',
    consoleUrl: null,
    status: 'healthy',
    spec: {
      name,
      computeDriver: 'cloud_run',
      command: [],
      args: [],
      cpuPreset: '1',
      memoryPreset: '512Mi',
      ...spec,
    },
    appliedSpec: {
      name,
      computeDriver: 'cloud_run',
      command: [],
      args: [],
      cpuPreset: '1',
      memoryPreset: '512Mi',
      ...spec,
    },
    appliedTopology: typeof spec.schedule === 'string' ? { schedule: spec.schedule } : {},
    createdAt: '2026-12-30T00:00:00.000Z',
    updatedAt: '2026-12-30T01:00:00.000Z',
  };
  return { ...makeJobResource(id, name), managed };
}

beforeEach(() => {
  stubBrowserApis();
  if (!HTMLElement.prototype.scrollTo) {
    HTMLElement.prototype.scrollTo = () => {};
  }
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  resetProjectAccessCache();
});

describe('More sizes: form model and validation', () => {
  test('builds specs with new CPU, memory, database and replica sizes', () => {
    const serviceSpec = buildSpec('service', {
      ...initialValues(),
      name: 'heavy-api',
      cpuPreset: '8',
      memoryPreset: '32Gi',
    });
    expect(serviceSpec).toMatchObject({ name: 'heavy-api', cpuPreset: '8', memoryPreset: '32Gi' });

    const jobSpec = buildSpec('job', {
      ...initialValues(),
      name: 'batch-export',
      cpuPreset: '4',
      memoryPreset: '16Gi',
    });
    expect(jobSpec).toMatchObject({ name: 'batch-export', cpuPreset: '4', memoryPreset: '16Gi' });

    const dbSpec = buildSpec('database', {
      ...initialValues(),
      name: 'analytics-db',
      tierPreset: 'xlarge',
      readReplicas: [{
        name: 'analytics-db-read-1',
        region: '',
        tierPreset: 'large',
        storageGb: '20',
        availabilityType: 'ZONAL',
      }],
    });
    expect(dbSpec).toMatchObject({
      name: 'analytics-db',
      tierPreset: 'xlarge',
      readReplicas: [expect.objectContaining({ name: 'analytics-db-read-1', tierPreset: 'large' })],
    });
  });

  test('rejects invalid CPU and memory pairs in service, job and image deploy validation', () => {
    const invalidPairs = [
      ['1', '4Gi'],
      ['2', '16Gi'],
      ['4', '512Mi'],
      ['8', '2Gi'],
    ] as const;

    for (const [cpuPreset, memoryPreset] of invalidPairs) {
      const expected = cpuMemoryProblem(cpuPreset, memoryPreset);
      expect(expected).toBeTruthy();

      const values = { ...initialValues(), name: 'worker', cpuPreset, memoryPreset };
      expect(validate('service', values)).toBe(expected);
      expect(validate('job', values)).toBe(expected);
      expect(validateImageDeploy({
        name: 'worker',
        image: 'nginx:1.27',
        sizing: { ...DEFAULT_SERVICE_SIZING, cpuPreset, memoryPreset },
        confirmationText: 'nginx:1.27',
        confirmationName: 'nginx:1.27',
      })).toBe(expected);
    }

    expect(validate('service', { ...initialValues(), name: 'worker', cpuPreset: '4', memoryPreset: '16Gi' })).toBeNull();
    expect(validate('job', { ...initialValues(), name: 'worker', cpuPreset: '8', memoryPreset: '32Gi' })).toBeNull();
  });
});

describe('More sizes: service and database forms', () => {
  test('service form offers 4/8 vCPU and up to 32Gi, clamps memory to the nearest allowed value, and disables disallowed options', async () => {
    const saveResource = vi.fn(async () => {});
    const closeForm = vi.fn();
    workspaceState.current = formWorkspace({ saveResource, closeForm, form: { kind: 'service' } });

    render(<ResourceFormSheet />);

    const cpuSelect = screen.getByLabelText(/^CPU$/i) as HTMLSelectElement;
    const memorySelect = screen.getByLabelText(/^Memory/i) as HTMLSelectElement;

    expect(Array.from(cpuSelect.options).map(o => o.value)).toEqual(['1', '2', '4', '8']);
    expect(Array.from(memorySelect.options).map(o => o.value)).toEqual(['512Mi', '1Gi', '2Gi', '4Gi', '8Gi', '16Gi', '32Gi']);

    // Switching from 1 vCPU / 512Mi to 8 vCPU moves memory up to 4Gi (the minimum for 8 vCPU).
    fireEvent.change(cpuSelect, { target: { value: '8' } });
    expect(memorySelect.value).toBe('4Gi');
    const disabledFor8 = Array.from(memorySelect.options).filter(o => o.disabled).map(o => o.value);
    expect(disabledFor8).toEqual(['512Mi', '1Gi', '2Gi']);

    fireEvent.change(memorySelect, { target: { value: '32Gi' } });
    expect(memorySelect.value).toBe('32Gi');

    // Switching back down to 1 vCPU clamps 32Gi down to 2Gi and disables 4Gi through 32Gi.
    fireEvent.change(cpuSelect, { target: { value: '1' } });
    expect(memorySelect.value).toBe('2Gi');
    const disabledFor1 = Array.from(memorySelect.options).filter(o => o.disabled).map(o => o.value);
    expect(disabledFor1).toEqual(['4Gi', '8Gi', '16Gi', '32Gi']);

    // Pick 4 vCPU + 16Gi and submit.
    fireEvent.change(cpuSelect, { target: { value: '4' } });
    fireEvent.change(memorySelect, { target: { value: '16Gi' } });
    fireEvent.change(screen.getByLabelText(/^Name/i), { target: { value: 'big-api' } });
    fireEvent.submit(screen.getByRole('button', { name: /Create Service/i }).closest('form')!);

    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0]).toEqual([
      'service',
      expect.objectContaining({ name: 'big-api', cpuPreset: '4', memoryPreset: '16Gi' }),
    ]);
  });

  test('database form offers large and xlarge with vCPU and memory labels for both primary and read replicas', async () => {
    const saveResource = vi.fn(async () => {});
    const closeForm = vi.fn();
    workspaceState.current = formWorkspace({ saveResource, closeForm, form: { kind: 'database' } });

    render(<ResourceFormSheet />);

    const tierSelect = screen.getByLabelText(/^Machine size$/i) as HTMLSelectElement;
    expect(Array.from(tierSelect.options).map(o => o.textContent)).toEqual([
      'micro · shared vCPU',
      'small · 1 vCPU, 3.75 GB',
      'medium · 2 vCPU, 7.5 GB',
      'large · 4 vCPU, 15 GB',
      'xlarge · 8 vCPU, 30 GB',
    ]);

    fireEvent.change(screen.getByLabelText(/^Name/i), { target: { value: 'core-db' } });
    fireEvent.change(tierSelect, { target: { value: 'xlarge' } });

    fireEvent.click(screen.getByRole('button', { name: /Add read replica/i }));
    const replicaTierSelect = screen.getByLabelText(/^Dedicated machine size$/i) as HTMLSelectElement;
    expect(Array.from(replicaTierSelect.options).map(o => o.textContent)).toEqual([
      'small · 1 vCPU, 3.75 GB',
      'medium · 2 vCPU, 7.5 GB',
      'large · 4 vCPU, 15 GB',
      'xlarge · 8 vCPU, 30 GB',
    ]);

    fireEvent.change(replicaTierSelect, { target: { value: 'large' } });
    fireEvent.submit(screen.getByRole('button', { name: /Create Database/i }).closest('form')!);

    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0]).toEqual([
      'database',
      expect.objectContaining({
        name: 'core-db',
        tierPreset: 'xlarge',
        readReplicas: [expect.objectContaining({ tierPreset: 'large' })],
      }),
    ]);
  });
});

describe('Job schedule time zone', () => {
  test('shows Time zone only when a schedule is entered, omits timeZone for UTC, and sends it for non-UTC zones', async () => {
    const saveResource = vi.fn(async () => {});
    const closeForm = vi.fn();
    workspaceState.current = formWorkspace({ saveResource, closeForm, form: { kind: 'job' } });

    render(<ResourceFormSheet />);

    // No schedule yet: Time zone select is hidden.
    expect(screen.queryByLabelText(/^Time zone/i)).toBeNull();

    fireEvent.change(screen.getByLabelText(/^Name/i), { target: { value: 'nightly-report' } });
    fireEvent.change(screen.getByLabelText(/^Schedule/i), { target: { value: '0 8 * * *' } });

    const tzSelect = screen.getByLabelText(/^Time zone/i) as HTMLSelectElement;
    expect(tzSelect.disabled).toBe(false);
    expect(tzSelect.value).toBe(DEFAULT_SCHEDULE_TIME_ZONE);
    expect(tzSelect.options[0]?.textContent).toBe('UTC');

    // Leaving UTC sends schedule without timeZone.
    fireEvent.submit(screen.getByRole('button', { name: /Create Job/i }).closest('form')!);
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    const utcSpec = (saveResource.mock.calls as unknown[][])[0][1] as Record<string, unknown>;
    expect(utcSpec.schedule).toBe('0 8 * * *');
    expect(utcSpec).not.toHaveProperty('timeZone');

    // Choosing a non-UTC zone sends timeZone.
    fireEvent.change(tzSelect, { target: { value: 'Europe/Bucharest' } });
    fireEvent.submit(screen.getByRole('button', { name: /Create Job/i }).closest('form')!);
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(2));
    const bucharestSpec = (saveResource.mock.calls as unknown[][])[1][1] as Record<string, unknown>;
    expect(bucharestSpec.schedule).toBe('0 8 * * *');
    expect(bucharestSpec.timeZone).toBe('Europe/Bucharest');

    // Clearing the schedule hides Time zone again.
    fireEvent.change(screen.getByLabelText(/^Schedule/i), { target: { value: '' } });
    expect(screen.queryByLabelText(/^Time zone/i)).toBeNull();
  });

  test('edit mode loads a saved time zone and omits timeZone if switched back to UTC', async () => {
    const saveResource = vi.fn(async () => {});
    const closeForm = vi.fn();
    const job = makeScheduledJob('job-1', 'morning-sync', {
      schedule: '30 7 * * 1-5',
      timeZone: 'Europe/Bucharest',
    });
    workspaceState.current = formWorkspace({
      saveResource,
      closeForm,
      managed: [job.managed!],
      resources: [job],
      form: { kind: 'job', resource: job },
    });

    render(<ResourceFormSheet />);

    const tzSelect = screen.getByLabelText(/^Time zone/i) as HTMLSelectElement;
    expect(tzSelect.value).toBe('Europe/Bucharest');

    // Switch back to UTC and save -> timeZone is omitted.
    fireEvent.change(tzSelect, { target: { value: DEFAULT_SCHEDULE_TIME_ZONE } });
    fireEvent.submit(screen.getByRole('button', { name: /Save changes/i }).closest('form')!);

    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    const submitted = (saveResource.mock.calls as unknown[][])[0][1] as Record<string, unknown>;
    expect(submitted.schedule).toBe('30 7 * * 1-5');
    expect(submitted).not.toHaveProperty('timeZone');
  });

  test('resource list and resource map display the job time zone instead of hardcoding UTC', () => {
    const customTzJob = makeScheduledJob('job-ro', 'bucharest-sync', {
      schedule: '0 9 * * *',
      timeZone: 'Europe/Bucharest',
    });
    const utcJob = makeScheduledJob('job-utc', 'utc-sync', {
      schedule: '0 2 * * *',
    });
    workspaceState.current = formWorkspace({
      form: null,
      managed: [customTzJob.managed!, utcJob.managed!],
      resources: [customTzJob, utcJob],
    });

    render(
      <ResourceSection
        kind="job"
        all={[customTzJob, utcJob]}
        visible={[customTzJob, utcJob]}
        filtering={false}
        loading={false}
      />,
    );

    const roRow = screen.getByRole('link', { name: 'bucharest-sync' }).closest('li')!;
    const utcRow = screen.getByRole('link', { name: 'utc-sync' }).closest('li')!;
    expect(roRow.textContent).toContain('0 9 * * * (Europe/Bucharest)');
    expect(utcRow.textContent).toContain('0 2 * * * (UTC)');

    cleanup();

    const map = buildResourceMap({
      managed: [customTzJob.managed!],
      external: [],
      changes: [],
      environmentId: ENV_ID,
      targetId: PROJECT.id,
      projectId: PROJECT.projectId,
      region: 'us-central1',
    });
    render(
      <ResourceMap
        map={map}
        environment="prod"
        environmentId={ENV_ID}
        ready
        lastSyncedAt={null}
        syncing={false}
      />,
    );
    const details = screen.getByRole('complementary', { name: 'Selected resource' });
    expect(within(details).getByText('0 9 * * * Europe/Bucharest')).toBeTruthy();
  });
});
