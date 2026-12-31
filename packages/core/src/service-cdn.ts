/**
 * Caching on a service's domains: Cloud CDN on the service's backend of the environment's load
 * balancer (ADR 0032). Google keeps copies of answers close to visitors and serves them without
 * asking the service. Only requests that come through a domain are cached; the run.app address is
 * never cached. The module (infra/opentofu/serverless-core/main.tf, the load balancer backend)
 * turns it on from these settings.
 */
import { InvalidManagedResource, type ServiceSpec } from './managed-resources';
import type { LoadBalancerErrorCode, LoadBalancerTarget } from './load-balancer-domains';

/**
 * What Google caches.
 * - `static`: files of the usual static kinds (images, styles, scripts, fonts, video) and anything
 *   the service itself marks as cacheable. Pages are not cached unless the service says so.
 * - `marked`: only what the service marks as cacheable with a Cache-Control header.
 */
export type CdnCacheMode = 'static' | 'marked';

export interface ServiceCdn {
  cache: CdnCacheMode;
  /**
   * Seconds a cached file is kept when the service does not say how long. Only with `static`.
   * Missing: `CDN_DEFAULT_LIFETIME`.
   */
  lifetime?: number;
}

export const CDN_DEFAULT_LIFETIME = 3600;

export const CDN_LIMITS = {
  minLifetime: 60,
  /** One day: longer copies are rarely wanted without the service saying so itself. */
  maxLifetime: 86_400,
} as const;

export const CDN_CACHE_MODES: Record<CdnCacheMode, { label: string; description: string }> = {
  static: {
    label: 'Files, and what the service marks',
    description: 'Images, styles, scripts, fonts and video are cached, and anything else the service marks as cacheable. Pages are not cached unless the service marks them.',
  },
  marked: {
    label: 'Only what the service marks',
    description: 'Nothing is cached unless the service sends a Cache-Control header that allows it.',
  },
};

/** How the change preview words the setting on the load balancer backend. */
export const CDN_PLAN_LABEL = 'Caching on its domains';

/** Shown wherever caching is set: what a person must know before turning it on. */
export const CDN_NOTE = 'Google serves cached copies without asking the service, so a change to a cached file shows only after its copy runs out or the cache is cleared. '
  + 'Never mark an answer that differs per signed-in person as cacheable.';

/** The caching stored in a Service spec, or null. */
export function serviceCdn(spec: unknown): ServiceCdn | null {
  const cdn = spec && typeof spec === 'object' ? (spec as { cdn?: unknown }).cdn : undefined;
  return cdn && typeof cdn === 'object' && typeof (cdn as ServiceCdn).cache === 'string' ? cdn as ServiceCdn : null;
}

/** The lifetime a `static` cache uses: its own, or the default. Null for `marked`. */
export function cdnLifetime(cdn: ServiceCdn): number | null {
  return cdn.cache === 'static' ? cdn.lifetime ?? CDN_DEFAULT_LIFETIME : null;
}

/** A lifetime in words: "1 hour", "90 seconds", "1 day". */
export function cdnLifetimeWords(seconds: number): string {
  const units: [number, string][] = [[86_400, 'day'], [3600, 'hour'], [60, 'minute']];
  for (const [size, word] of units) {
    if (seconds % size === 0) return `${seconds / size} ${word}${seconds === size ? '' : 's'}`;
  }
  return `${seconds} seconds`;
}

/** One line for lists: "files and what the service marks, kept 1 hour" or "only what the service marks". */
export function cdnSummary(cdn: ServiceCdn): string {
  const lifetime = cdnLifetime(cdn);
  return lifetime === null ? 'only what the service marks' : `files and what the service marks, kept ${cdnLifetimeWords(lifetime)}`;
}

/**
 * Clearing what Google has cached for the service's domains: one invalidation of every path per
 * domain on the environment's URL map (`urlMaps.invalidateCache`). Not a setting: nothing in the
 * spec changes, so it needs no change preview.
 */
export const CDN_CLEAR_PERMISSION = 'compute.urlMaps.invalidateCache';

/** A domain whose cached copies Google did not drop, with Google's reason in plain words. */
export interface CdnCacheNotCleared {
  host: string;
  code: LoadBalancerErrorCode;
  message: string;
}

/** Clears what Google has cached for some domains of the environment's load balancer. */
export interface CdnCachePort {
  /**
   * Asks Google to drop every cached copy of every path of each of `hosts`, one request per host.
   * Resolves once Google accepted at least one, naming the hosts it did not accept; rejects with
   * Google's reason when it accepted none.
   */
  clearCache(target: LoadBalancerTarget, hosts: readonly string[]): Promise<{ notCleared: CdnCacheNotCleared[] }>;
}

