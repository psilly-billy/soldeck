// @vitest-environment jsdom
/**
 * Domain firewall rules (Google Cloud Armor): pure form model, service form section, permission
 * and domain gates, run.app warning, detail page summary, and recovery wording.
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
import { LoadBalancerDomainsPanel } from '../apps/web/src/components/services/load-balancer-domains';
import { buildSpec, initialValues, validate } from '../apps/web/src/components/workspace/resource-form-model';
import {
  EMPTY_FIREWALL_VALUES,
  FIREWALL_LIMITS,
  FIREWALL_PERMISSION,
  FIREWALL_RUN_APP_NOTE,
  buildFirewallSpec,
  firewallFormProblem,
  firewallOtherwiseProblem,
  firewallRateLimitProblem,
  firewallRuleRowProblem,
  formatFirewallOtherwise,
  formatFirewallRateLimit,
  formatFirewallRuleInWords,
  initialFirewallValues,
  isValidIpOrCidr,
  moveFirewallRule,
  parseFirewallRanges,
  reconcileFirewallWithDomains,
} from '../apps/web/src/components/services/firewall-rules-model';
import { recoverySummary } from '../apps/web/src/components/workspace/recovery-summary';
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

/**
 * Stubs project access with explicit permissions, including `FIREWALL_PERMISSION` by default even
 * before `ALL_CHECKED_PERMISSIONS` carries it.
 */
function stubAccess(options: { missing?: readonly string[] } = {}) {
  const missing = new Set(options.missing ?? []);
  const granted = [...new Set([...ALL_CHECKED_PERMISSIONS, FIREWALL_PERMISSION])].filter(p => !missing.has(p));
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
    if (String(input).includes('/access')) {
      const answer = accessAnswer({ granted, projectId: 'p' });
      return Response.json({ ...answer, access: { ...answer.access, granted } });
    }
    return Response.json({});
  }));
}

