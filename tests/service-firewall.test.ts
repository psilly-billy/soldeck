import { describe, expect, it, test } from 'vitest';
import {
  InvalidManagedResource, parseServiceSpec, withKeptDomains, type OpenTofuEnvironment, type PlannedResource,
} from '../packages/core/src/managed-resources';
import {
  FIREWALL_BLOCKS_EVERYONE, FIREWALL_COUNTRIES, FIREWALL_KEEPS_DOMAIN, FIREWALL_LIMITS, FIREWALL_NEEDS_DOMAIN, FIREWALL_PERMISSION,
  FIREWALL_PLAN_LABEL, firewallFromPolicyRules, firewallPolicyRuleCount, firewallWords, withKeptFirewall, type ServiceFirewall,
} from '../packages/core/src/service-firewall';
import { normalizeFirewallRange } from '../packages/core/src/firewall-ranges';
import { ALL_CHECKED_PERMISSIONS } from '../packages/core/src/gcp-permissions';
import { environmentRecordsFieldPaths } from '../packages/core/src/project-records';
import { estimateResourceCost, FIREWALL_BY_USE, isUnpriced } from '../packages/core/src/cost-estimate';
import { GLOBAL_PRICES } from '../packages/core/src/gcp-prices';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import { planNameMap, planResourceLabel, planResourceName } from '../apps/worker/src/plan-names';
import { describePlannedSettings, plannedSettingsByAddress, type PlanResourceChange } from '../apps/worker/src/plan-setting-changes';
import { describeOutsideChanges, withoutOwnFirewallDrift } from '../apps/worker/src/outside-changes';
import { describeResourceChange } from '../apps/worker/src/opentofu-change-descriptions';
import { moduleFiles } from '../packages/gcp/src/structural-plan-bundle';

// Firewall rules of a service's domains: one Cloud Armor policy per service, attached to its backend
// on the environment's load balancer (infra/opentofu/serverless-core/firewall.tf).

const site = {
  name: 'shop-web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, ingress: 'public',
  computeDriver: 'cloud_run', domains: ['www.example.com'],
} as const;
const blockRange: ServiceFirewall = { rules: [{ action: 'block', match: 'ip', ranges: ['198.51.100.0/24'] }], otherwise: 'allow' };

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'web',
};
const web = (firewall?: unknown, domains: readonly string[] = site.domains): PlannedResource => ({
  id: 'web', resourceType: 'service', spec: parseServiceSpec({ ...site, domains, ...(firewall === undefined ? {} : { firewall }) }),
});

