/**
 * Pure form state, inline validation, spec builder and plain-words helpers for caching on a
 * service's domains (Google Cloud CDN on the environment's load balancer, ADR 0032).
 */
import {
  CDN_AND_FIREWALL,
  CDN_CACHE_MODES,
  CDN_CLEAR_DISCONNECTED,
  CDN_CLEAR_NOTE,
  CDN_CLEAR_PERMISSION,
  CDN_DEFAULT_LIFETIME,
  CDN_LIMITS,
  CDN_NEEDS_DOMAIN,
  CDN_NEEDS_PUBLIC,
  CDN_NOTE,
  CDN_WITH_FIREWALL,
  FIREWALL_WITH_CDN,
  cdnClearPartlyMessage,
  cdnLifetime,
  cdnLifetimeWords,
  cdnSummary,
  serviceCdn,
  type CdnCacheClearResponse,
  type CdnCacheMode,
  type ServiceCdn,
} from '../../../../../packages/core/src/service-cdn';

export {
  CDN_AND_FIREWALL,
  CDN_CACHE_MODES,
  CDN_CLEAR_DISCONNECTED,
  CDN_CLEAR_NOTE,
  CDN_CLEAR_PERMISSION,
  CDN_DEFAULT_LIFETIME,
  CDN_LIMITS,
  CDN_NEEDS_DOMAIN,
  CDN_NEEDS_PUBLIC,
  CDN_NOTE,
  CDN_WITH_FIREWALL,
  FIREWALL_WITH_CDN,
  cdnClearPartlyMessage,
  cdnLifetime,
  cdnLifetimeWords,
  cdnSummary,
  serviceCdn,
  type CdnCacheClearResponse,
  type CdnCacheMode,
  type ServiceCdn,
};

export type CdnLifetimeUnit = 'seconds' | 'minutes' | 'hours';

export const CDN_UNIT_SECONDS: Record<CdnLifetimeUnit, number> = {
  seconds: 1,
  minutes: 60,
  hours: 3600,
};

export const CDN_UNIT_OPTIONS: ReadonlyArray<{ value: CdnLifetimeUnit; label: string }> = [
  { value: 'minutes', label: 'Minutes' },
  { value: 'hours', label: 'Hours' },
  { value: 'seconds', label: 'Seconds' },
];

export type CdnClearedReason = 'no_domains' | 'not_public';

export const CDN_CLEARED_MESSAGES: Record<CdnClearedReason, string> = {
  no_domains: 'Caching was turned off when the last domain was removed. Save changes to turn it off in Google Cloud.',
  not_public: 'Caching was turned off because only a Public service can cache answers. Save changes to turn it off in Google Cloud.',
};

export interface CdnFormValues {
  enabled: boolean;
  cache: CdnCacheMode;
  /** Whole number as typed for the chosen unit. */
  lifetimeValue: string;
  lifetimeUnit: CdnLifetimeUnit;
}

/** Splits a lifetime in seconds into the cleanest whole unit for the form. */
export function lifetimeFromSeconds(seconds: number): { lifetimeValue: string; lifetimeUnit: CdnLifetimeUnit } {
  if (seconds >= 3600 && seconds % 3600 === 0) {
    return { lifetimeValue: String(seconds / 3600), lifetimeUnit: 'hours' };
  }
  if (seconds >= 60 && seconds % 60 === 0) {
    return { lifetimeValue: String(seconds / 60), lifetimeUnit: 'minutes' };
  }
  return { lifetimeValue: String(seconds), lifetimeUnit: 'seconds' };
}

/** Converts the form's number and unit to whole seconds, or null if not a whole number. */
export function lifetimeToSeconds(value: string, unit: CdnLifetimeUnit): number | null {
  const trimmed = value.trim();
  if (!/^\d+$/.test(trimmed)) return null;
  const amount = Number(trimmed);
  if (!Number.isSafeInteger(amount)) return null;
  return amount * CDN_UNIT_SECONDS[unit];
}

export const DEFAULT_CDN_VALUES: CdnFormValues = {
  enabled: false,
  cache: 'static',
  ...lifetimeFromSeconds(CDN_DEFAULT_LIFETIME),
};

