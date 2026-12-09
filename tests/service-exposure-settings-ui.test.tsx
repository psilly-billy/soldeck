// @vitest-environment jsdom
/**
 * Round 11: "Who can reach it" in a service's Settings (the workspace resource form) is the same
 * three-way choice as Deploy, saved through the normal plan/apply. Turning Public on needs the
 * Google account's run.services.setIamPolicy and the confirmation; keeping a Public service Public
 * on a later edit does not.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

const workspaceState: { current: WorkspaceValue } = { current: null as unknown as WorkspaceValue };

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));

import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { accessAnswer, allBut, deniedReason } from './project-access-fixtures';

function service(spec: Record<string, unknown>): WorkspaceResource {
  return {
    key: 'managed:svc-1', id: 'svc-1', origin: 'managed', kind: 'service', name: 'web', region: 'us-central1',
    status: 'healthy', statusLabel: 'Live', tone: 'success', provisioned: true, busy: false, lastError: null, consoleUrl: null,
    managed: {
      id: 'svc-1', organizationId: 'org-1', environmentId: 'env-1', resourceType: 'service', name: 'web',
      computeDriver: 'cloud_run', consoleUrl: null, status: 'healthy',
      spec: { name: 'web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, computeDriver: 'cloud_run', ...spec },
      createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
    } as WorkspaceResource['managed'],
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
}

/** `granted`: what the Google account may do; without it, access is unknown and nothing is gated. */
function renderForm(options: { resource?: WorkspaceResource; granted?: string[] } = {}) {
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
    form: { kind: 'service', ...(options.resource ? { resource: options.resource } : {}) },
  } as unknown as WorkspaceValue;
  if (options.granted) {
    const granted = options.granted;
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(accessAnswer({ granted }))));
    render(<ProjectAccessProvider cloudTargetId="target-1" project="Project"><ResourceFormSheet /></ProjectAccessProvider>);
  } else {
    render(<ResourceFormSheet />);
  }
  const group = screen.getByRole('group', { name: 'Who can reach it' });
  const radio = (name: RegExp) => within(group).getByRole<HTMLInputElement>('radio', { name });
  return { saveResource, group, internal: radio(/^Internal/), authenticated: radio(/^Authenticated/), public: radio(/^Public/) };
}

function submit() {
  fireEvent.submit(screen.getByRole('button', { name: /Create Service|Save changes/ }).closest('form')!);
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

describe('Settings: who can reach a service', () => {
  test('a new service defaults to Authenticated, like Deploy; there is no raw Ingress dropdown', async () => {
    const form = renderForm();
    expect(form.authenticated.checked).toBe(true);
    expect(form.public.disabled).toBe(false);
    expect(within(form.group).queryByText(/administrator/)).toBeNull();
    expect(screen.queryByText('All ingress (internet)')).toBeNull();
    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'web' } });
    submit();
    await waitFor(() => expect(form.saveResource).toHaveBeenCalledTimes(1));
    const spec = form.saveResource.mock.calls[0][1];
    expect(spec).toMatchObject({ ingress: 'public' });
    expect(spec).not.toHaveProperty('allowUnauthenticated');
  });

  test('Public is disabled with the exact sentence when the Google account cannot change who may call the service', async () => {
    const form = renderForm({ granted: allBut('run.services.setIamPolicy') });
    await waitFor(() => expect(within(form.group).getByText(deniedReason('run.services.setIamPolicy'))).toBeTruthy());
    expect(within(form.group).getByRole<HTMLInputElement>('radio', { name: /^Public/ }).disabled).toBe(true);
  });

  test('Public is enabled when the Google account has the permission', async () => {
    const form = renderForm({ granted: allBut() });
    await waitFor(() => expect(vi.mocked(fetch)).toHaveBeenCalled());
    await waitFor(() => expect(within(form.group).getByRole<HTMLInputElement>('radio', { name: /^Public/ }).disabled).toBe(false));
  });

  test('an existing service turns Public only after confirming the statement', async () => {
    const form = renderForm({ resource: service({ ingress: 'public' }) });
    expect(form.authenticated.checked).toBe(true);
    fireEvent.click(form.public);
    const confirm = within(screen.getByTestId('public-confirmation'))
      .getByRole<HTMLInputElement>('checkbox', { name: /Anyone on the internet can open this/ });
    submit();
    expect(await screen.findByText(/Confirm "Anyone on the internet can open this service without signing in\." to make this Service Public/)).toBeTruthy();
    expect(form.saveResource).not.toHaveBeenCalled();
    fireEvent.click(confirm);
    submit();
    await waitFor(() => expect(form.saveResource).toHaveBeenCalledTimes(1));
    expect(form.saveResource.mock.calls[0][1]).toMatchObject({ ingress: 'public', allowUnauthenticated: true, confirmPublicAccess: true });
  });

  test('an already-Public service keeps Public on an unrelated edit without a new confirmation', async () => {
    const form = renderForm({ resource: service({ ingress: 'public', allowUnauthenticated: true }) });
    expect(form.public.checked).toBe(true);
    expect(form.public.disabled).toBe(false);
    expect(screen.queryByTestId('public-confirmation')).toBeNull();
    fireEvent.change(screen.getByLabelText(/^Maximum instances/), { target: { value: '5' } });
    submit();
    await waitFor(() => expect(form.saveResource).toHaveBeenCalledTimes(1));
    const spec = form.saveResource.mock.calls[0][1];
    expect(spec).toMatchObject({ ingress: 'public', allowUnauthenticated: true, maxInstances: 5 });
    expect(spec).not.toHaveProperty('confirmPublicAccess');
  });

  test('turning Public off needs no confirmation', async () => {
    const form = renderForm({ resource: service({ ingress: 'public', allowUnauthenticated: true }) });
    fireEvent.click(form.internal);
    submit();
    await waitFor(() => expect(form.saveResource).toHaveBeenCalledTimes(1));
    const spec = form.saveResource.mock.calls[0][1];
    expect(spec).toMatchObject({ ingress: 'private' });
    expect(spec).not.toHaveProperty('allowUnauthenticated');
  });
});