describe('parsing a firewall', () => {
  it('keeps rules in order, ranges in one written form, each once and sorted, and countries sorted', () => {
    const spec = parseServiceSpec({ ...site, firewall: {
      rules: [
        { action: 'allow', match: 'country', countries: ['RO', 'DE', 'RO'] },
        { action: 'block', match: 'ip', ranges: ['2001:DB8:0:0:0:0:0:1', '198.51.100.7/24', ' 203.0.113.7/32 ', '10.0.0.1', '198.51.100.0/24'] },
      ],
      otherwise: 'block', rateLimit: 600,
    } });
    expect(spec.firewall).toEqual({
      rules: [
        { action: 'allow', match: 'country', countries: ['DE', 'RO'] },
        { action: 'block', match: 'ip', ranges: ['10.0.0.1', '198.51.100.0/24', '203.0.113.7', '2001:db8::1'] },
      ],
      otherwise: 'block', rateLimit: 600,
    });
  });

  it('writes addresses and ranges in one form and refuses anything else', () => {
    expect(normalizeFirewallRange('2001:0db8:0000:0000:0001:0000:0000:0000/64')).toBe('2001:db8::/64');
    expect(normalizeFirewallRange('2001:db8:0:0:1:0:0:1')).toBe('2001:db8::1:0:0:1');
    expect(normalizeFirewallRange('::ffff:192.0.2.1')).toBe('::ffff:c000:201');
    expect(normalizeFirewallRange('::/0')).toBe('::/0');
    expect(normalizeFirewallRange('0.0.0.0/0')).toBe('0.0.0.0/0');
    expect(normalizeFirewallRange('fe80::1/128')).toBe('fe80::1');
    for (const bad of ['*', '256.1.1.1', '1.2.3', '01.2.3.4', '1.2.3.4/33', '1.2.3.4/', '::1/129', '1:2:3:4:5:6:7:8:9', '1::2::3',
      'example.com', '1.2.3.4/24/1', ':1', 'gggg::1']) {
      expect(normalizeFirewallRange(bad), bad).toBeNull();
      expect(() => parseServiceSpec({ ...site, firewall: { rules: [{ action: 'block', match: 'ip', ranges: [bad] }], otherwise: 'allow' } }), bad)
        .toThrow(/is not an address or range/);
    }
  });

  it('refuses unknown countries, too many of anything, a bad rate limit and unknown fields', () => {
    const rule = (extra: object) => ({ ...site, firewall: { rules: [{ action: 'block', match: 'country', countries: ['RO'], ...extra }], otherwise: 'allow' } });
    for (const countries of [['XX'], ['ro'], ['ROU'], [], ['RO', 'DE', 'FR', 'IT', 'ES', 'PT']]) {
      expect(() => parseServiceSpec(rule({ countries })), JSON.stringify(countries)).toThrow(InvalidManagedResource);
    }
    expect(() => parseServiceSpec(rule({ ranges: ['10.0.0.1'] }))).toThrow(/cannot list addresses/);
    expect(() => parseServiceSpec(rule({ note: 'x' }))).toThrow(/unknown field/);
    expect(() => parseServiceSpec(rule({ action: 'deny' }))).toThrow(/must allow or block/);
    const ranges = Array.from({ length: FIREWALL_LIMITS.maxRangesPerRule + 1 }, (_, index) => `10.0.0.${index}`);
    expect(() => parseServiceSpec({ ...site, firewall: { rules: [{ action: 'block', match: 'ip', ranges }], otherwise: 'allow' } })).toThrow(/1 to 10/);
    const rules = Array.from({ length: FIREWALL_LIMITS.maxRules + 1 }, () => blockRange.rules[0]);
    expect(() => parseServiceSpec({ ...site, firewall: { rules, otherwise: 'allow' } })).toThrow(/up to 10 firewall rules/);
    for (const rateLimit of [9, 10_001, 60.5, '60']) {
      expect(() => parseServiceSpec({ ...site, firewall: { ...blockRange, rateLimit } }), String(rateLimit)).toThrow(/request limit/);
    }
    expect(() => parseServiceSpec({ ...site, firewall: { ...blockRange, otherwise: 'maybe' } })).toThrow(/allowed or blocked/);
    expect(() => parseServiceSpec({ ...site, firewall: { ...blockRange, extra: true } })).toThrow(/unknown field/);
  });

  it('knows every country code by its English name', () => {
    expect(Object.keys(FIREWALL_COUNTRIES)).toHaveLength(249);
    expect(FIREWALL_COUNTRIES).toMatchObject({ RO: 'Romania', DE: 'Germany', US: 'United States', GB: 'United Kingdom' });
    expect(Object.keys(FIREWALL_COUNTRIES).every(code => /^[A-Z]{2}$/.test(code))).toBe(true);
  });

  it('stores nothing for a firewall that changes nothing, and refuses one without a domain or that blocks everyone', () => {
    expect(parseServiceSpec({ ...site, firewall: { rules: [], otherwise: 'allow' } })).not.toHaveProperty('firewall');
    expect(parseServiceSpec({ ...site, domains: [], firewall: { rules: [], otherwise: 'allow' } })).not.toHaveProperty('firewall');
    expect(parseServiceSpec({ ...site, firewall: null })).not.toHaveProperty('firewall');
    expect(() => parseServiceSpec({ ...site, domains: [], firewall: blockRange })).toThrow(FIREWALL_NEEDS_DOMAIN);
    expect(() => parseServiceSpec({ ...site, firewall: { ...blockRange, otherwise: 'block' } })).toThrow(FIREWALL_BLOCKS_EVERYONE);
    expect(() => parseServiceSpec({ ...site, firewall: { rules: [], otherwise: 'block' } })).toThrow(FIREWALL_BLOCKS_EVERYONE);
    // A rate limit alone is a firewall.
    expect(parseServiceSpec({ ...site, firewall: { rules: [], otherwise: 'allow', rateLimit: 60 } }).firewall)
      .toEqual({ rules: [], otherwise: 'allow', rateLimit: 60 });
  });
});