function renderForm(spec: Record<string, unknown>) {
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
  const saveResource = vi.fn(async (_kind: string, _spec: Record<string, unknown>) => {});
  workspaceState.current = {
    target: { id: 'target-1', organizationId: 'org-1', projectId: 'p', displayName: 'P', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [] },
    environment: { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: 'target-1', name: 'dev', protectionTier: 'standard' },
    protectedEnvironment: false,
    managed: [site],
    external: [],
    locked: false,
    lockReason: null,
    saveResource,
    closeForm: vi.fn(),
    liveDatabaseStates: {},
    form: { kind: 'service', resource },
  } as unknown as WorkspaceValue;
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

describe('firewall form model', () => {
  test('parses comma- and line-separated addresses and ranges, trimming and deduplicating', () => {
    expect(parseFirewallRanges(' 203.0.113.7, 198.51.100.0/24\n203.0.113.7\r\n2001:db8::/32 , ')).toEqual([
      '203.0.113.7',
      '198.51.100.0/24',
      '2001:db8::/32',
    ]);
    expect(parseFirewallRanges(' , \n ')).toEqual([]);
  });

  test('validates IPv4 and IPv6 addresses and CIDR ranges', () => {
    for (const valid of ['203.0.113.7', '198.51.100.0/24', '0.0.0.0/0', '2001:db8::1', '::1', '2001:db8::/32', '::/0']) {
      expect(isValidIpOrCidr(valid), valid).toBe(true);
    }
    for (const invalid of ['', '256.0.0.1', '01.2.3.4', '198.51.100.0/33', '2001:db8::/129', '2001:db8:::1', 'example.com', '1.2.3.4/24 extra']) {
      expect(isValidIpOrCidr(invalid), invalid).toBe(false);
    }
  });

  test('enforces all FIREWALL_LIMITS and rule invariants', () => {
    expect(firewallRuleRowProblem({ id: 'r1', action: 'allow', match: 'ip', rangesText: '', countries: [] }))
      .toContain('Enter at least one address or range');
    const eleven = Array.from({ length: FIREWALL_LIMITS.maxRangesPerRule + 1 }, (_, i) => `203.0.113.${i + 1}`).join('\n');
    expect(firewallRuleRowProblem({ id: 'r1', action: 'allow', match: 'ip', rangesText: eleven, countries: [] }))
      .toBe('Enter at most 10 addresses or ranges in one rule.');
    expect(firewallRuleRowProblem({ id: 'r1', action: 'block', match: 'ip', rangesText: 'not-an-ip', countries: [] }))
      .toContain('"not-an-ip" is not an address or range.');

    expect(firewallRuleRowProblem({ id: 'r2', action: 'block', match: 'country', rangesText: '', countries: [] }))
      .toBe('Choose at least one country for this rule.');
    expect(firewallRuleRowProblem({ id: 'r2', action: 'block', match: 'country', rangesText: '', countries: ['RO', 'DE', 'FR', 'IT', 'ES', 'PL'] }))
      .toBe('Choose at most 5 countries in one rule.');

    expect(firewallOtherwiseProblem({ rules: [], otherwise: 'block', rateLimit: '' }))
      .toContain('requires at least one Allow rule');
    expect(firewallOtherwiseProblem({
      rules: [{ id: 'r1', action: 'block', match: 'ip', rangesText: '203.0.113.7', countries: [] }],
      otherwise: 'block',
      rateLimit: '',
    })).toContain('requires at least one Allow rule');
    expect(firewallOtherwiseProblem({
      rules: [{ id: 'r1', action: 'allow', match: 'ip', rangesText: '203.0.113.7', countries: [] }],
      otherwise: 'block',
      rateLimit: '',
    })).toBeNull();

    expect(firewallRateLimitProblem('')).toBeNull();
    expect(firewallRateLimitProblem('10')).toBeNull();
    expect(firewallRateLimitProblem('10000')).toBeNull();
    expect(firewallRateLimitProblem('9')).toContain('10 to 10,000');
    expect(firewallRateLimitProblem('10001')).toContain('10 to 10,000');
    expect(firewallRateLimitProblem('12.5')).toContain('10 to 10,000');

    const elevenRules = Array.from({ length: FIREWALL_LIMITS.maxRules + 1 }, (_, i) => ({
      id: `r${i}`, action: 'allow' as const, match: 'ip' as const, rangesText: `203.0.113.${i + 1}`, countries: [],
    }));
    expect(firewallFormProblem({ rules: elevenRules, otherwise: 'allow', rateLimit: '' }, true))
      .toBe('Use at most 10 firewall rules.');
    expect(firewallFormProblem({
      rules: [{ id: 'r1', action: 'allow', match: 'ip', rangesText: '203.0.113.7', countries: [] }],
      otherwise: 'allow',
      rateLimit: '',
    }, false)).toBe('Add at least one domain to set firewall rules.');
  });

  test('reconciles firewall when the last domain is removed and reorders rules', () => {
    const active = {
      rules: [{ id: 'r1', action: 'block' as const, match: 'country' as const, rangesText: '', countries: ['RO'] }],
      otherwise: 'allow' as const,
      rateLimit: '300',
    };
    expect(reconcileFirewallWithDomains(active, true)).toEqual({ firewall: active, cleared: false });
    expect(reconcileFirewallWithDomains(active, false)).toEqual({ firewall: EMPTY_FIREWALL_VALUES, cleared: true });
    expect(reconcileFirewallWithDomains(EMPTY_FIREWALL_VALUES, false)).toEqual({ firewall: EMPTY_FIREWALL_VALUES, cleared: false });

    const moved = moveFirewallRule([
      { id: 'a', action: 'allow', match: 'ip', rangesText: '203.0.113.7', countries: [] },
      { id: 'b', action: 'block', match: 'country', rangesText: '', countries: ['DE'] },
    ], 1, 0);
    expect(moved.map(rule => rule.id)).toEqual(['b', 'a']);
  });

  test('sends explicit firewall object or null on save for every case', () => {
    const emptyValues = initialValues(undefined, specOf('site', { domains: ['example.com'] }));
    expect(buildSpec('service', emptyValues).firewall).toBeNull();

    const storedSpec = specOf('site', {
      domains: ['example.com'],
      firewall: {
        rules: [
          { action: 'allow', match: 'ip', ranges: ['203.0.113.7', '198.51.100.0/24'] },
          { action: 'block', match: 'country', countries: ['RO', 'DE'] },
        ],
        otherwise: 'block',
        rateLimit: 600,
      },
    });
    const loaded = initialValues(undefined, storedSpec);
    expect(initialFirewallValues(storedSpec).rules).toHaveLength(2);
    expect(validate('service', loaded)).toBeNull();
    expect(buildSpec('service', loaded).firewall).toEqual({
      rules: [
        { action: 'allow', match: 'ip', ranges: ['203.0.113.7', '198.51.100.0/24'] },
        { action: 'block', match: 'country', countries: ['RO', 'DE'] },
      ],
      otherwise: 'block',
      rateLimit: 600,
    });

    // Rate limit alone (no rules, otherwise allow) still sends a firewall object.
    expect(buildFirewallSpec({ rules: [], otherwise: 'allow', rateLimit: '120' }, true)).toEqual({
      rules: [],
      otherwise: 'allow',
      rateLimit: 120,
    });

    // Clearing the last domain or switching to Internal sends firewall: null.
    expect(buildSpec('service', { ...loaded, domains: '' }).firewall).toBeNull();
    expect(buildSpec('service', { ...loaded, exposure: 'internal' }).firewall).toBeNull();
  });

  test('formats rules with English country names, default action and rate limit', () => {
    expect(formatFirewallRuleInWords({ action: 'allow', match: 'ip', ranges: ['203.0.113.7', '198.51.100.0/24'] }))
      .toBe('Allow 203.0.113.7, 198.51.100.0/24');
    expect(formatFirewallRuleInWords({ action: 'block', match: 'country', countries: ['RO', 'DE'] }))
      .toBe('Block Romania, Germany');
    expect(formatFirewallOtherwise('allow')).toBe('Everything else: allowed');
    expect(formatFirewallOtherwise('block')).toBe('Everything else: blocked (403)');
    expect(formatFirewallRateLimit(600)).toBe('600 requests a minute per address (429 over the limit)');
  });
});

describe('Settings: Firewall rules section', () => {
  beforeEach(() => stubAccess());

  test('is disabled without a domain and enables once a domain is typed', async () => {
    renderForm({});
    const domainsField = await screen.findByTestId('service-domains') as HTMLTextAreaElement;
    await waitFor(() => expect(domainsField.disabled).toBe(false));

    expect(screen.getByTestId('firewall-no-domains').textContent).toBe('Add at least one domain above to set firewall rules.');
    expect((screen.getByTestId('firewall-add-rule') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('firewall-otherwise') as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByTestId('firewall-rate-limit') as HTMLInputElement).disabled).toBe(true);

    fireEvent.change(domainsField, { target: { value: 'example.com' } });
    expect(screen.queryByTestId('firewall-no-domains')).toBeNull();
    expect((screen.getByTestId('firewall-add-rule') as HTMLButtonElement).disabled).toBe(false);
    expect((screen.getByTestId('firewall-otherwise') as HTMLSelectElement).disabled).toBe(false);
    expect((screen.getByTestId('firewall-rate-limit') as HTMLInputElement).disabled).toBe(false);
  });

  test('builds ordered IP and country rules, shows names not codes, warns about run.app, and saves', async () => {
    const saveResource = renderForm({ domains: ['example.com'] });
    const addButton = await screen.findByTestId('firewall-add-rule') as HTMLButtonElement;
    await waitFor(() => expect(addButton.disabled).toBe(false));

    // Add first rule: Allow IP range.
    fireEvent.click(addButton);
    fireEvent.change(screen.getByTestId('firewall-rule-0-ranges'), { target: { value: '203.0.113.7, 198.51.100.0/24' } });

    // Warning shows because domainsOnly is off.
    expect(screen.getByTestId('firewall-run-app-warning').textContent).toBe(FIREWALL_RUN_APP_NOTE);

    // Add second rule: Block country picked by searching English name.
    fireEvent.click(addButton);
    fireEvent.change(screen.getByTestId('firewall-rule-1-action'), { target: { value: 'block' } });
    fireEvent.change(screen.getByTestId('firewall-rule-1-match'), { target: { value: 'country' } });

    const countrySearch = screen.getByTestId('firewall-rule-1-country-search');
    fireEvent.focus(countrySearch);
    fireEvent.change(countrySearch, { target: { value: 'Roman' } });
    const romaniaOption = screen.getByRole('option', { name: 'Romania' });
    expect(romaniaOption.textContent).toBe('Romania');
    fireEvent.click(romaniaOption);
    expect(screen.getByTestId('firewall-rule-1-country-RO').textContent).toContain('Romania');
    expect(screen.getByTestId('firewall-rule-1-country-RO').textContent).not.toContain('RO');

    // Move rule 2 up so it becomes rule 1.
    fireEvent.click(screen.getByRole('button', { name: 'Move rule 2 up' }));

    // Set rate limit and tick domainsOnly so the run.app warning clears.
    fireEvent.change(screen.getByTestId('firewall-rate-limit'), { target: { value: '600' } });
    fireEvent.click(screen.getByTestId('service-domains-only'));
    expect(screen.queryByTestId('firewall-run-app-warning')).toBeNull();

    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0][1]).toMatchObject({
      domains: ['example.com'],
      domainsOnly: true,
      firewall: {
        rules: [
          { action: 'block', match: 'country', countries: ['RO'] },
          { action: 'allow', match: 'ip', ranges: ['203.0.113.7', '198.51.100.0/24'] },
        ],
        otherwise: 'allow',
        rateLimit: 600,
      },
    });
  });

  test('clears firewall rules with a visible sentence when the last domain is removed and sends firewall: null', async () => {
    const saveResource = renderForm({
      domains: ['example.com'],
      firewall: {
        rules: [{ action: 'block', match: 'ip', ranges: ['203.0.113.7'] }],
        otherwise: 'allow',
      },
    });
    const domainsField = await screen.findByTestId('service-domains') as HTMLTextAreaElement;
    await waitFor(() => expect(domainsField.disabled).toBe(false));
    expect(screen.getByTestId('firewall-rule-0')).toBeTruthy();

    fireEvent.change(domainsField, { target: { value: '' } });
    expect(screen.queryByTestId('firewall-rule-0')).toBeNull();
    expect(screen.getByTestId('firewall-cleared-notice').textContent)
      .toContain('Firewall rules were cleared when the last domain was removed.');

    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0][1]).toMatchObject({
      domains: [],
      domainsOnly: false,
      firewall: null,
    });
  });

  test('is disabled with the exact permission sentence when the account lacks FIREWALL_PERMISSION', async () => {
    stubAccess({ missing: [FIREWALL_PERMISSION] });
    renderForm({ domains: ['example.com'] });
    await waitFor(() => expect(screen.getByTestId('firewall-denied').textContent).toBe(deniedReason(FIREWALL_PERMISSION, 'P')));
    expect((screen.getByTestId('firewall-add-rule') as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByTestId('firewall-otherwise') as HTMLSelectElement).disabled).toBe(true);
    expect((screen.getByTestId('firewall-rate-limit') as HTMLInputElement).disabled).toBe(true);
  });

  test('allows removing stored firewall rules even without FIREWALL_PERMISSION', async () => {
    stubAccess({ missing: [FIREWALL_PERMISSION] });
    const saveResource = renderForm({
      domains: ['example.com'],
      firewall: {
        rules: [{ action: 'block', match: 'ip', ranges: ['203.0.113.7'] }],
        otherwise: 'allow',
      },
    });
    await waitFor(() => expect(screen.getByTestId('firewall-denied').textContent).toContain(deniedReason(FIREWALL_PERMISSION, 'P')));
    expect((screen.getByTestId('firewall-add-rule') as HTMLButtonElement).disabled).toBe(true);

    const removeAll = screen.getByTestId('firewall-remove-all') as HTMLButtonElement;
    expect(removeAll.disabled).toBe(false);
    fireEvent.click(removeAll);
    expect(screen.getByTestId('firewall-removed-notice').textContent).toContain('Firewall rules will be removed when you save changes.');

    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0][1]).toMatchObject({
      domains: ['example.com'],
      firewall: null,
    });
  });
});

