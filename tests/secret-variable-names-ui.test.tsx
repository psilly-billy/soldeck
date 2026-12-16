// @vitest-environment jsdom
/**
 * The variable name of each Secret binding on the page: a "Variable name on <workload>" field in the
 * Secret's form showing the default, sent with the Secret, checked with the server's rules before it
 * is sent; and the name each workload reads, on the Resources row.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

const workspaceState: { current: WorkspaceValue } = { current: null as unknown as WorkspaceValue };

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => <a href={href} {...props}>{children}</a>,
}));

import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { accessAnswer } from './project-access-fixtures';
import { secretVariablesByWorkload, secretVariablesProblem, sharedSecretVariable } from '../apps/web/src/components/secrets/secret-variables-model';

function managed(resourceType: 'service' | 'job' | 'secret', name: string, spec: Record<string, unknown> = {}) {
  return {
    id: `${resourceType}-${name}`, organizationId: 'org-1', environmentId: 'env-1', resourceType, name,
    computeDriver: resourceType === 'secret' ? null : 'cloud_run', consoleUrl: null, status: 'healthy',
    spec: resourceType === 'secret' ? { name, boundWorkloads: [], hasValue: true, version: '2', ...spec }
      : { name, port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, computeDriver: 'cloud_run', ingress: 'private', ...spec },
    createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  } as unknown as WorkspaceResource['managed'] & object;
}

function renderSecretForm(secretSpec: Record<string, unknown>, others: ReturnType<typeof managed>[] = []) {
  const secret = managed('secret', 'shop-key', secretSpec);
  const resource: WorkspaceResource = {
    key: 'managed:secret-shop-key', id: 'secret-shop-key', origin: 'managed', kind: 'secret', name: 'shop-key', region: '',
    status: 'healthy', statusLabel: 'Live', tone: 'success', provisioned: true, busy: false, lastError: null, consoleUrl: null,
    managed: secret, updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const saveResource = vi.fn(async (_kind: string, _spec: Record<string, unknown>) => {});
  workspaceState.current = {
    target: { id: 'target-1', organizationId: 'org-1', projectId: 'p', displayName: 'P', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [] },
    environment: { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: 'target-1', name: 'dev', protectionTier: 'standard' },
    protectedEnvironment: false,
    managed: [secret, managed('service', 'web', { env: [{ name: 'DATABASE_URL', value: 'x' }] }), managed('job', 'migrate'), ...others],
    external: [], locked: false, lockReason: null, saveResource, closeForm: vi.fn(), liveDatabaseStates: {},
    form: { kind: 'secret', resource },
  } as unknown as WorkspaceValue;
  render(<ProjectAccessProvider cloudTargetId="target-1" project="P"><ResourceFormSheet /></ProjectAccessProvider>);
  return saveResource;
}

const submit = () => fireEvent.submit(screen.getByRole('button', { name: 'Save changes' }).closest('form')!);
const field = (workload: string) => screen.getByRole('textbox', { name: new RegExp(`^Variable name on ${workload}`) }) as HTMLInputElement;

beforeEach(() => {
  if (!HTMLElement.prototype.scrollTo) HTMLElement.prototype.scrollTo = () => {};
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/access') ? Response.json(accessAnswer({ projectId: 'p' })) : Response.json({})));
});

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('the Secret form', () => {
  test('shows one variable name field per bound workload, with the default as its placeholder', () => {
    renderSecretForm({ boundWorkloads: ['web', 'migrate'], variables: { migrate: 'APP_KEY' } });
    expect(field('web').value).toBe('');
    expect(field('web').placeholder).toBe('SHOP_KEY');
    expect(field('migrate').value).toBe('APP_KEY');
  });

  test('sends the chosen names of bound workloads, and none for a field left empty', async () => {
    const saveResource = renderSecretForm({ boundWorkloads: ['web', 'migrate'] });
    fireEvent.change(field('migrate'), { target: { value: 'APP_KEY' } });
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledWith('secret',
      { name: 'shop-key', boundWorkloads: ['web', 'migrate'], variables: { migrate: 'APP_KEY' } }));
  });

  test('sends an existing binding with no names, so it keeps its default variable', async () => {
    const saveResource = renderSecretForm({ boundWorkloads: ['web'] });
    fireEvent.click(screen.getByRole('checkbox', { name: /migrate/ }));
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledWith('secret', { name: 'shop-key', boundWorkloads: ['web', 'migrate'], variables: {} }));
  });

  test('refuses, before sending, a name the plain-variable rule refuses', async () => {
    const saveResource = renderSecretForm({ boundWorkloads: ['web'] });
    fireEvent.change(field('web'), { target: { value: 'K_SECRET' } });
    submit();
    expect(await screen.findByText('K_SECRET is set by Cloud Run or Soldeck. Choose another name.')).toBeTruthy();
    expect(saveResource).not.toHaveBeenCalled();
  });

  test('refuses, before sending, a name the workload already has as a plain variable or from another Secret', async () => {
    const saveResource = renderSecretForm({ boundWorkloads: ['web', 'migrate'] },
      [managed('secret', 'other-key', { boundWorkloads: ['migrate'], variables: { migrate: 'APP_KEY' } })]);
    fireEvent.change(field('web'), { target: { value: 'DATABASE_URL' } });
    submit();
    expect(await screen.findByText('DATABASE_URL is already a plain variable of the Service web. Rename the variable or unbind the Secret.')).toBeTruthy();
    fireEvent.change(field('web'), { target: { value: '' } });
    fireEvent.change(field('migrate'), { target: { value: 'APP_KEY' } });
    submit();
    expect(await screen.findByText('The Job migrate already gets APP_KEY from the Secret other-key. Choose another variable name.')).toBeTruthy();
    expect(saveResource).not.toHaveBeenCalled();
  });
});

describe('the Service form', () => {
  test('refuses a plain variable named like the chosen variable of a Secret bound to it', async () => {
    const web = managed('service', 'web', { env: [{ name: 'APP_KEY', value: 'x' }] });
    const saveResource = vi.fn(async () => {});
    workspaceState.current = {
      ...workspaceState.current,
      target: { id: 'target-1', organizationId: 'org-1', projectId: 'p', displayName: 'P', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [] },
      environment: { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: 'target-1', name: 'dev', protectionTier: 'standard' },
      protectedEnvironment: false,
      managed: [web, managed('secret', 'shop-key', { boundWorkloads: ['web'], variables: { web: 'APP_KEY' } })],
      external: [], locked: false, lockReason: null, saveResource, closeForm: vi.fn(), liveDatabaseStates: {},
      form: { kind: 'service', resource: {
        key: 'managed:service-web', id: 'service-web', origin: 'managed', kind: 'service', name: 'web', region: 'us-central1',
        status: 'healthy', statusLabel: 'Live', tone: 'success', provisioned: true, busy: false, lastError: null, consoleUrl: null,
        managed: web, updatedAt: '2026-12-01T00:00:00.000Z',
      } },
    } as unknown as WorkspaceValue;
    render(<ProjectAccessProvider cloudTargetId="target-1" project="P"><ResourceFormSheet /></ProjectAccessProvider>);
    submit();
    expect(await screen.findByText('APP_KEY is already set from the bound Secret shop-key. Rename the variable or unbind the Secret.')).toBeTruthy();
    expect(saveResource).not.toHaveBeenCalled();
  });
});

describe('the variable name each workload reads', () => {
  test('is one name when every workload reads the same one, and each name otherwise', () => {
    expect(sharedSecretVariable({ name: 'shop-key', boundWorkloads: [] })).toBe('SHOP_KEY');
    expect(sharedSecretVariable({ name: 'shop-key', boundWorkloads: ['web'], variables: { web: 'APP_KEY' } })).toBe('APP_KEY');
    const split = { name: 'shop-key', boundWorkloads: ['web', 'migrate'], variables: { web: 'APP_KEY' } };
    expect(sharedSecretVariable(split)).toBeNull();
    expect(secretVariablesByWorkload(split)).toEqual([{ workload: 'migrate', variable: 'SHOP_KEY' }, { workload: 'web', variable: 'APP_KEY' }]);
  });
});

describe('the form checks a clash as the server does', () => {
  // A Service with a plain variable SHOP_KEY, already bound to the Secret shop-key before the clash check existed.
  const web = { kind: 'Service' as const, name: 'web', env: [{ name: 'SHOP_KEY' }] };
  const stored = { boundWorkloads: ['web'] };

  test('an old clash on a binding that stays as it is does not block saving the Secret', () => {
    expect(secretVariablesProblem('shop-key', ['web'], {}, [web], [], stored)).toBeNull();
  });

  test('a new binding, or a changed variable name, is still checked', () => {
    expect(secretVariablesProblem('shop-key', ['web'], {}, [web], [])).toMatch(/SHOP_KEY/);
    expect(secretVariablesProblem('shop-key', ['web'], {}, [web], [], { boundWorkloads: ['web'], variables: { web: 'OTHER' } }))
      .toMatch(/SHOP_KEY/);
  });
});