describe('saving a service with a firewall', () => {
  const stored = parseServiceSpec({ ...site, firewall: blockRange });

  it('keeps the stored firewall when a save leaves it out, and replaces or removes it when it is sent', () => {
    const deploy = { ...site, maxInstances: 5 };
    expect(withKeptFirewall(parseServiceSpec(deploy), deploy, stored)).toMatchObject({ maxInstances: 5, firewall: blockRange });
    const removed = { ...site, firewall: null };
    expect(withKeptFirewall(parseServiceSpec(removed), removed, stored)).not.toHaveProperty('firewall');
    const replaced = { ...site, firewall: { rules: [], otherwise: 'allow', rateLimit: 100 } };
    expect(withKeptFirewall(parseServiceSpec(replaced), replaced, stored).firewall).toEqual({ rules: [], otherwise: 'allow', rateLimit: 100 });
    expect(withKeptFirewall(parseServiceSpec(deploy), deploy, undefined)).not.toHaveProperty('firewall');
  });

  it('keeps it with the domains when a save leaves both out, as the database store applies them', () => {
    const deploy = { ...site, domains: undefined, maxInstances: 5 };
    const spec = withKeptFirewall(withKeptDomains(parseServiceSpec(deploy), deploy, stored), deploy, stored);
    expect(spec).toMatchObject({ domains: ['www.example.com'], firewall: blockRange });
  });

  it('refuses taking the last domain off while the firewall is kept, and allows it with the firewall removed in the same save', () => {
    const noDomains = { ...site, domains: [] };
    expect(() => withKeptFirewall(withKeptDomains(parseServiceSpec(noDomains), noDomains, stored), noDomains, stored)).toThrow(FIREWALL_KEEPS_DOMAIN);
    const both = { ...site, domains: [], firewall: null };
    expect(withKeptFirewall(withKeptDomains(parseServiceSpec(both), both, stored), both, stored)).not.toHaveProperty('firewall');
    // The form sends the firewall it shows: a firewall with no domain is refused with its own sentence.
    expect(() => parseServiceSpec({ ...site, domains: [], firewall: blockRange })).toThrow(FIREWALL_NEEDS_DOMAIN);
  });

  it('is kept in the records copy', () => {
    expect(environmentRecordsFieldPaths().filter(path => path.startsWith('service.spec.firewall'))).toEqual([
      'service.spec.firewall', 'service.spec.firewall.otherwise', 'service.spec.firewall.rateLimit', 'service.spec.firewall.rules',
      'service.spec.firewall.rules[]', 'service.spec.firewall.rules[].action', 'service.spec.firewall.rules[].countries',
      'service.spec.firewall.rules[].match', 'service.spec.firewall.rules[].ranges',
    ]);
  });

  it('asks Google once whether the account may create a Cloud Armor policy', () => {
    expect(FIREWALL_PERMISSION).toBe('compute.securityPolicies.create');
    expect(ALL_CHECKED_PERMISSIONS.filter(permission => permission === FIREWALL_PERMISSION)).toHaveLength(1);
  });
});

