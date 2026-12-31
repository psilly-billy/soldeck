/**
 * Firewall rules of a service's domains: one Cloud Armor security policy per service that has any,
 * attached to the service's backend on the environment's load balancer (ADR 0031). The rules apply
 * to requests that come through a domain; the service's own run.app address does not pass through
 * the load balancer, so they protect the whole service only when it answers only on its domains.
 * The module (infra/opentofu/serverless-core/firewall.tf) builds the policy from these settings.
 */
import { InvalidManagedResource, type ServiceSpec } from './managed-resources';
import { FIREWALL_COUNTRIES } from './firewall-countries';
import { compareFirewallRanges, normalizeFirewallRange } from './firewall-ranges';

export { FIREWALL_COUNTRIES };

export type FirewallAction = 'allow' | 'block';

/** One rule. Rules are tried in order and the first that matches decides. */
export type FirewallRule =
  /** Addresses or ranges in CIDR form, IPv4 or IPv6: `203.0.113.7`, `198.51.100.0/24`. */
  | { action: FirewallAction; match: 'ip'; ranges: string[] }
  /** Countries the request comes from, as two capital letters (ISO 3166-1): `RO`, `DE`. */
  | { action: FirewallAction; match: 'country'; countries: string[] };

export interface ServiceFirewall {
  /** In order; the first rule that matches a request decides. May be empty. */
  rules: FirewallRule[];
  /** What happens to a request no rule matches. */
  otherwise: FirewallAction;
  /**
   * Requests a minute one client address may make before the rest are refused (429) until the
   * minute ends. Counts every request the rules let through. Missing: no limit.
   */
  rateLimit?: number;
}

export const FIREWALL_LIMITS = {
  /** Rules of one service. */
  maxRules: 10,
  /** Addresses or ranges in one rule: Google allows 10 in one Cloud Armor rule. */
  maxRangesPerRule: 10,
  /** Countries in one rule: Google allows 5 parts in one Cloud Armor rule expression. */
  maxCountriesPerRule: 5,
  minRateLimit: 10,
  maxRateLimit: 10_000,
} as const;

/** Adding firewall rules: stands for the set a security policy needs. */
export const FIREWALL_PERMISSION = 'compute.securityPolicies.create';

/** How the change preview names the policy, before the service's name. */
export const FIREWALL_PLAN_LABEL = 'Firewall rules of Service';

/** Shown wherever a firewall is set on a service that also answers on its run.app address. */
export const FIREWALL_RUN_APP_NOTE = 'These rules apply to requests that come through the domains. '
  + 'The service also answers on its run.app address, which skips them. '
  + 'Turn on answering only on its domains to close that address.';

/** The firewall stored in a Service spec, or null. */
export function serviceFirewall(spec: unknown): ServiceFirewall | null {
  const firewall = spec && typeof spec === 'object' ? (spec as { firewall?: unknown }).firewall : undefined;
  return firewall && typeof firewall === 'object' && Array.isArray((firewall as ServiceFirewall).rules)
    ? firewall as ServiceFirewall : null;
}

/** One rule in words: "Block Romania, Germany" is the form's job; this gives "Block 2 countries". */
export function firewallRuleSummary(rule: FirewallRule): string {
  const verb = rule.action === 'allow' ? 'Allow' : 'Block';
  if (rule.match === 'ip') return `${verb} ${rule.ranges.length === 1 ? rule.ranges[0] : `${rule.ranges.length} address ranges`}`;
  return `${verb} ${rule.countries.length === 1 ? `country ${rule.countries[0]}` : `${rule.countries.length} countries`}`;
}

/** One line for lists: "2 rules, everything else allowed, 600 requests a minute per address". */
export function firewallSummary(firewall: ServiceFirewall): string {
  const parts = [
    `${firewall.rules.length} ${firewall.rules.length === 1 ? 'rule' : 'rules'}`,
    `everything else ${firewall.otherwise === 'allow' ? 'allowed' : 'blocked'}`,
  ];
  if (firewall.rateLimit !== undefined) parts.push(`${firewall.rateLimit.toLocaleString('en-US')} requests a minute per address`);
  return parts.join(', ');
}

/**
 * The whole firewall in words, every rule in order with its addresses or countries: "Allow
 * 203.0.113.0/24; Block countries RO, DE; everything else blocked; 600 requests a minute per
 * address". Both change previews (the real one reads it back from the plan) say a change with it,
 * so two firewalls that differ never read the same.
 */
export function firewallWords(firewall: ServiceFirewall): string {
  const rules = firewall.rules.map(rule => `${rule.action === 'allow' ? 'Allow' : 'Block'} `
    + (rule.match === 'ip' ? rule.ranges.join(', ') : `${rule.countries.length === 1 ? 'country' : 'countries'} ${rule.countries.join(', ')}`));
  return [
    ...rules,
    `everything else ${firewall.otherwise === 'allow' ? 'allowed' : 'blocked'}`,
    ...(firewall.rateLimit === undefined ? [] : [`${firewall.rateLimit.toLocaleString('en-US')} requests a minute per address`]),
  ].join('; ');
}