/** What `POST /api/services/managed/{id}/cache-clear` answers. */
export interface CdnCacheClearResponse {
  /** The domains whose cached copies Google accepted to drop. */
  hosts: string[];
  requestedAt: string;
  /** Only when Google dropped the copies of some domains and not of others: those it did not, with why. */
  notCleared?: CdnCacheNotCleared[];
  /** With `notCleared`: one sentence naming the domains that were cleared and those that were not. */
  message?: string;
}

/** The sentence when Google cleared the cache of some domains and not of others. */
export function cdnClearPartlyMessage(cleared: readonly string[], notCleared: readonly CdnCacheNotCleared[]): string {
  const list = (names: readonly string[]) => names.length <= 1 ? names.join('')
    : `${names.slice(0, -1).join(', ')} and ${names[names.length - 1]}`;
  const reasons = [...new Set(notCleared.map(entry => entry.message))].join(' ');
  return `Google is dropping the cached copies of ${list(cleared)}, but not of ${list(notCleared.map(entry => entry.host))}. ${reasons}`;
}

/** The message when a service has no caching that a finished change turned on. */
export const CDN_CLEAR_NOT_CACHED = 'Caching is not on for this service\'s domains, so there is nothing to clear. '
  + 'If you just turned it on, wait for that change to finish.';

/** The message when Soldeck is disconnected from the service's project. */
export const CDN_CLEAR_DISCONNECTED = 'Soldeck is disconnected from this service\'s project. Reconnect the project to clear its cache.';

/** The message when Google refuses more invalidations for now (it limits how many a project may ask for in a minute). */
export const CDN_CLEAR_RATE_LIMITED = 'Google is already clearing many cached copies in this project. Try again in a minute.';

/** The message when Google has no load balancer routing for the environment. */
export const CDN_CLEAR_NO_LOAD_BALANCER = 'Google has no load balancer for this environment. Save the service again to create it.';

/** Google drops copies within about 10 seconds of accepting the request (https://cloud.google.com/cdn/docs/cache-invalidation-overview). */
export const CDN_CLEAR_NOTE = 'Google drops the cached copies within about a minute; visitors then get fresh answers from the service.';

/** The message when caching is set on a service without a domain. */
export const CDN_NEEDS_DOMAIN = 'Caching works on requests that come through a domain, and this service has none. '
  + 'Add a domain, or turn off caching.';

/** The message when a save would take the last domain off a service that keeps caching. */
export const CDN_KEEPS_DOMAIN = 'This service caches answers on its domains. '
  + 'Turn off caching first, or in the same save, before removing its last domain.';

/**
 * The message when caching is set on a service that needs sign-in. Google answers a cached copy to
 * anyone who asks, without the service or Google checking who they are.
 */
export const CDN_NEEDS_PUBLIC = 'Caching is only for a Public service: Google gives a cached answer to anyone who asks, '
  + 'without checking that they signed in. Make the service Public, or turn off caching.';

/** The message when a save would make a service with caching need sign-in, or reachable only inside the project. */
export const CDN_KEEPS_PUBLIC = 'This service caches answers on its domains, and Google gives a cached answer to anyone '
  + 'without checking that they signed in. Turn off caching first, or in the same save, before making it need sign-in.';

/**
 * Caching and firewall rules on one service. Google checks a Cloud Armor backend security policy
 * (what firewall rules make, firewall.tf) only on a cache miss: "backend security policies are
 * enforced only for cache miss requests" (https://cloud.google.com/armor/docs/security-policy-overview,
 * Edge security policies). A cached copy would then reach a visitor the rules block, so the two
 * are refused together rather than allowed with a note.
 */
export const CDN_WITH_FIREWALL = 'Caching cannot be turned on while this service has firewall rules: Google answers cached copies '
  + 'without checking the firewall rules, so blocked visitors could still read them. Remove the firewall rules, or leave caching off.';

/** The same refusal when one save sends both. */
export const CDN_AND_FIREWALL = 'Caching and firewall rules cannot both be on for one service: Google answers cached copies '
  + 'without checking the firewall rules, so blocked visitors could still read them. Turn one of them off.';

/** The same refusal, from the firewall's side: firewall rules added to a service that caches. */
export const FIREWALL_WITH_CDN = 'Firewall rules cannot be added while this service caches answers on its domains: Google answers '
  + 'cached copies without checking the firewall rules, so blocked visitors could still read them. Turn off caching first.';

const MODES: readonly CdnCacheMode[] = ['static', 'marked'];

/** What `parseServiceCdn` checks the caching against, as the same save parses them. */
export interface CdnContext {
  /** The service is Public (`allowUnauthenticated: true`). */
  isPublic: boolean;
  /** The service has firewall rules. */
  hasFirewall: boolean;
}

/**
 * The caching of a Service request, or undefined when there is none (`null` or left out). Needs a
 * domain (`domains` as parsed), a Public service and no firewall rules. A lifetime equal to the
 * default is not stored, so two equal settings compare equal.
 */
