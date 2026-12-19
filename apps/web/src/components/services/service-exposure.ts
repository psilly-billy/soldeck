/**
 * "Who can reach it": the one exposure choice of the Deploy flow and of a service's Settings, for
 * every source, mapped onto the service spec. Pure module: no React.
 *
 * The spec stores it in two fields (see `serviceExposure` in packages/core):
 * - Internal: `ingress: 'private'` (Cloud Run internal-only ingress);
 * - Authenticated: `ingress: 'public'` (all ingress); callers need Google Cloud permission to call it;
 * - Public: `ingress: 'public'` and `allowUnauthenticated: true`; Soldeck grants `allUsers` the
 *   invoker role, so anyone on the internet can call it. Turning Public on needs the Google
 *   account's run.services.setIamPolicy permission and the explicit confirmation of
 *   PUBLIC_ACCESS_STATEMENT (the server checks the confirmation; Google checks the permission).
 */
import {
  DEFAULT_SERVICE_EXPOSURE, PUBLIC_ACCESS_STATEMENT, exposureServiceFields, serviceExposure,
  type ServiceExposure,
} from '@soldeck/core';

export type { ServiceExposure };
export { PUBLIC_ACCESS_STATEMENT };

/** The default for every Deploy source: a reachable URL that still needs Google sign-in. */
export const DEFAULT_EXPOSURE: ServiceExposure = DEFAULT_SERVICE_EXPOSURE;

export interface ExposureOption {
  id: ServiceExposure;
  label: string;
  description: string;
}

export const EXPOSURE_OPTIONS: readonly ExposureOption[] = [
  {
    id: 'internal',
    label: 'Internal',
    description: "Only from inside the project's network.",
  },
  {
    id: 'authenticated',
    label: 'Authenticated',
    description: 'From the internet, but only callers with Google Cloud permission to call it.',
  },
  {
    id: 'public',
    label: 'Public',
    description: 'Anyone on the internet, without signing in.',
  },
];

export const EXPOSURE_HELP = 'Authenticated suits most services: the service gets a URL, and callers must sign in with Google Cloud permission to call it. You can change it later on the service page.';

/** Reach in plain words, used in Review: "reachable only from inside the project's network". */
export const EXPOSURE_REACH: Record<ServiceExposure, string> = {
  internal: "reachable only from inside the project's network",
  authenticated: 'reachable from the internet, but only by callers with Google Cloud permission to call it',
  public: 'reachable by anyone on the internet, without signing in',
};

/** Adjective used in "Creates a new … service". */
export const EXPOSURE_ADJECTIVE: Record<ServiceExposure, string> = {
  internal: 'internal',
  authenticated: 'authenticated',
  public: 'public',
};

/** The service spec fields Soldeck stores for an exposure. */
export function exposureSpec(exposure: ServiceExposure): { ingress: 'private' | 'public'; allowUnauthenticated?: true } {
  const fields = exposureServiceFields(exposure);
  return fields.allowUnauthenticated ? { ingress: fields.ingress, allowUnauthenticated: true } : { ingress: fields.ingress };
}

/** The exposure of a service spec (`ingress` and `allowUnauthenticated`). Unknown ingress reads as null. */
export function exposureFromSpec(spec: unknown): ServiceExposure | null {
  return serviceExposure(spec);
}

/** Narrows untrusted input; anything else is null. */
export function parseExposure(value: unknown): ServiceExposure | null {
  return value === 'internal' || value === 'authenticated' || value === 'public' ? value : null;
}

/** Making a service Public grants `allUsers` the invoker role on it. */
export const PUBLIC_EXPOSURE_PERMISSION = 'run.services.setIamPolicy';

/**
 * Why the signed-in Google account cannot choose Public, or null. `gate` is
 * `useProjectAccess().gate`.
 */
export function publicExposureGate(gate: (permission: string) => string | null): string | null {
  return gate(PUBLIC_EXPOSURE_PERMISSION);
}

/**
 * Whether a submission turns Public on and so needs the confirmation: the new exposure is Public
 * and the service was not Public before (a new service never was).
 */
export function turnsPublicOn(exposure: ServiceExposure, previous: ServiceExposure | null | undefined): boolean {
  return exposure === 'public' && previous !== 'public';
}

/** Review line for an existing service: its exposure is kept. */
export function keptExposureSentence(name: string, exposure: ServiceExposure | null): string {
  return exposure
    ? `Who can reach ${name} stays the same: ${EXPOSURE_ADJECTIVE[exposure]}, ${EXPOSURE_REACH[exposure]}.`
    : `Who can reach ${name} stays the same.`;
}