/** The message when a firewall is set on a service without a domain. */
export const FIREWALL_NEEDS_DOMAIN = 'Firewall rules apply to requests that come through a domain, and this service has none. '
  + 'Add a domain, or remove the firewall rules.';

/** The message when a save would take the last domain off a service that keeps its firewall rules. */
export const FIREWALL_KEEPS_DOMAIN = 'This service has firewall rules, which work only through its domains. '
  + 'Remove the firewall rules first, or in the same save, before removing its last domain.';

/** The message when every request would be blocked. */
export const FIREWALL_BLOCKS_EVERYONE = 'These rules would block every request: nothing is allowed and everything else is blocked. '
  + 'Add a rule that allows some addresses or countries, or let everything else through.';

const ACTIONS: readonly FirewallAction[] = ['allow', 'block'];

function parseRule(input: unknown, number: number): FirewallRule {
  const which = `Firewall rule ${number}`;
  if (!input || typeof input !== 'object' || Array.isArray(input)) throw new InvalidManagedResource(`${which} is not a rule.`);
  const { action, match, ranges, countries, ...rest } = input as Record<string, unknown>;
  if (Object.keys(rest).length) throw new InvalidManagedResource(`${which} contains an unknown field.`);
  if (!ACTIONS.includes(action as FirewallAction)) throw new InvalidManagedResource(`${which} must allow or block.`);
  if (match === 'ip') {
    if (countries !== undefined) throw new InvalidManagedResource(`${which} matches addresses, so it cannot list countries.`);
    const max = FIREWALL_LIMITS.maxRangesPerRule;
    if (!Array.isArray(ranges) || !ranges.length || ranges.length > max || ranges.some(range => typeof range !== 'string')) {
      throw new InvalidManagedResource(`${which}: list 1 to ${max} addresses or ranges.`);
    }
    const normalized = (ranges as string[]).map(range => {
      const written = normalizeFirewallRange(range);
      if (!written) {
        throw new InvalidManagedResource(`"${range.slice(0, 60)}" in ${which.toLowerCase()} is not an address or range. `
          + 'Use an IPv4 or IPv6 address such as 203.0.113.7, or a range such as 198.51.100.0/24.');
      }
      return written;
    });
    return { action: action as FirewallAction, match, ranges: [...new Set(normalized)].sort(compareFirewallRanges) };
  }
  if (match === 'country') {
    if (ranges !== undefined) throw new InvalidManagedResource(`${which} matches countries, so it cannot list addresses.`);
    const max = FIREWALL_LIMITS.maxCountriesPerRule;
    if (!Array.isArray(countries) || !countries.length || countries.length > max || countries.some(code => typeof code !== 'string')) {
      throw new InvalidManagedResource(`${which}: choose 1 to ${max} countries.`);
    }
    const codes = (countries as string[]).map(code => {
      if (!/^[A-Z]{2}$/.test(code) || !Object.hasOwn(FIREWALL_COUNTRIES, code)) {
        throw new InvalidManagedResource(`"${code.slice(0, 20)}" in ${which.toLowerCase()} is not a country code. Use two capital letters, such as RO or DE.`);
      }
      return code;
    });
    return { action: action as FirewallAction, match, countries: [...new Set(codes)].sort() };
  }
  throw new InvalidManagedResource(`${which} must match addresses or countries.`);
}

/**
 * The firewall of a Service request, or undefined when there is none. A firewall that changes
 * nothing (no rules, everything else allowed, no limit) is none, so it is never stored. Needs a
 * domain (`domains` as parsed), and must let some request through.
 */
