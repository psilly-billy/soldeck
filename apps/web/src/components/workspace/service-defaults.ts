/**
 * Defaults of a new Cloud Run Service, shared by "New resource → Service" and the Deploy flow's
 * container-image path so both submit exactly the same spec when the operator changes nothing.
 * Maximum concurrency and request timeout are left out by default, so Cloud Run's own settings apply.
 * `ingress: 'public'` without `allowUnauthenticated` is the default exposure, Authenticated: the
 * service gets a URL and callers need Google Cloud permission (see `service-exposure.ts`).
 */
export const NEW_SERVICE_DEFAULTS = {
  port: 8080,
  ingress: 'public',
  cpuPreset: '1',
  memoryPreset: '512Mi',
  minInstances: 0,
  maxInstances: 3,
} as const;
