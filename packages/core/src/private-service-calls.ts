/**
 * Calls from one service to an Internal service of the same environment (`ServiceSpec.invokers` on
 * a service with `ingress: 'private'`).
 *
 * Cloud Run counts a request to an Internal service as internal only when it reaches Google through
 * a VPC network. Google documents two ways for a calling Cloud Run service: send all its traffic
 * through the network, or turn on Private Google Access on its subnet and make `run.app` resolve to
 * `private.googleapis.com` (https://cloud.google.com/run/docs/securing/private-networking, "Receive
 * requests from VPC networks"). Soldeck takes the second, so a caller's ordinary internet traffic
 * keeps leaving directly and no Cloud NAT is needed: each caller gets Direct VPC egress on the
 * environment's private network with private-ranges-only egress, the subnet keeps Private Google
 * Access on, and a private Cloud DNS zone for `run.app.`, attached to that network, answers every
 * run.app name with the four `private.googleapis.com` addresses (199.36.153.8/30). Cloud Run
 * routes those addresses through the network with private-ranges-only egress
 * (https://cloud.google.com/run/docs/configuring/vpc-connectors lists them). The caller still sends
 * an ID token and still needs the invoker role, as for any other service it may call.
 *
 * infra/opentofu/serverless-core/main.tf ("Calls to Internal services") makes the zone and its records.
 */
import { GLOBAL_PRICES } from './gcp-prices';

/** The API the private DNS zone needs. */
export const PRIVATE_CALLS_DNS_API = 'dns.googleapis.com';

/** What the private DNS zone costs a month, in US dollars. */
export const PRIVATE_DNS_ZONE_MONTHLY_USD = GLOBAL_PRICES.dnsManagedZone;

/** One plain sentence for the service form, next to the callers of an Internal service. */
export const PRIVATE_CALLS_NOTE = 'Services that call an Internal service are connected to the environment\'s private network, '
  + 'so the environment gets a private network if it has none, and a private DNS zone for run.app that costs about '
  + `$${PRIVATE_DNS_ZONE_MONTHLY_USD.toFixed(2)} a month; the Cloud DNS API (${PRIVATE_CALLS_DNS_API}) must be on, `
  + 'and Soldeck turns it on when you apply the change.';

/** How the change preview names the zone and its records (the real one in apps/worker/src/plan-names.ts, and the fake). */
export const PRIVATE_CALLS_PLAN_LABELS = {
  zone: 'Private DNS zone for run.app (calls to Internal services)',
  apexRecord: 'Private DNS record for run.app',
  wildcardRecord: 'Private DNS record for every run.app address',
} as const;

function field(spec: unknown, name: string): unknown {
  return spec && typeof spec === 'object' ? (spec as Record<string, unknown>)[name] : undefined;
}

/** Whether a Service spec is Internal and has at least one caller: its callers reach it through the private network. */
export function serviceCallsArePrivate(spec: unknown): boolean {
  const invokers = field(spec, 'invokers');
  return field(spec, 'ingress') === 'private' && Array.isArray(invokers) && invokers.some(name => typeof name === 'string');
}

interface ResourceLike { resourceType: string; spec: unknown }

/**
 * The names of the services of an environment that call one of its Internal services: each gets
 * Direct VPC egress on the environment's network. A name that is not a service of the environment
 * is left out, as the OpenTofu module leaves it out.
 */
export function privateCallerNames(resources: readonly ResourceLike[]): string[] {
  const services = resources.filter(resource => resource.resourceType === 'service');
  const names = new Set(services.map(resource => field(resource.spec, 'name')).filter((name): name is string => typeof name === 'string'));
  const callers = new Set<string>();
  for (const service of services) {
    if (!serviceCallsArePrivate(service.spec)) continue;
    for (const name of field(service.spec, 'invokers') as unknown[]) {
      if (typeof name === 'string' && names.has(name) && name !== field(service.spec, 'name')) callers.add(name);
    }
  }
  return [...callers].sort();
}

/**
 * Whether an environment has the private DNS zone for run.app (and therefore the private network):
 * at least one Internal service with a caller that is a service of the environment.
 */
export function environmentHasPrivateServiceCalls(resources: readonly ResourceLike[]): boolean {
  return privateCallerNames(resources).length > 0;
}