export function parseServiceCdn(input: unknown, domains: readonly string[] | undefined, context: CdnContext): ServiceCdn | undefined {
  if (input === undefined || input === null) return undefined;
  if (typeof input !== 'object' || Array.isArray(input)) throw new InvalidManagedResource('Caching must be a setting with what to cache.');
  const { cache, lifetime, ...rest } = input as Record<string, unknown>;
  if (Object.keys(rest).length) throw new InvalidManagedResource('Caching contains an unknown field.');
  if (!MODES.includes(cache as CdnCacheMode)) {
    throw new InvalidManagedResource('Choose what to cache: files and what the service marks, or only what the service marks.');
  }
  if (lifetime !== undefined && lifetime !== null) {
    if (cache !== 'static') throw new InvalidManagedResource('A lifetime applies only when files are cached; the service sets its own when it marks an answer.');
    const { minLifetime: min, maxLifetime: max } = CDN_LIMITS;
    if (typeof lifetime !== 'number' || !Number.isInteger(lifetime) || lifetime < min || lifetime > max) {
      throw new InvalidManagedResource(`Set how long a copy is kept to a whole number of seconds from ${min} (1 minute) to ${max.toLocaleString('en-US')} (1 day).`);
    }
  }
  if (!domains?.length) throw new InvalidManagedResource(CDN_NEEDS_DOMAIN);
  if (!context.isPublic) throw new InvalidManagedResource(CDN_NEEDS_PUBLIC);
  if (context.hasFirewall) throw new InvalidManagedResource(CDN_AND_FIREWALL);
  const kept = typeof lifetime === 'number' && lifetime !== CDN_DEFAULT_LIFETIME ? { lifetime } : {};
  return { cache: cache as CdnCacheMode, ...kept };
}

/**
 * The spec a save stores: when the request leaves `cdn` out (a deploy, a Blueprint's setup, an older
 * client), the stored caching is kept, as its domains and firewall are (`withKeptDomains`,
 * `withKeptFirewall`, applied first). An explicit `null` removes it. A save that would keep caching
 * without a domain, on a service that is not Public, or next to firewall rules is refused.
 */
export function withKeptCdn(spec: ServiceSpec, input: unknown, stored: unknown): ServiceSpec {
  const sent = input && typeof input === 'object' && (input as { cdn?: unknown }).cdn !== undefined;
  const kept = serviceCdn(stored);
  if (sent || !kept) {
    // Caching sent while the firewall rules were kept from the stored spec, after the request was parsed.
    if (spec.cdn && spec.firewall) throw new InvalidManagedResource(CDN_WITH_FIREWALL);
    return spec;
  }
  if (!spec.domains?.length) throw new InvalidManagedResource(CDN_KEEPS_DOMAIN);
  if (spec.allowUnauthenticated !== true) throw new InvalidManagedResource(CDN_KEEPS_PUBLIC);
  if (spec.firewall) throw new InvalidManagedResource(FIREWALL_WITH_CDN);
  return { ...spec, cdn: parseServiceCdn(kept, spec.domains, { isPublic: true, hasFirewall: false }) } as ServiceSpec;
}

/** Seconds the module keeps a `static` copy at most, whatever the service says (`max_ttl`, cdn.tf). */
export const CDN_MAX_TTL = 86_400;

/** The caching as the module's `cdn` takes it (infra/opentofu/serverless-core/variables.tf). */
export function cdnVariable(cdn: ServiceCdn): { cache_mode: 'CACHE_ALL_STATIC' | 'USE_ORIGIN_HEADERS'; default_ttl?: number } {
  const lifetime = cdnLifetime(cdn);
  return lifetime === null ? { cache_mode: 'USE_ORIGIN_HEADERS' } : { cache_mode: 'CACHE_ALL_STATIC', default_ttl: lifetime };
}

type PlanBlock = Record<string, unknown>;
const firstBlock = (value: unknown): PlanBlock | null => {
  const first = Array.isArray(value) ? value[0] : value;
  return first && typeof first === 'object' && !Array.isArray(first) ? first as PlanBlock : null;
};

/**
 * The caching a load balancer backend has, in the words of `cdnSummary`, as OpenTofu's plan writes
 * the backend (`enable_cdn`, `cdn_policy` of `google_compute_backend_service`): null when caching is
 * off, "set outside Soldeck" for a mode the module never sets. Only the values the module sets are
 * read, so a first-time enable reads in full although Google fills in the rest of the policy later.
 */
export function cdnWordsFromBackend(backend: unknown): string | null {
  const values = firstBlock(backend);
  if (!values || values.enable_cdn !== true) return null;
  const policy = firstBlock(values.cdn_policy);
  if (policy?.cache_mode === 'USE_ORIGIN_HEADERS') return cdnSummary({ cache: 'marked' });
  if (policy?.cache_mode === 'CACHE_ALL_STATIC' && typeof policy.default_ttl === 'number') {
    return cdnSummary({ cache: 'static', lifetime: policy.default_ttl });
  }
  return 'set outside Soldeck';
}