describe('Service detail page firewall summary', () => {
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

  test('shows rules in plain words with country names, default action, rate limit, and run.app warning when applicable', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(lbResponse({ domainsOnly: false }))));
    const spec = specOf('site', {
      domains: ['example.com'],
      domainsOnly: false,
      firewall: {
        rules: [
          { action: 'allow', match: 'ip', ranges: ['203.0.113.7', '198.51.100.0/24'] },
          { action: 'block', match: 'country', countries: ['RO', 'DE'] },
        ],
        otherwise: 'block',
        rateLimit: 600,
      },
    });
    render(<LoadBalancerDomainsPanel resourceId="svc-1" disconnected={false} managedSpec={spec} appliedSpec={spec} />);
    await screen.findByTestId('load-balancer-address');

    const summary = screen.getByTestId('service-firewall-summary');
    expect(summary.textContent).toContain('Allow 203.0.113.7, 198.51.100.0/24');
    expect(summary.textContent).toContain('Block Romania, Germany');
    expect(screen.getByTestId('service-firewall-otherwise').textContent).toBe('Everything else: blocked (403).');
    expect(screen.getByTestId('service-firewall-rate-limit').textContent)
      .toBe('Request limit: 600 requests a minute per address (429 over the limit).');
    expect(screen.getByTestId('service-firewall-run-app-warning').textContent).toBe(FIREWALL_RUN_APP_NOTE);
  });

  test('omits the run.app warning when the service answers only on its domains', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(lbResponse({ domainsOnly: true }))));
    const spec = specOf('site', {
      domains: ['example.com'],
      domainsOnly: true,
      firewall: {
        rules: [{ action: 'block', match: 'country', countries: ['RO'] }],
        otherwise: 'allow',
      },
    });
    render(<LoadBalancerDomainsPanel resourceId="svc-1" disconnected={false} managedSpec={spec} appliedSpec={spec} />);
    await screen.findByTestId('load-balancer-address');

    expect(screen.getByTestId('service-firewall-summary')).toBeTruthy();
    expect(screen.queryByTestId('service-firewall-run-app-warning')).toBeNull();
  });

  test('names a security policy failure in plain words in recovery summaries', () => {
    const result = recoverySummary({
      errorMessage: 'Error creating SecurityPolicy: googleapi: Error 403: Permission denied on google_compute_security_policy.firewall["site"]',
      subject: 'the Service site',
      verbing: 'updating',
      lookup: () => undefined,
    });
    expect(result.headline).toContain('Firewall rules site');
  });
});
