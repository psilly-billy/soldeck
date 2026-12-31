/**
 * Pure form state, inline validation, spec builder and plain-words formatting for a service's
 * domain firewall rules (Google Cloud Armor, ADR 0031).
 */
import {
  FIREWALL_COUNTRIES,
  FIREWALL_LIMITS,
  FIREWALL_PERMISSION,
  FIREWALL_RUN_APP_NOTE,
  serviceFirewall,
  type FirewallAction,
  type FirewallRule,
  type ServiceFirewall,
} from '../../../../../packages/core/src/service-firewall';

export { FIREWALL_LIMITS, FIREWALL_PERMISSION, FIREWALL_RUN_APP_NOTE };

export interface FirewallRuleRow {
  /** Stable key for list editing (reorder and removal). */
  id: string;
  action: FirewallAction;
  match: 'ip' | 'country';
  /** Addresses or ranges as typed, comma or line separated. */
  rangesText: string;
  /** Selected two-capital-letter ISO 3166-1 country codes. */
  countries: string[];
}

export interface FirewallFormValues {
  rules: FirewallRuleRow[];
  otherwise: FirewallAction;
  /** Requests a minute per client address, as typed, or blank for no limit. */
  rateLimit: string;
}

export const EMPTY_FIREWALL_VALUES: FirewallFormValues = {
  rules: [],
  otherwise: 'allow',
  rateLimit: '',
};

/** Why the signed-in Google account cannot create or change firewall rules, or null. */
export function firewallGate(gate: (permission: string) => string | null): string | null {
  return gate(FIREWALL_PERMISSION);
}

export function createEmptyFirewallRule(id: string): FirewallRuleRow {
  return { id, action: 'allow', match: 'ip', rangesText: '', countries: [] };
}

/** Reads a service spec's stored firewall into editable form state. */
export function initialFirewallValues(spec: unknown): FirewallFormValues {
  const stored = serviceFirewall(spec);
  if (!stored) return { rules: [], otherwise: 'allow', rateLimit: '' };
  return {
    rules: stored.rules.map((rule, index) => (
      rule.match === 'ip'
        ? { id: `rule-${index}`, action: rule.action, match: 'ip', rangesText: rule.ranges.join('\n'), countries: [] }
        : { id: `rule-${index}`, action: rule.action, match: 'country', rangesText: '', countries: [...rule.countries] }
    )),
    otherwise: stored.otherwise === 'block' ? 'block' : 'allow',
    rateLimit: stored.rateLimit !== undefined ? String(stored.rateLimit) : '',
  };
}

/** True when any rule, default block, or request limit is configured. */
export function hasFirewallSettings(values: FirewallFormValues): boolean {
  return values.rules.length > 0 || values.otherwise === 'block' || values.rateLimit.trim() !== '';
}

/** Clears firewall settings when the last domain is removed, and reports whether anything was cleared. */
export function reconcileFirewallWithDomains(
  values: FirewallFormValues,
  hasDomains: boolean,
): { firewall: FirewallFormValues; cleared: boolean } {
  if (!hasDomains && hasFirewallSettings(values)) {
    return { firewall: EMPTY_FIREWALL_VALUES, cleared: true };
  }
  return { firewall: values, cleared: false };
}

/** Splits comma- or line-separated addresses and ranges, trimming blanks and removing duplicates. */
export function parseFirewallRanges(text: string): string[] {
  return [...new Set(
    text
      .split(/[\r\n,]+/)
      .map(entry => entry.trim())
      .filter(Boolean),
  )];
}

/** Strict IPv4 address check (four decimal octets, 0 to 255, no leading zeros). */
export function isValidIpv4(address: string): boolean {
  const octets = address.split('.');
  if (octets.length !== 4) return false;
  return octets.every(octet => /^(?:0|[1-9]\d{0,2})$/.test(octet) && Number(octet) <= 255);
}

/** Strict IPv6 address check, including compressed `::` and IPv4-mapped forms. */
export function isValidIpv6(address: string): boolean {
  if (!address || address.includes(':::')) return false;
  const halves = address.split('::');
  if (halves.length > 2) return false;

  const parseGroups = (segment: string, allowIpv4Tail: boolean): number | null => {
    if (segment === '') return 0;
    const parts = segment.split(':');
    let count = 0;
    for (let i = 0; i < parts.length; i++) {
      const part = parts[i]!;
      if (part === '') return null;
      if (allowIpv4Tail && i === parts.length - 1 && part.includes('.')) {
        if (!isValidIpv4(part)) return null;
        count += 2;
      } else if (/^[0-9a-fA-F]{1,4}$/.test(part)) {
        count += 1;
      } else {
        return null;
      }
    }
    return count;
  };

  if (halves.length === 2) {
    const left = parseGroups(halves[0]!, false);
    const right = parseGroups(halves[1]!, true);
    return left !== null && right !== null && left + right < 8;
  }
  const total = parseGroups(halves[0]!, true);
  return total === 8;
}

