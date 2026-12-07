// @vitest-environment jsdom
/**
 * Round 12, item 13: a Managed Job's and Bucket's Settings (the workspace resource form) edit every
 * field and save through the normal plan/apply. Risky changes show a statement to confirm, and the
 * form refuses to save until each is ticked (turning public access prevention off is one of
 * them). An edit that changes nothing is not sent.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { EDIT_RISK_STATEMENTS } from '../packages/core/src/managed-edits';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

const workspaceState: { current: WorkspaceValue } = { current: null as unknown as WorkspaceValue };

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));

import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';

function resource(kind: 'job' | 'bucket', spec: Record<string, unknown>, status = 'healthy'): WorkspaceResource {
  const name = String(spec.name);
  return {
    key: `managed:${kind}-1`, id: `${kind}-1`, origin: 'managed', kind, name, region: 'us-central1',
    status, statusLabel: 'Live', tone: 'success', provisioned: true, busy: false, lastError: null, consoleUrl: null,
    managed: {
      id: `${kind}-1`, organizationId: 'org-1', environmentId: 'env-1', resourceType: kind, name,
      consoleUrl: null, status, spec, appliedSpec: spec,
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    } as unknown as WorkspaceResource['managed'],
    updatedAt: '2026-12-01T00:00:00.000Z',
  } as WorkspaceResource;
}

const jobSpec = {
  name: 'report', command: [], args: [], cpuPreset: '1', memoryPreset: '512Mi', schedule: '0 2 * * *', computeDriver: 'cloud_run',
};
const bucketSpec = { name: 'media', storageClass: 'STANDARD', boundWorkloads: [] };

function renderForm(kind: 'job' | 'bucket', options: { resource?: WorkspaceResource } = {}) {
  const saveResource = vi.fn(async (_kind: string, _spec: Record<string, unknown>) => {});
  workspaceState.current = {
    target: { id: 'target-1', organizationId: 'org-1', projectId: 'p', displayName: 'P', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [] },
    environment: { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: 'target-1', name: 'dev', protectionTier: 'standard' },
    protectedEnvironment: false,
    managed: options.resource?.managed ? [options.resource.managed] : [],
    external: [],
    locked: false,
    lockReason: null,
    saveResource,
    closeForm: vi.fn(),
    liveDatabaseStates: {},
    form: { kind, ...(options.resource ? { resource: options.resource } : {}) },
  } as unknown as WorkspaceValue;
  render(<ResourceFormSheet />);
  return { saveResource };
}

function submit() {
  fireEvent.submit(screen.getByRole('button', { name: /^Create |Save changes/ }).closest('form')!);
}

function change(label: string | RegExp, value: string) {
  fireEvent.change(screen.getByLabelText(label), { target: { value } });
}

function confirmations() {
  return screen.queryByTestId('edit-risk-confirmations');
}

function confirmBox(statement: string) {
  return within(screen.getByTestId('edit-risk-confirmations')).getByRole<HTMLInputElement>('checkbox', { name: statement });
}

async function expectRefused(saveResource: ReturnType<typeof vi.fn>, message: string | RegExp) {
  submit();
  expect(await screen.findByText(message)).toBeTruthy();
  expect(saveResource).not.toHaveBeenCalled();
}

beforeEach(() => {
  if (!HTMLElement.prototype.scrollTo) HTMLElement.prototype.scrollTo = () => {};
});

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

describe('Job Settings', () => {
  test('edits variables, retries, timeout and schedule and saves them', async () => {
    const { saveResource } = renderForm('job', { resource: resource('job', jobSpec) });
    expect(screen.getByText(/container image is not set here/i)).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Add variable' }));
    change('Variable name 1', 'MODE');
    change('Variable value 1', 'full');
    change(/^Maximum retries/, '2');
    change(/^Task timeout/, '900');
    change(/^Schedule/, '30 3 * * 1');
    expect(confirmations()).toBeNull();
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    const [kind, spec] = saveResource.mock.calls[0];
    expect(kind).toBe('job');
    expect(spec).toMatchObject({
      name: 'report', schedule: '30 3 * * 1', env: [{ name: 'MODE', value: 'full' }], maxRetries: 2, taskTimeoutSeconds: 900,
    });
    expect(spec).not.toHaveProperty('confirmedRisks');
  });

  test('removing the schedule shows the statement and saves only after it is confirmed', async () => {
    const { saveResource } = renderForm('job', { resource: resource('job', jobSpec) });
    change(/^Schedule/, '');
    const box = confirmBox(EDIT_RISK_STATEMENTS.remove_schedule);
    await expectRefused(saveResource, 'Confirm each risky change below before saving, or undo it.');
    fireEvent.click(box);
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    const spec = saveResource.mock.calls[0][1];
    expect(spec).not.toHaveProperty('schedule');
    expect(spec).toMatchObject({ confirmedRisks: ['remove_schedule'] });
  });

  test('refuses a reserved variable name and an out-of-range retry count before sending', async () => {
    const { saveResource } = renderForm('job', { resource: resource('job', jobSpec) });
    fireEvent.click(screen.getByRole('button', { name: 'Add variable' }));
    change('Variable name 1', 'PORT');
    submit();
    await waitFor(() => expect(screen.getByText(/Could not save report/)).toBeTruthy());
    expect(saveResource).not.toHaveBeenCalled();
    change('Variable name 1', 'MODE');
    change(/^Maximum retries/, '11');
    submit();
    await waitFor(() => expect(within(screen.getByRole('alert')).getByText(/retries/i)).toBeTruthy());
    expect(saveResource).not.toHaveBeenCalled();
  });

  test('an edit that changes nothing is not sent', async () => {
    const { saveResource } = renderForm('job', { resource: resource('job', jobSpec) });
    await expectRefused(saveResource, 'Nothing changed. Edit a setting before saving, or close this sheet.');
  });
});

describe('Bucket Settings', () => {
  test('edits labels and turns versioning on without any confirmation', async () => {
    const { saveResource } = renderForm('bucket', { resource: resource('bucket', bucketSpec) });
    fireEvent.click(screen.getByRole('button', { name: 'Add label' }));
    change('Label key 1', 'team');
    change('Label value 1', 'web');
    fireEvent.click(screen.getByRole('checkbox', { name: /Object versioning/ }));
    expect(confirmations()).toBeNull();
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0][1]).toMatchObject({ name: 'media', labels: { team: 'web' }, versioning: true });
    expect(saveResource.mock.calls[0][1]).not.toHaveProperty('confirmedRisks');
  });

  test('warns about a reserved label key and does not send it', async () => {
    const { saveResource } = renderForm('bucket', { resource: resource('bucket', bucketSpec) });
    fireEvent.click(screen.getByRole('button', { name: 'Add label' }));
    change('Label key 1', 'soldeck-system');
    expect(screen.getByText(/soldeck-system is reserved for Soldeck and Google/)).toBeTruthy();
    submit();
    await waitFor(() => expect(screen.getByText(/Could not save media/)).toBeTruthy());
    expect(saveResource).not.toHaveBeenCalled();
  });

  test('a new delete rule and turning versioning off each need confirmation', async () => {
    const versioned = resource('bucket', { ...bucketSpec, versioning: true, lifecycle: { noncurrentVersionsToKeep: 3 } });
    const { saveResource } = renderForm('bucket', { resource: versioned });
    change(/^Delete objects after/, '30');
    fireEvent.click(screen.getByRole('checkbox', { name: /Object versioning/ }));
    const objects = confirmBox(EDIT_RISK_STATEMENTS.lifecycle_deletes_objects);
    const versioning = confirmBox(EDIT_RISK_STATEMENTS.disable_versioning);
    // Turning versioning off clears the noncurrent rule (it needs versioning).
    expect(screen.getByLabelText<HTMLInputElement>(/^Noncurrent versions to keep/).disabled).toBe(true);
    await expectRefused(saveResource, 'Confirm each risky change below before saving, or undo it.');
    fireEvent.click(objects);
    await expectRefused(saveResource, 'Confirm each risky change below before saving, or undo it.');
    fireEvent.click(versioning);
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    const spec = saveResource.mock.calls[0][1];
    expect(spec).toMatchObject({ versioning: false, lifecycle: { deleteAfterDays: 30 }, confirmedRisks: ['disable_versioning', 'lifecycle_deletes_objects'] });
    expect(spec.lifecycle).not.toHaveProperty('noncurrentVersionsToKeep');
  });

  test('public access prevention can be turned off by anyone: no Soldeck role, only the risk confirmation', () => {
    renderForm('bucket', { resource: resource('bucket', bucketSpec) });
    const group = screen.getByRole('group', { name: 'Public access prevention' });
    expect(within(group).getByRole<HTMLInputElement>('radio', { name: /^Enforced/ }).checked).toBe(true);
    expect(within(group).getByRole<HTMLInputElement>('radio', { name: /^Inherited/ }).disabled).toBe(false);
    expect(within(group).queryByText(/administrator/i)).toBeNull();
  });

  test('turning public access prevention off saves only after confirming', async () => {
    const { saveResource } = renderForm('bucket', { resource: resource('bucket', bucketSpec) });
    const group = screen.getByRole('group', { name: 'Public access prevention' });
    fireEvent.click(within(group).getByRole('radio', { name: /^Inherited/ }));
    const box = confirmBox(EDIT_RISK_STATEMENTS.disable_public_access_prevention);
    await expectRefused(saveResource, 'Confirm each risky change below before saving, or undo it.');
    fireEvent.click(box);
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0][1]).toMatchObject({
      publicAccessPrevention: 'inherited', confirmedRisks: ['disable_public_access_prevention'],
    });
  });

  test('a bucket that is already Inherited can be edited without any confirmation', async () => {
    const inherited = resource('bucket', { ...bucketSpec, publicAccessPrevention: 'inherited' });
    const { saveResource } = renderForm('bucket', { resource: inherited });
    fireEvent.click(screen.getByRole('button', { name: 'Add label' }));
    change('Label key 1', 'team');
    expect(confirmations()).toBeNull();
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0][1]).toMatchObject({ publicAccessPrevention: 'inherited', labels: { team: '' } });
  });

  test('an edit that changes nothing is not sent', async () => {
    const { saveResource } = renderForm('bucket', { resource: resource('bucket', { ...bucketSpec, labels: { team: 'web' } }) });
    await expectRefused(saveResource, 'Nothing changed. Edit a setting before saving, or close this sheet.');
  });
});