describe('Settings: environment variables of a service', () => {
  const secret = {
    id: 'sec-1', organizationId: 'org-1', environmentId: 'env-1', resourceType: 'secret', name: 'db-password',
    computeDriver: null, consoleUrl: null, status: 'healthy', spec: { name: 'db-password', hasValue: true, boundWorkloads: ['web'] },
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  };

  test('are listed, changed and removed in the form, and always sent so removing the last one removes it', async () => {
    const form = renderForm({ resource: service({ ingress: 'public', env: [{ name: 'NODE_ENV', value: 'production' }, { name: 'OLD', value: '1' }] }) });
    const variables = screen.getByRole('group', { name: /Environment variables/ });
    expect(within(variables).getByText(/not secrets/)).toBeTruthy();
    expect(within(variables).getByText(/Variables set outside Soldeck \(Cloud Console, gcloud\) are kept/)).toBeTruthy();
    expect(within(variables).getByLabelText<HTMLInputElement>('Variable name 1').value).toBe('NODE_ENV');
    fireEvent.change(within(variables).getByLabelText('Variable value 1'), { target: { value: 'staging' } });
    fireEvent.click(within(variables).getByRole('button', { name: 'Remove variable name OLD' }));
    fireEvent.click(within(variables).getByRole('button', { name: 'Add variable' }));
    fireEvent.change(within(variables).getByLabelText('Variable name 2'), { target: { value: 'LOG_LEVEL' } });
    fireEvent.change(within(variables).getByLabelText('Variable value 2'), { target: { value: 'debug' } });
    submit();
    await waitFor(() => expect(form.saveResource).toHaveBeenCalledTimes(1));
    expect(form.saveResource.mock.calls[0][1].env).toEqual([{ name: 'NODE_ENV', value: 'staging' }, { name: 'LOG_LEVEL', value: 'debug' }]);

    cleanup();
    const empty = renderForm({ resource: service({ ingress: 'public', env: [{ name: 'NODE_ENV', value: 'production' }] }) });
    fireEvent.click(screen.getByRole('button', { name: 'Remove variable name NODE_ENV' }));
    submit();
    await waitFor(() => expect(empty.saveResource).toHaveBeenCalledTimes(1));
    expect(empty.saveResource.mock.calls[0][1].env).toEqual([]);
  });

  test('refuses a reserved name and a name a bound Secret is injected under, before anything is sent', async () => {
    const form = renderForm({ resource: service({ ingress: 'public' }) });
    workspaceState.current = { ...workspaceState.current, managed: [...workspaceState.current.managed, secret] } as unknown as WorkspaceValue;
    const variables = screen.getByRole('group', { name: /Environment variables/ });
    fireEvent.click(within(variables).getByRole('button', { name: 'Add variable' }));
    fireEvent.change(within(variables).getByLabelText('Variable name 1'), { target: { value: 'K_SERVICE' } });
    submit();
    expect(await screen.findByText('K_SERVICE is set by Cloud Run or Soldeck. Choose another name.')).toBeTruthy();
    fireEvent.change(within(variables).getByLabelText('Variable name 1'), { target: { value: 'DB_PASSWORD' } });
    fireEvent.change(within(variables).getByLabelText('Variable value 1'), { target: { value: 'x' } });
    // Re-render with the bound Secret in the workspace.
    fireEvent.change(screen.getByLabelText(/^Port/), { target: { value: '8081' } });
    submit();
    expect(await screen.findByText('DB_PASSWORD is already set from the bound Secret db-password. Rename the variable or unbind the Secret.')).toBeTruthy();
    expect(form.saveResource).not.toHaveBeenCalled();
  });
});

describe('Settings: what happens after saving', () => {
  test('says the preview waits in an environment that reviews changes to resources, and when one that does not still waits', () => {
    renderForm({ resource: service({ ingress: 'public' }) });
    expect(screen.getByText(/applies it as soon as it is ready, unless it would undo something changed outside Soldeck/)).toBeTruthy();
    cleanup();
    workspaceState.current = { ...workspaceState.current,
      environment: { ...workspaceState.current.environment, reviewChanges: true } } as WorkspaceValue;
    render(<ResourceFormSheet />);
    expect(screen.getByText(/waits for you to apply it on the Activity tab\. Nothing changes in Google Cloud before that\./)).toBeTruthy();
    expect(screen.queryByText(/applies it as soon as it is ready/)).toBeNull();
  });
});