export function parseServiceFirewall(input: unknown, domains: readonly string[] | undefined): ServiceFirewall | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) throw new InvalidManagedResource('Firewall rules must be a set of rules.');
  const { rules, otherwise, rateLimit, ...rest } = input as Record<string, unknown>;
  if (Object.keys(rest).length) throw new InvalidManagedResource('Firewall rules contain an unknown field.');
  if (!Array.isArray(rules) || rules.length > FIREWALL_LIMITS.maxRules) {
    throw new InvalidManagedResource(`Add up to ${FIREWALL_LIMITS.maxRules} firewall rules.`);
  }
  if (!ACTIONS.includes(otherwise as FirewallAction)) {
    throw new InvalidManagedResource('Say whether requests that no firewall rule matches are allowed or blocked.');
  }
  const { minRateLimit: min, maxRateLimit: max } = FIREWALL_LIMITS;
  if (rateLimit !== undefined && rateLimit !== null
    && (typeof rateLimit !== 'number' || !Number.isInteger(rateLimit) || rateLimit < min || rateLimit > max)) {
    throw new InvalidManagedResource(`Set the request limit to a whole number from ${min} to ${max.toLocaleString('en-US')} requests a minute.`);
  }
  const parsed = rules.map((rule, index) => parseRule(rule, index + 1));
  const limit = typeof rateLimit === 'number' ? rateLimit : undefined;
  if (!parsed.length && otherwise === 'allow' && limit === undefined) return undefined;
  if (!domains?.length) throw new InvalidManagedResource(FIREWALL_NEEDS_DOMAIN);
  if (otherwise === 'block' && !parsed.some(rule => rule.action === 'allow')) throw new InvalidManagedResource(FIREWALL_BLOCKS_EVERYONE);
  return { rules: parsed, otherwise: otherwise as FirewallAction, ...(limit === undefined ? {} : { rateLimit: limit }) };
}

/**
 * The spec a save stores: when the request leaves `firewall` out (a deploy, a Blueprint's setup, an
 * older client), the stored firewall is kept, as its domains are (`withKeptDomains`, applied first).
 * An explicit `null` removes it. A save that takes the last domain away while the firewall is kept
 * is refused: the rules would have nothing to apply to.
 */
export function withKeptFirewall(spec: ServiceSpec, input: unknown, stored: unknown): ServiceSpec {
  const sent = input && typeof input === 'object' && (input as { firewall?: unknown }).firewall !== undefined;
  const kept = serviceFirewall(stored);
  if (sent || !kept) return spec;
  if (!spec.domains?.length) throw new InvalidManagedResource(FIREWALL_KEEPS_DOMAIN);
  return { ...spec, firewall: parseServiceFirewall(kept, spec.domains) } as ServiceSpec;
}

/** The rule Cloud Armor runs last, and the catch-all just before it that a rate limit adds (firewall.tf). */
export const FIREWALL_DEFAULT_PRIORITY = 2147483647;
export const FIREWALL_CATCH_ALL_PRIORITY = 2147483646;

/**
 * How many rules the module makes for a firewall: one per rule, the default rule, and the catch-all
 * that limits the rate of what nothing else matched when everything else is allowed. Cloud Armor
 * charges each one.
 */
export function firewallPolicyRuleCount(firewall: ServiceFirewall): number {
  const catchAll = firewall.otherwise === 'allow' && firewall.rateLimit !== undefined ? 1 : 0;
  return firewall.rules.length + 1 + catchAll;
}

type PlanBlock = Record<string, unknown>;
const block = (value: unknown): PlanBlock | null => {
  const first = Array.isArray(value) ? value[0] : value;
  return first && typeof first === 'object' && !Array.isArray(first) ? first as PlanBlock : null;
};

/**
 * The firewall a Cloud Armor policy's rules hold, as OpenTofu's plan writes them (the `rule` blocks
 * of `google_compute_security_policy`), or null when they are not rules the module makes. The change
 * preview reads a policy back with it, so it names the rules in the same words as the form.
 */
export function firewallFromPolicyRules(rules: unknown): ServiceFirewall | null {
  if (!Array.isArray(rules)) return null;
  const sorted = rules.map(block).filter((rule): rule is PlanBlock => rule !== null)
    .sort((a, b) => Number(a.priority) - Number(b.priority));
  const last = sorted.at(-1);
  if (!last || Number(last.priority) !== FIREWALL_DEFAULT_PRIORITY) return null;
  const otherwise: FirewallAction = last.action === 'allow' ? 'allow' : 'block';
  let rateLimit: number | undefined;
  const parsed: FirewallRule[] = [];
  for (const rule of sorted.slice(0, -1)) {
    const threshold = block(block(rule.rate_limit_options)?.rate_limit_threshold);
    if (rule.action === 'throttle' && typeof threshold?.count === 'number') rateLimit = threshold.count;
    if (Number(rule.priority) === FIREWALL_CATCH_ALL_PRIORITY) continue;
    const action: FirewallAction = rule.action === 'allow' || rule.action === 'throttle' ? 'allow' : 'block';
    const match = block(rule.match);
    const ranges = block(match?.config)?.src_ip_ranges;
    const expression = block(match?.expr)?.expression;
    if (Array.isArray(ranges)) {
      parsed.push({ action, match: 'ip', ranges: ranges.map(String).sort(compareFirewallRanges) });
    } else if (typeof expression === 'string') {
      parsed.push({ action, match: 'country', countries: [...expression.matchAll(/'([A-Z]{2})'/g)].map(found => found[1]!) });
    } else return null;
  }
  return { rules: parsed, otherwise, ...(rateLimit === undefined ? {} : { rateLimit }) };
}