describe('the module variables', () => {
  it('passes the firewall of a service with domains, and nothing for one without', () => {
    const firewall = { rules: [...blockRange.rules, { action: 'allow', match: 'country', countries: ['RO'] }], otherwise: 'block', rateLimit: 600 };
    expect(buildOpenTofuVariables(environment, [web(firewall)]).services.web).toMatchObject({
      domains: ['www.example.com'],
      firewall: {
        rules: [
          { action: 'block', match: 'ip', ranges: ['198.51.100.0/24'] },
          { action: 'allow', match: 'country', countries: ['RO'] },
        ],
        otherwise: 'block', rate_limit: 600,
      },
    });
    expect(buildOpenTofuVariables(environment, [web()]).services.web).not.toHaveProperty('firewall');
    expect((buildOpenTofuVariables(environment, [web(blockRange)]).services.web as { firewall: object }).firewall).not.toHaveProperty('rate_limit');
  });

  it('ships firewall.tf with every plan', () => {
    expect(moduleFiles).toContain('firewall.tf');
  });
});

describe('the change preview', () => {
  /** A policy's rules as OpenTofu's plan writes them for `firewall` (firewall.tf). */
  const policyRules = (firewall: ServiceFirewall) => {
    const throttle = (count: number) => [{ conform_action: 'allow', exceed_action: 'deny(429)', enforce_on_key: 'IP',
      rate_limit_threshold: [{ count, interval_sec: 60 }] }];
    const all = [{ versioned_expr: 'SRC_IPS_V1', config: [{ src_ip_ranges: ['*'] }], expr: [] }];
    return [
      ...firewall.rules.map((rule, index) => ({
        // Odd for a throttle rule (firewall.tf): Google refuses to change a rule's kind in place.
        priority: 1000 + 2 * index + (rule.action === 'allow' && firewall.rateLimit !== undefined ? 1 : 0),
        action: rule.action === 'block' ? 'deny(403)' : firewall.rateLimit === undefined ? 'allow' : 'throttle',
        match: [rule.match === 'ip'
          ? { versioned_expr: 'SRC_IPS_V1', config: [{ src_ip_ranges: [...rule.ranges].reverse() }], expr: [] }
          : { versioned_expr: '', config: [], expr: [{ expression: rule.countries.map(code => `origin.region_code == '${code}'`).join(' || ') }] }],
        rate_limit_options: rule.action === 'allow' && firewall.rateLimit !== undefined ? throttle(firewall.rateLimit) : [],
      })),
      ...firewall.otherwise === 'allow' && firewall.rateLimit !== undefined
        ? [{ priority: 2147483646, action: 'throttle', match: all, rate_limit_options: throttle(firewall.rateLimit) }] : [],
      { priority: 2147483647, action: firewall.otherwise === 'block' ? 'deny(403)' : 'allow', match: all, rate_limit_options: [] },
    ].reverse();
  };
  const limited: ServiceFirewall = {
    rules: [{ action: 'allow', match: 'ip', ranges: ['198.51.100.0/24', '203.0.113.7'] }, { action: 'block', match: 'country', countries: ['DE', 'RO'] }],
    otherwise: 'allow', rateLimit: 600,
  };
  const change = (actions: string[], before: ServiceFirewall | null, after: ServiceFirewall | null): PlanResourceChange => ({
    address: 'google_compute_security_policy.firewall["web"]', mode: 'managed', type: 'google_compute_security_policy', name: 'firewall',
    index: 'web', change: {
      actions,
      before: before && { name: 'sdf-abc', description: 'managed-by=soldeck, service=shop-web', rule: policyRules(before) },
      after: after && { name: 'sdf-abc', description: 'managed-by=soldeck, service=shop-web', rule: policyRules(after) },
      after_unknown: {},
    },
  } as unknown as PlanResourceChange);

  it('reads back the firewall the module makes from the policy in the plan', () => {
    expect(firewallFromPolicyRules(policyRules(limited))).toEqual(limited);
    expect(firewallFromPolicyRules(policyRules(blockRange))).toEqual(blockRange);
    const blocked: ServiceFirewall = { rules: [{ action: 'allow', match: 'country', countries: ['RO'] }], otherwise: 'block', rateLimit: 60 };
    expect(firewallFromPolicyRules(policyRules(blocked))).toEqual(blocked);
    expect(firewallFromPolicyRules([{ priority: 5, action: 'allow' }])).toBeNull();
  });

  it('names the policy by its service, also from the plan alone, and says its rules in the words of the form', () => {
    expect(planResourceLabel('google_compute_security_policy', 'firewall')).toBe(FIREWALL_PLAN_LABEL);
    const created = change(['create'], null, limited);
    const names = planNameMap([], { resource_changes: [created] } as never);
    expect(`${planResourceLabel(created.type, created.name)} ${planResourceName(names, 'web', 'firewall')}`).toBe('Firewall rules of Service shop-web');
    expect(describeResourceChange(created as never, names)).toBe('create Firewall rules of Service shop-web');
    expect(describePlannedSettings(created)).toEqual([
      '  Firewall rules: Allow 198.51.100.0/24, 203.0.113.7; Block countries DE, RO; everything else allowed; 600 requests a minute per address',
    ]);
    expect(describePlannedSettings(change(['update'], limited, { ...limited, rules: [limited.rules[1]!], rateLimit: undefined } as ServiceFirewall)))
      .toEqual([`  Firewall rules: ${firewallWords(limited)} → Block countries DE, RO; everything else allowed`]);
  });

  it('says that the backend gets the policy attached', () => {
    const backend = {
      address: 'google_compute_backend_service.lb["web"]', mode: 'managed', type: 'google_compute_backend_service', name: 'lb', index: 'web',
      change: { actions: ['update'], before: { name: 'sdl-abc', security_policy: '' }, after: { name: 'sdl-abc', security_policy: 'projects/p/global/securityPolicies/sdf-abc' }, after_unknown: {} },
    } as unknown as PlanResourceChange;
    expect(describePlannedSettings(backend)).toEqual(['  Firewall rules attached: off → on']);
    // A policy the same change makes has no link yet: still attached.
    const unknownLink = { ...backend, change: { ...backend.change, after: { name: 'sdl-abc' }, after_unknown: { security_policy: true } } };
    expect(describePlannedSettings(unknownLink as PlanResourceChange)).toEqual(['  Firewall rules attached: off → on']);
  });

  it('after a failed change of the rules, names the change with both sets of rules and never as an outside change', () => {
    // Live test: the apply was refused, OpenTofu's records kept the rules it tried, Google kept the earlier ones.
    const before: ServiceFirewall = { rules: [{ action: 'allow', match: 'country', countries: ['MD', 'RO'] }, ...blockRange.rules], otherwise: 'block', rateLimit: 10 };
    const tried: ServiceFirewall = { rules: [{ action: 'allow', match: 'country', countries: ['DE'] }], otherwise: 'block' };
    const update = change(['update'], before, tried);
    // Drift: what the records hold (the rules tried) against what Google has (the earlier ones).
    const drift = change(['update'], tried, before);
    const view = { resource_changes: [update], resource_drift: [drift] };
    const service = (firewall: ServiceFirewall): PlannedResource => ({ ...web(firewall), id: 'web' });
    const names = planNameMap([service(tried)], view as never);
    // Without knowing what Soldeck wrote, the difference reads as an outside change.
    expect(describeOutsideChanges(view as never, names)).toEqual([expect.stringContaining('the firewall rules were changed outside Soldeck')]);
    const own = withoutOwnFirewallDrift(view as never, [service(before), service(tried)]) as typeof view;
    expect(describeOutsideChanges(own as never, names)).toEqual([]);
    expect(plannedSettingsByAddress(own as never).get(update.address)).toEqual([`  Firewall rules: ${firewallWords(before)} → ${firewallWords(tried)}`]);
    // Rules nobody in Soldeck wrote are still named.
    const outside: ServiceFirewall = { rules: [], otherwise: 'allow', rateLimit: 5000 };
    const edited = { resource_changes: [change(['update'], outside, tried)], resource_drift: [change(['update'], before, outside)] };
    expect(describeOutsideChanges(withoutOwnFirewallDrift(edited as never, [service(before), service(tried)]), names))
      .toEqual([expect.stringContaining('the firewall rules were changed outside Soldeck')]);
  });

  it('fake cloud: names the policy made, changed and deleted, in the same words', async () => {
    const tofu = new FakeOpenTofuExecutionAdapter();
    const created = await tofu.planEnvironment(environment, [web(blockRange)]);
    expect(created.planOutput).toContain('+ Create Firewall rules of Service shop-web\n  Firewall rules: Block 198.51.100.0/24; everything else allowed');
    expect(created.diffSummary.toAdd).toBe(2);
    await tofu.applyEnvironment(environment, created.planRef);
    const changed = await tofu.planEnvironment({ ...environment, changeId: 'change-2' }, [web({ ...blockRange, rateLimit: 600 })]);
    expect(changed.planOutput).toContain('~ Update Firewall rules of Service shop-web\n'
      + '  Firewall rules: Block 198.51.100.0/24; everything else allowed → Block 198.51.100.0/24; everything else allowed; 600 requests a minute per address');
    // The Service itself does not change: the firewall is not one of its settings.
    expect(changed.planOutput).not.toContain('Update Service shop-web');
    expect(changed.diffSummary).toEqual({ toAdd: 0, toChange: 1, toDestroy: 0 });
    await tofu.applyEnvironment({ ...environment, changeId: 'change-2' }, changed.planRef);
    const removed = await tofu.planEnvironment({ ...environment, changeId: 'change-3' }, [web(null)]);
    expect(removed.planOutput).toContain('- Delete Firewall rules of Service shop-web');
    expect(removed.diffSummary).toEqual({ toAdd: 0, toChange: 0, toDestroy: 1 });
  });
});