/** Reads a service spec's stored caching into editable form state. */
export function initialCdnValues(spec: unknown): CdnFormValues {
  const stored = serviceCdn(spec);
  if (!stored) return { ...DEFAULT_CDN_VALUES };
  const cache: CdnCacheMode = stored.cache === 'marked' ? 'marked' : 'static';
  const seconds = cdnLifetime(stored) ?? CDN_DEFAULT_LIFETIME;
  return {
    enabled: true,
    cache,
    ...lifetimeFromSeconds(seconds),
  };
}

/** Why the signed-in Google account cannot clear the cache, or null. */
export function cdnClearGate(gate: (permission: string) => string | null): string | null {
  return gate(CDN_CLEAR_PERMISSION);
}

/** Why firewall rules cannot be set while caching is on, or null when allowed. */
export function firewallCdnRefusal(cdnEnabled: boolean): string | null {
  return cdnEnabled ? FIREWALL_WITH_CDN : null;
}

/** Plain sentence explaining why caching cannot be turned on right now, or null. */
export function cdnDisabledReason(context: {
  hasDomains: boolean;
  isPublic: boolean;
  hasFirewall: boolean;
}): string | null {
  if (!context.isPublic) return CDN_NEEDS_PUBLIC;
  if (!context.hasDomains) return CDN_NEEDS_DOMAIN;
  if (context.hasFirewall) return CDN_WITH_FIREWALL;
  return null;
}

/**
 * Turns caching off when the last domain is removed or the service stops being Public, and reports
 * why so the form can tell the user before they save.
 */
export function reconcileCdn(
  values: CdnFormValues,
  context: { hasDomains: boolean; isPublic: boolean },
): { cdn: CdnFormValues; clearedReason: CdnClearedReason | null } {
  if (!values.enabled) return { cdn: values, clearedReason: null };
  if (!context.isPublic) {
    return { cdn: { ...values, enabled: false }, clearedReason: 'not_public' };
  }
  if (!context.hasDomains) {
    return { cdn: { ...values, enabled: false }, clearedReason: 'no_domains' };
  }
  return { cdn: values, clearedReason: null };
}

/** Validates the "Keep copies for" value and unit against `CDN_LIMITS`. */
export function cdnLifetimeProblem(value: string, unit: CdnLifetimeUnit): string | null {
  const seconds = lifetimeToSeconds(value, unit);
  if (seconds === null) {
    return 'Enter a whole number between 1 minute and 24 hours (60 to 86,400 seconds).';
  }
  if (seconds < CDN_LIMITS.minLifetime) {
    return 'Keep copies for at least 1 minute (60 seconds).';
  }
  if (seconds > CDN_LIMITS.maxLifetime) {
    return 'Keep copies for at most 24 hours (86,400 seconds).';
  }
  return null;
}

/** Validates the whole caching section before submitting the service form. */
export function cdnFormProblem(
  values: CdnFormValues,
  context: { hasDomains: boolean; isPublic: boolean; hasFirewall: boolean },
): string | null {
  if (!values.enabled) return null;
  if (!context.hasDomains) return CDN_NEEDS_DOMAIN;
  if (!context.isPublic) return CDN_NEEDS_PUBLIC;
  if (context.hasFirewall) return CDN_AND_FIREWALL;
  if (values.cache === 'static') {
    return cdnLifetimeProblem(values.lifetimeValue, values.lifetimeUnit);
  }
  return null;
}

/**
 * Builds the `cdn` value for the service save request.
 * Always returns either a `ServiceCdn` object or `null`, because leaving `cdn` out keeps the
 * stored caching setting on the server.
 */
export function buildCdnSpec(
  values: CdnFormValues,
  context: { hasDomains: boolean; isPublic: boolean },
): ServiceCdn | null {
  if (!values.enabled || !context.hasDomains || !context.isPublic) return null;
  if (values.cache === 'marked') return { cache: 'marked' };
  const seconds = lifetimeToSeconds(values.lifetimeValue, values.lifetimeUnit);
  if (seconds === null || seconds === CDN_DEFAULT_LIFETIME) {
    return { cache: 'static' };
  }
  return { cache: 'static', lifetime: seconds };
}

/** True when two stored caching values represent the same configuration. */
export function sameCdn(a: ServiceCdn | null, b: ServiceCdn | null): boolean {
  if (a === null || b === null) return a === b;
  return a.cache === b.cache && cdnLifetime(a) === cdnLifetime(b);
}