/** True for a valid IPv4 or IPv6 address or CIDR range (e.g. `203.0.113.7`, `198.51.100.0/24`, `2001:db8::/32`). */
export function isValidIpOrCidr(entry: string): boolean {
  if (!entry || /\s/.test(entry)) return false;
  const parts = entry.split('/');
  if (parts.length > 2) return false;
  const [address, prefix] = parts;
  if (!address) return false;
  if (isValidIpv4(address)) {
    if (prefix === undefined) return true;
    return /^(?:0|[1-9]\d?)$/.test(prefix) && Number(prefix) <= 32;
  }
  if (isValidIpv6(address)) {
    if (prefix === undefined) return true;
    return /^(?:0|[1-9]\d{0,2})$/.test(prefix) && Number(prefix) <= 128;
  }
  return false;
}

/** Returns the first validation problem for a single rule row, or null. */
export function firewallRuleRowProblem(rule: FirewallRuleRow): string | null {
  if (rule.match === 'ip') {
    const ranges = parseFirewallRanges(rule.rangesText);
    if (ranges.length === 0) {
      return 'Enter at least one address or range, such as 203.0.113.7 or 198.51.100.0/24.';
    }
    if (ranges.length > FIREWALL_LIMITS.maxRangesPerRule) {
      return `Enter at most ${FIREWALL_LIMITS.maxRangesPerRule} addresses or ranges in one rule.`;
    }
    const invalid = ranges.find(entry => !isValidIpOrCidr(entry));
    if (invalid) {
      return `"${invalid.slice(0, 60)}" is not an address or range. Enter an address like 203.0.113.7 or a range like 198.51.100.0/24.`;
    }
    return null;
  }

  if (rule.countries.length === 0) {
    return 'Choose at least one country for this rule.';
  }
  if (rule.countries.length > FIREWALL_LIMITS.maxCountriesPerRule) {
    return `Choose at most ${FIREWALL_LIMITS.maxCountriesPerRule} countries in one rule.`;
  }
  const invalid = rule.countries.find(code => !(code in FIREWALL_COUNTRIES));
  if (invalid) {
    return `"${invalid.slice(0, 20)}" is not a recognised country code.`;
  }
  return null;
}

/** Inline problem for a rule's current input, skipping empty-state errors until submit. */
export function firewallRuleInlineProblem(rule: FirewallRuleRow): string | null {
  if (rule.match === 'ip') {
    if (rule.rangesText.trim() === '') return null;
    return firewallRuleRowProblem(rule);
  }
  if (rule.countries.length === 0) return null;
  return firewallRuleRowProblem(rule);
}

/** Validates the "Everything else" choice against the current rule list. */
export function firewallOtherwiseProblem(values: FirewallFormValues): string | null {
  if (values.otherwise === 'block' && !values.rules.some(rule => rule.action === 'allow')) {
    return 'Blocking everything else requires at least one Allow rule, or no request can reach this service.';
  }
  return null;
}

/** Validates the optional requests-per-minute limit. */
export function firewallRateLimitProblem(rateLimit: string): string | null {
  const trimmed = rateLimit.trim();
  if (trimmed === '') return null;
  if (!/^\d+$/.test(trimmed)) {
    return `Enter a whole number from ${FIREWALL_LIMITS.minRateLimit} to ${FIREWALL_LIMITS.maxRateLimit.toLocaleString('en-US')} requests a minute.`;
  }
  const parsed = Number(trimmed);
  if (!Number.isSafeInteger(parsed) || parsed < FIREWALL_LIMITS.minRateLimit || parsed > FIREWALL_LIMITS.maxRateLimit) {
    return `Enter a whole number from ${FIREWALL_LIMITS.minRateLimit} to ${FIREWALL_LIMITS.maxRateLimit.toLocaleString('en-US')} requests a minute.`;
  }
  return null;
}