test('the cost of a service with a firewall: its policy and every rule the module makes, requests named as charged by use', () => {
  const cost = (firewall?: ServiceFirewall) => {
    const estimate = estimateResourceCost({ resourceType: 'service', spec: web(firewall).spec as never }, 'us-central1');
    if (isUnpriced(estimate)) throw new Error('unpriced');
    return estimate;
  };
  const plain = cost();
  expect(plain.lines.some(line => line.label.startsWith('Firewall'))).toBe(false);
  expect(plain.byUse).not.toContain(FIREWALL_BY_USE);
  // One rule and the default rule: $5 for the policy and $1 a rule.
  expect(firewallPolicyRuleCount(blockRange)).toBe(2);
  const one = cost(blockRange);
  expect(one.lines.at(-1)).toEqual({ label: 'Firewall rules (a Cloud Armor policy with 2 rules, the default rule included)', monthlyUsd: 7 });
  expect(one.monthlyUsd).toBeCloseTo(plain.monthlyUsd + 7, 2);
  expect(one.byUse).toContain('Requests the firewall rules check are charged by use (about $0.75 per million).');
  // A rate limit with everything else allowed adds the catch-all rule before the default rule.
  const limited = { ...blockRange, rateLimit: 600 };
  expect(firewallPolicyRuleCount(limited)).toBe(3);
  expect(cost(limited).lines.at(-1)?.monthlyUsd).toBe(8);
  expect(firewallPolicyRuleCount({ ...limited, otherwise: 'block', rules: [{ action: 'allow', match: 'country', countries: ['RO'] }] })).toBe(2);
  expect(GLOBAL_PRICES.cloudArmorMillionRequests).toBe(0.75);
});
