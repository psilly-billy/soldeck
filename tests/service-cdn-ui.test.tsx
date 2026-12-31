// @vitest-environment jsdom
/**
 * Domain caching (Google Cloud CDN): pure form model, lifetime conversions and limits,
 * service form section, domain/public/firewall gates, detail page summary, and "Clear the cache".
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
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
import { ResourceRow } from '../apps/web/src/components/workspace/resource-list';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { LoadBalancerDomainsPanel } from '../apps/web/src/components/services/load-balancer-domains';
import { buildSpec, initialValues, validate } from '../apps/web/src/components/workspace/resource-form-model';
import {
  CDN_AND_FIREWALL,
  CDN_CACHE_MODES,
  CDN_CLEAR_NOTE,
  CDN_CLEAR_PERMISSION,
  CDN_DEFAULT_LIFETIME,
  CDN_NEEDS_DOMAIN,
  CDN_NEEDS_PUBLIC,
  CDN_NOTE,
  CDN_WITH_FIREWALL,
  DEFAULT_CDN_VALUES,
  FIREWALL_WITH_CDN,
  buildCdnSpec,
  cdnFormProblem,
  cdnLifetimeProblem,
  cdnLifetimeWords,
  cdnSummary,
  initialCdnValues,
  lifetimeFromSeconds,
  lifetimeToSeconds,
  reconcileCdn,
  sameCdn,
} from '../apps/web/src/components/services/cdn-model';
import { ALL_CHECKED_PERMISSIONS } from '../packages/core/src/gcp-permissions';
import { accessAnswer, deniedReason } from './project-access-fixtures';

const specOf = (name: string, spec: Record<string, unknown> = {}) => ({
  name,
  port: 8080,
  cpuPreset: '1',
  memoryPreset: '512Mi',
  minInstances: 0,
  maxInstances: 3,
  computeDriver: 'cloud_run',
  ingress: 'public',
  ...spec,
});

function stubAccess(options: { missing?: readonly string[]; extraFetch?: (url: string, init?: RequestInit) => Promise<Response> | Response } = {}) {
  const missing = new Set(options.missing ?? []);
  const granted = [...new Set([...ALL_CHECKED_PERMISSIONS, CDN_CLEAR_PERMISSION])].filter(p => !missing.has(p));
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    if (url.includes('/access')) {
      const answer = accessAnswer({ granted, projectId: 'p' });
      return Response.json({ ...answer, access: { ...answer.access, granted } });
    }
    if (options.extraFetch) return options.extraFetch(url, init);
    return Response.json({});
  }));
}

function makeWorkspace(spec: Record<string, unknown>, saveResource = vi.fn(async (_kind: string, _spec: Record<string, unknown>) => {})) {
  const site = {
    id: 'svc-site',
    organizationId: 'org-1',
    environmentId: 'env-1',
    resourceType: 'service',
    name: 'site',
    computeDriver: 'cloud_run',
    consoleUrl: null,
    status: 'healthy',
    spec: specOf('site', spec),
    appliedSpec: specOf('site', spec),
    createdAt: '2026-12-01T00:00:00.000Z',
    updatedAt: '2026-12-01T00:00:00.000Z',
  } as unknown as WorkspaceResource['managed'] & object;
  const resource: WorkspaceResource = {
    key: 'managed:svc-site',
    id: 'svc-site',
    origin: 'managed',
    kind: 'service',
    name: 'site',
    region: 'us-central1',
    status: 'healthy',
    statusLabel: 'Live',
    tone: 'success',
    provisioned: true,
    busy: false,
    lastError: null,
    consoleUrl: null,
    managed: site,
    updatedAt: '2026-12-01T00:00:00.000Z',
  };
  workspaceState.current = {
    target: { id: 'target-1', organizationId: 'org-1', projectId: 'p', displayName: 'P', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [] },
    environment: { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: 'target-1', name: 'dev', protectionTier: 'standard' },
    protectedEnvironment: false,
    managed: [site],
    external: [],
    ownershipChanges: [],
    operations: [],
    locked: false,
    lockReason: null,
    saveResource,
    closeForm: vi.fn(),
    openForm: vi.fn(),
    askRemove: vi.fn(),
    openAdopt: vi.fn(),
    openRelease: vi.fn(),
    rotate: vi.fn(),
    runOperation: vi.fn(),
    notify: vi.fn(),
    openActivity: vi.fn(),
    liveDatabaseStates: {},
    form: { kind: 'service', resource },
  } as unknown as WorkspaceValue;
  return { resource, saveResource };
}

function renderForm(spec: Record<string, unknown>) {
  const { saveResource } = makeWorkspace(spec);
  render(<ProjectAccessProvider cloudTargetId="target-1" project="P"><ResourceFormSheet /></ProjectAccessProvider>);
  return saveResource;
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

describe('CDN form model', () => {
  test('converts lifetimes between seconds and form units without losing precision', () => {
    expect(lifetimeFromSeconds(60)).toEqual({ lifetimeValue: '1', lifetimeUnit: 'minutes' });
    expect(lifetimeFromSeconds(90)).toEqual({ lifetimeValue: '90', lifetimeUnit: 'seconds' });
    expect(lifetimeFromSeconds(900)).toEqual({ lifetimeValue: '15', lifetimeUnit: 'minutes' });
    expect(lifetimeFromSeconds(3600)).toEqual({ lifetimeValue: '1', lifetimeUnit: 'hours' });
    expect(lifetimeFromSeconds(86_400)).toEqual({ lifetimeValue: '24', lifetimeUnit: 'hours' });

    for (const seconds of [60, 90, 300, 900, 3600, 5400, 86_400]) {
      const form = lifetimeFromSeconds(seconds);
      expect(lifetimeToSeconds(form.lifetimeValue, form.lifetimeUnit)).toBe(seconds);
    }
    expect(lifetimeToSeconds('', 'minutes')).toBeNull();
    expect(lifetimeToSeconds('1.5', 'hours')).toBeNull();
    expect(lifetimeToSeconds('-5', 'minutes')).toBeNull();
  });

  test('enforces CDN_LIMITS with plain validation messages', () => {
    expect(cdnLifetimeProblem('60', 'seconds')).toBeNull();
    expect(cdnLifetimeProblem('1', 'minutes')).toBeNull();
    expect(cdnLifetimeProblem('24', 'hours')).toBeNull();
    expect(cdnLifetimeProblem('86400', 'seconds')).toBeNull();

    expect(cdnLifetimeProblem('59', 'seconds')).toBe('Keep copies for at least 1 minute (60 seconds).');
    expect(cdnLifetimeProblem('0', 'minutes')).toBe('Keep copies for at least 1 minute (60 seconds).');
    expect(cdnLifetimeProblem('25', 'hours')).toBe('Keep copies for at most 24 hours (86,400 seconds).');
    expect(cdnLifetimeProblem('1441', 'minutes')).toBe('Keep copies for at most 24 hours (86,400 seconds).');
    expect(cdnLifetimeProblem('86401', 'seconds')).toBe('Keep copies for at most 24 hours (86,400 seconds).');
    expect(cdnLifetimeProblem('', 'hours')).toContain('whole number');
    expect(cdnLifetimeProblem('2.5', 'hours')).toContain('whole number');
  });

  test('sends explicit cdn object or null on save for every case', () => {
    // Off -> explicit null.
    const offValues = initialValues(undefined, specOf('site', { allowUnauthenticated: true, domains: ['example.com'] }));
    expect(buildSpec('service', offValues).cdn).toBeNull();

    // Static with default lifetime (1 hour) -> omits lifetime.
    const defaultStatic = initialValues(undefined, specOf('site', {
      allowUnauthenticated: true,
      domains: ['example.com'],
      cdn: { cache: 'static' },
    }));
    expect(defaultStatic.cdn).toEqual({ enabled: true, cache: 'static', lifetimeValue: '1', lifetimeUnit: 'hours' });
    expect(validate('service', defaultStatic)).toBeNull();
    expect(buildSpec('service', defaultStatic).cdn).toEqual({ cache: 'static' });
    expect(buildSpec('service', defaultStatic).cdn).not.toHaveProperty('lifetime');

    // Static with non-default lifetime -> sends lifetime in seconds.
    const customStatic = initialValues(undefined, specOf('site', {
      allowUnauthenticated: true,
      domains: ['example.com'],
      cdn: { cache: 'static', lifetime: 900 },
    }));
    expect(customStatic.cdn).toEqual({ enabled: true, cache: 'static', lifetimeValue: '15', lifetimeUnit: 'minutes' });
    expect(validate('service', customStatic)).toBeNull();
    expect(buildSpec('service', customStatic).cdn).toEqual({ cache: 'static', lifetime: 900 });

    // Marked -> never sends lifetime.
    const marked = buildCdnSpec(
      { enabled: true, cache: 'marked', lifetimeValue: '15', lifetimeUnit: 'minutes' },
      { hasDomains: true, isPublic: true },
    );
    expect(marked).toEqual({ cache: 'marked' });
    expect(marked).not.toHaveProperty('lifetime');

    // Missing domain or not Public -> sends null.
    expect(buildSpec('service', { ...customStatic, domains: '' }).cdn).toBeNull();
    expect(buildSpec('service', { ...customStatic, exposure: 'authenticated' }).cdn).toBeNull();
    expect(buildSpec('service', { ...customStatic, exposure: 'internal' }).cdn).toBeNull();
  });

  test('reconciles caching off when the last domain goes or the service stops being Public', () => {
    const active = initialCdnValues({ cdn: { cache: 'static', lifetime: 600 } });
    expect(reconcileCdn(active, { hasDomains: true, isPublic: true })).toEqual({ cdn: active, clearedReason: null });
    expect(reconcileCdn(active, { hasDomains: false, isPublic: true })).toEqual({
      cdn: { ...active, enabled: false },
      clearedReason: 'no_domains',
    });
    expect(reconcileCdn(active, { hasDomains: true, isPublic: false })).toEqual({
      cdn: { ...active, enabled: false },
      clearedReason: 'not_public',
    });
    expect(reconcileCdn(DEFAULT_CDN_VALUES, { hasDomains: false, isPublic: false })).toEqual({
      cdn: DEFAULT_CDN_VALUES,
      clearedReason: null,
    });
  });

  test('refuses caching with firewall rules and compares canonical lifetimes', () => {
    const active = { enabled: true, cache: 'static' as const, lifetimeValue: '1', lifetimeUnit: 'hours' as const };
    expect(cdnFormProblem(active, { hasDomains: true, isPublic: true, hasFirewall: true })).toBe(CDN_AND_FIREWALL);
    expect(cdnFormProblem(active, { hasDomains: false, isPublic: true, hasFirewall: false })).toBe(CDN_NEEDS_DOMAIN);
    expect(cdnFormProblem(active, { hasDomains: true, isPublic: false, hasFirewall: false })).toBe(CDN_NEEDS_PUBLIC);
    expect(sameCdn({ cache: 'static' }, { cache: 'static', lifetime: CDN_DEFAULT_LIFETIME })).toBe(true);
    expect(sameCdn({ cache: 'static', lifetime: 300 }, { cache: 'static', lifetime: 600 })).toBe(false);
    expect(sameCdn({ cache: 'marked' }, null)).toBe(false);
  });
});

describe('Settings: Caching section', () => {
  beforeEach(() => stubAccess());

  test('is disabled without a domain on a Public service and enables once a domain is typed', async () => {
    renderForm({ allowUnauthenticated: true });
    const domainsField = await screen.findByTestId('service-domains') as HTMLTextAreaElement;
    await waitFor(() => expect(domainsField.disabled).toBe(false));

    expect(screen.getByTestId('cdn-disabled-reason').textContent).toBe(CDN_NEEDS_DOMAIN);
    const toggle = screen.getByTestId('cdn-enabled-switch') as HTMLButtonElement;
    expect(toggle.disabled).toBe(true);

    fireEvent.change(domainsField, { target: { value: 'example.com' } });
    expect(screen.queryByTestId('cdn-disabled-reason')).toBeNull();
    expect(toggle.disabled).toBe(false);
  });

  test('is disabled when the service is not Public', async () => {
    renderForm({ domains: ['example.com'] });
    await screen.findByTestId('cdn-section');
    expect(screen.getByTestId('cdn-disabled-reason').textContent).toBe(CDN_NEEDS_PUBLIC);
    expect((screen.getByTestId('cdn-enabled-switch') as HTMLButtonElement).disabled).toBe(true);
  });

  test('shows mode choices, CDN_NOTE, lifetime validation, and saves static or marked settings', async () => {
    const saveResource = renderForm({ allowUnauthenticated: true, domains: ['example.com'] });
    const toggle = await screen.findByTestId('cdn-enabled-switch') as HTMLButtonElement;
    await waitFor(() => expect(toggle.disabled).toBe(false));

    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    expect(screen.getByTestId('cdn-note').textContent).toBe(CDN_NOTE);
    expect(screen.getByTestId('cdn-section').textContent).toContain(CDN_CACHE_MODES.static.label);
    expect(screen.getByTestId('cdn-section').textContent).toContain(CDN_CACHE_MODES.marked.label);

    // Invalid lifetime shows inline plain validation and blocks submit.
    fireEvent.change(screen.getByTestId('cdn-lifetime-value'), { target: { value: '25' } });
    expect(screen.getByTestId('cdn-lifetime-error').textContent).toBe('Keep copies for at most 24 hours (86,400 seconds).');
    submit();
    expect(saveResource).not.toHaveBeenCalled();

    // Valid custom lifetime: 15 minutes -> 900 seconds.
    fireEvent.change(screen.getByTestId('cdn-lifetime-unit'), { target: { value: 'minutes' } });
    fireEvent.change(screen.getByTestId('cdn-lifetime-value'), { target: { value: '15' } });
    expect(screen.queryByTestId('cdn-lifetime-error')).toBeNull();
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0][1]).toMatchObject({
      domains: ['example.com'],
      cdn: { cache: 'static', lifetime: 900 },
    });

    // Switching to marked hides lifetime, keeps CDN_NOTE, and sends { cache: 'marked' }.
    fireEvent.click(screen.getByTestId('cdn-mode-marked'));
    expect(screen.queryByTestId('cdn-lifetime-value')).toBeNull();
    expect(screen.getByTestId('cdn-note').textContent).toBe(CDN_NOTE);
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(2));
    expect(saveResource.mock.calls[1][1]).toMatchObject({
      domains: ['example.com'],
      cdn: { cache: 'marked' },
    });
    expect((saveResource.mock.calls[1][1] as { cdn: Record<string, unknown> }).cdn).not.toHaveProperty('lifetime');
  });

  test('turns caching off with a visible sentence when the last domain is removed and sends cdn: null', async () => {
    const saveResource = renderForm({
      allowUnauthenticated: true,
      domains: ['example.com'],
      cdn: { cache: 'static', lifetime: 600 },
    });
    const domainsField = await screen.findByTestId('service-domains') as HTMLTextAreaElement;
    await waitFor(() => expect(domainsField.disabled).toBe(false));
    expect(screen.getByTestId('cdn-enabled-switch').getAttribute('aria-checked')).toBe('true');

    fireEvent.change(domainsField, { target: { value: '' } });
    expect(screen.getByTestId('cdn-enabled-switch').getAttribute('aria-checked')).toBe('false');
    expect(screen.getByTestId('cdn-cleared-notice').textContent)
      .toBe('Caching was turned off when the last domain was removed. Save changes to turn it off in Google Cloud.');

    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0][1]).toMatchObject({ domains: [], cdn: null });
  });

  test('turns caching off with a visible sentence when the service stops being Public and sends cdn: null', async () => {
    const saveResource = renderForm({
      allowUnauthenticated: true,
      domains: ['example.com'],
      cdn: { cache: 'marked' },
    });
    await screen.findByTestId('cdn-enabled-switch');
    expect(screen.getByTestId('cdn-enabled-switch').getAttribute('aria-checked')).toBe('true');

    const reach = screen.getByRole('group', { name: 'Who can reach it' });
    fireEvent.click(within(reach).getByRole('radio', { name: /^Authenticated/ }));

    expect(screen.getByTestId('cdn-enabled-switch').getAttribute('aria-checked')).toBe('false');
    expect(screen.getByTestId('cdn-cleared-notice').textContent)
      .toBe('Caching was turned off because only a Public service can cache answers. Save changes to turn it off in Google Cloud.');

    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0][1]).toMatchObject({ domains: ['example.com'], cdn: null });
  });

  test('disables caching when firewall rules are set, and disables firewall rules when caching is on', async () => {
    renderForm({
      allowUnauthenticated: true,
      domains: ['example.com'],
      firewall: { rules: [{ action: 'block', match: 'ip', ranges: ['203.0.113.7'] }], otherwise: 'allow' },
    });
    await screen.findByTestId('cdn-section');
    expect(screen.getByTestId('cdn-disabled-reason').textContent).toBe(CDN_WITH_FIREWALL);
    expect((screen.getByTestId('cdn-enabled-switch') as HTMLButtonElement).disabled).toBe(true);

    cleanup();
    renderForm({
      allowUnauthenticated: true,
      domains: ['example.com'],
      cdn: { cache: 'static' },
    });
    await screen.findByTestId('firewall-rules-section');
    expect(screen.getByTestId('firewall-cdn-conflict').textContent).toBe(FIREWALL_WITH_CDN);
    expect((screen.getByTestId('firewall-add-rule') as HTMLButtonElement).disabled).toBe(true);
  });
});

describe('Service detail page caching summary and Clear the cache', () => {
  const lbResponse = (overrides: Record<string, unknown> = {}) => ({
    address: '203.0.113.7',
    dnsZone: null,
    waitingForChange: [],
    domainsOnly: false,
    observedAt: '2026-12-31T10:00:00.000Z',
    consoleUrl: 'https://console.cloud.google.com/net-services/loadbalancing/list/loadBalancers?project=p',
    domains: [{ domain: 'example.com', certificate: 'active', detail: null }],
    ...overrides,
  });

  test('shows mode and lifetime in words, and hides Clear the cache until applied', async () => {
    stubAccess({ extraFetch: () => Response.json(lbResponse()) });
    const saved = specOf('site', { allowUnauthenticated: true, domains: ['example.com'], cdn: { cache: 'static', lifetime: 900 } });
    const appliedWithoutCdn = specOf('site', { allowUnauthenticated: true, domains: ['example.com'] });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <LoadBalancerDomainsPanel resourceId="svc-1" disconnected={false} managedSpec={saved} appliedSpec={appliedWithoutCdn} />
      </ProjectAccessProvider>,
    );
    await screen.findByTestId('load-balancer-address');

    expect(screen.getByTestId('service-cdn-mode').textContent).toBe(`${CDN_CACHE_MODES.static.label}.`);
    expect(screen.getByTestId('service-cdn-lifetime').textContent).toBe(`Keep copies for: ${cdnLifetimeWords(900)}.`);
    expect(screen.getByTestId('service-cdn-pending').textContent).toContain('Saved on this service and not applied yet.');
    expect(screen.queryByTestId('cdn-clear-button')).toBeNull();
  });

  test('confirms, shows progress, calls cache-clear with no body, and shows success', async () => {
    let resolveClear!: (response: Response) => void;
    const clearRequests: Array<{ url: string; method?: string; body?: BodyInit | null }> = [];
    stubAccess({
      extraFetch: (url, init) => {
        if (url.endsWith('/cache-clear')) {
          clearRequests.push({ url, method: init?.method, body: init?.body });
          return new Promise<Response>(resolve => {
            resolveClear = resolve;
          });
        }
        return Response.json(lbResponse());
      },
    });
    const applied = specOf('site', { allowUnauthenticated: true, domains: ['example.com'], cdn: { cache: 'marked' } });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <LoadBalancerDomainsPanel resourceId="svc-1" disconnected={false} managedSpec={applied} appliedSpec={applied} />
      </ProjectAccessProvider>,
    );
    await screen.findByTestId('load-balancer-address');
    expect(screen.getByTestId('service-cdn-mode').textContent).toBe(`${CDN_CACHE_MODES.marked.label}.`);
    expect(screen.queryByTestId('service-cdn-lifetime')).toBeNull();

    const trigger = screen.getByTestId('cdn-clear-button') as HTMLButtonElement;
    await waitFor(() => expect(trigger.disabled).toBe(false));
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain(
      "Google drops every cached copy for this service's domains. The next visitors are served by the service again. Google limits how often you can clear the cache; if it refuses, wait a minute and try again.",
    );

    const confirmButton = within(dialog).getByRole('button', { name: 'Clear the cache' });
    fireEvent.click(confirmButton);
    await waitFor(() => expect(within(dialog).getByRole('button', { name: /Clearing cache/ })).toBeTruthy());
    expect(clearRequests).toEqual([{ url: '/api/services/managed/svc-1/cache-clear', method: 'POST', body: undefined }]);

    resolveClear(Response.json({ hosts: ['example.com'], requestedAt: '2026-12-31T10:05:00.000Z' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByTestId('service-cdn-clear-success').textContent).toBe(CDN_CLEAR_NOTE);
  });

  test('shows the partial-clear message instead of the plain success note when some domains were not cleared', async () => {
    const partialMessage = 'Google is dropping the cached copies of example.com, but not of www.example.com. Google is already clearing many cached copies in this project. Try again in a minute.';
    stubAccess({
      extraFetch: url => {
        if (url.endsWith('/cache-clear')) {
          return Response.json({
            hosts: ['example.com'],
            requestedAt: '2026-12-31T10:05:00.000Z',
            notCleared: [{ host: 'www.example.com', code: 'rate_limited', message: 'Google is already clearing many cached copies in this project. Try again in a minute.' }],
            message: partialMessage,
          });
        }
        return Response.json(lbResponse({
          domains: [
            { domain: 'example.com', certificate: 'active', detail: null },
            { domain: 'www.example.com', certificate: 'active', detail: null },
          ],
        }));
      },
    });
    const applied = specOf('site', { allowUnauthenticated: true, domains: ['example.com', 'www.example.com'], cdn: { cache: 'static' } });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <LoadBalancerDomainsPanel resourceId="svc-1" disconnected={false} managedSpec={applied} appliedSpec={applied} />
      </ProjectAccessProvider>,
    );
    await screen.findByTestId('load-balancer-address');

    const trigger = screen.getByTestId('cdn-clear-button') as HTMLButtonElement;
    await waitFor(() => expect(trigger.disabled).toBe(false));
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear the cache' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(screen.getByTestId('service-cdn-clear-partial').textContent).toBe(partialMessage);
    expect(screen.queryByTestId('service-cdn-clear-success')).toBeNull();
  });

  test('shows the error sentence from the API when clearing the cache fails', async () => {
    stubAccess({
      extraFetch: url => {
        if (url.endsWith('/cache-clear')) {
          return Response.json({ error: 'Google allows only a few cache clears a minute. Wait a minute and try again.' }, { status: 429 });
        }
        return Response.json(lbResponse());
      },
    });
    const applied = specOf('site', { allowUnauthenticated: true, domains: ['example.com'], cdn: { cache: 'static' } });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <LoadBalancerDomainsPanel resourceId="svc-1" disconnected={false} managedSpec={applied} appliedSpec={applied} />
      </ProjectAccessProvider>,
    );
    await screen.findByTestId('load-balancer-address');

    const trigger = screen.getByTestId('cdn-clear-button') as HTMLButtonElement;
    await waitFor(() => expect(trigger.disabled).toBe(false));
    fireEvent.click(trigger);

    const dialog = await screen.findByRole('dialog');
    fireEvent.click(within(dialog).getByRole('button', { name: 'Clear the cache' }));
    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toBe('Google allows only a few cache clears a minute. Wait a minute and try again.');
  });

  test('disables Clear the cache with the permission sentence when lacking CDN_CLEAR_PERMISSION', async () => {
    stubAccess({
      missing: [CDN_CLEAR_PERMISSION],
      extraFetch: () => Response.json(lbResponse()),
    });
    const applied = specOf('site', { allowUnauthenticated: true, domains: ['example.com'], cdn: { cache: 'static' } });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <LoadBalancerDomainsPanel resourceId="svc-1" disconnected={false} managedSpec={applied} appliedSpec={applied} />
      </ProjectAccessProvider>,
    );
    await screen.findByTestId('load-balancer-address');

    const trigger = screen.getByTestId('cdn-clear-button') as HTMLButtonElement;
    const expectedReason = deniedReason(CDN_CLEAR_PERMISSION, 'P');
    await waitFor(() => expect(trigger.closest('[data-gated="true"]')?.getAttribute('title')).toBe(expectedReason));
    expect(trigger.disabled || trigger.getAttribute('aria-disabled') === 'true').toBe(true);
  });

  test('shows Caching summary in the service list row', async () => {
    stubAccess();
    const { resource } = makeWorkspace({
      allowUnauthenticated: true,
      domains: ['example.com'],
      cdn: { cache: 'static', lifetime: 1800 },
    });
    render(
      <ProjectAccessProvider cloudTargetId="target-1" project="P">
        <ul><ResourceRow resource={resource} /></ul>
      </ProjectAccessProvider>,
    );
    expect(screen.getByText(`Caching: ${cdnSummary({ cache: 'static', lifetime: 1800 })}`)).toBeTruthy();
  });
});