/** Validates the whole firewall section before submitting the service form. */
export function firewallFormProblem(values: FirewallFormValues, hasDomains: boolean): string | null {
  if (!hasFirewallSettings(values)) return null;
  if (!hasDomains) return 'Add at least one domain to set firewall rules.';
  if (values.rules.length > FIREWALL_LIMITS.maxRules) {
    return `Use at most ${FIREWALL_LIMITS.maxRules} firewall rules.`;
  }
  for (let i = 0; i < values.rules.length; i++) {
    const problem = firewallRuleRowProblem(values.rules[i]!);
    if (problem) return `Rule ${i + 1}: ${problem}`;
  }
  const otherwiseProblem = firewallOtherwiseProblem(values);
  if (otherwiseProblem) return otherwiseProblem;
  const rateProblem = firewallRateLimitProblem(values.rateLimit);
  if (rateProblem) return rateProblem;
  return null;
}

/**
 * Builds the `firewall` value for the service save request.
 * Always returns either a `ServiceFirewall` object or `null`, because leaving `firewall` out keeps
 * the stored firewall on the server.
 */
export function buildFirewallSpec(values: FirewallFormValues, hasDomains: boolean): ServiceFirewall | null {
  if (!hasDomains || !hasFirewallSettings(values)) return null;
  const rules: FirewallRule[] = values.rules.map(rule => (
    rule.match === 'ip'
      ? { action: rule.action, match: 'ip', ranges: parseFirewallRanges(rule.rangesText) }
      : { action: rule.action, match: 'country', countries: [...rule.countries] }
  ));
  const trimmedRate = values.rateLimit.trim();
  const rateLimit = /^\d+$/.test(trimmedRate) ? Number(trimmedRate) : undefined;
  return {
    rules,
    otherwise: values.otherwise,
    ...(rateLimit !== undefined ? { rateLimit } : {}),
  };
}

/** Moves a rule from `fromIndex` to `toIndex`, returning a new array. */
export function moveFirewallRule(rules: readonly FirewallRuleRow[], fromIndex: number, toIndex: number): FirewallRuleRow[] {
  if (fromIndex < 0 || toIndex < 0 || fromIndex >= rules.length || toIndex >= rules.length || fromIndex === toIndex) {
    return [...rules];
  }
  const next = [...rules];
  const [moved] = next.splice(fromIndex, 1);
  next.splice(toIndex, 0, moved!);
  return next;
}

/** English name for an ISO 3166-1 country code, falling back to the code itself if unknown. */
export function firewallCountryName(code: string): string {
  return FIREWALL_COUNTRIES[code] ?? code;
}

/** Unselected countries whose English name matches `query`, prefix matches first then alphabetical. */
export function searchFirewallCountries(query: string, selected: readonly string[]): Array<{ code: string; name: string }> {
  const chosen = new Set(selected);
  const needle = query.trim().toLowerCase();
  const matches: Array<{ code: string; name: string; starts: boolean }> = [];
  for (const [code, name] of Object.entries(FIREWALL_COUNTRIES)) {
    if (chosen.has(code)) continue;
    const lower = name.toLowerCase();
    if (needle && !lower.includes(needle)) continue;
    matches.push({ code, name, starts: needle !== '' && lower.startsWith(needle) });
  }
  matches.sort((a, b) => {
    if (a.starts !== b.starts) return a.starts ? -1 : 1;
    return a.name.localeCompare(b.name);
  });
  return matches.map(({ code, name }) => ({ code, name }));
}

/** Formats one firewall rule in plain words, showing country names rather than codes. */
export function formatFirewallRuleInWords(rule: FirewallRule): string {
  const verb = rule.action === 'allow' ? 'Allow' : 'Block';
  if (rule.match === 'ip') return `${verb} ${rule.ranges.join(', ')}`;
  return `${verb} ${rule.countries.map(firewallCountryName).join(', ')}`;
}

/** Formats the default action in plain words. */
export function formatFirewallOtherwise(otherwise: FirewallAction): string {
  return otherwise === 'allow' ? 'Everything else: allowed' : 'Everything else: blocked (403)';
}

/** Formats the per-address rate limit in plain words. */
export function formatFirewallRateLimit(rateLimit: number): string {
  return `${rateLimit.toLocaleString('en-US')} requests a minute per address (429 over the limit)`;
}

/** True when two stored firewall values represent the same configuration. */
export function sameFirewall(a: ServiceFirewall | null, b: ServiceFirewall | null): boolean {
  return JSON.stringify(a) === JSON.stringify(b);
}
