/**
 * Where the Deploy flow sends code: a new service, or a service that already runs in this
 * environment. Pure helpers shared by the Deploy page (server) and the flow (client).
 *
 * Soldeck deploys only to services it created and still configures. A service found in GCP and a
 * service adopted into Soldeck both keep their configuration in GCP, so neither can be a target:
 * adopting does not change that. They are listed so people can see why they cannot be picked,
 * never offered as a target.
 */
import type { ExternalResource, ManagedResource } from '@soldeck/core';
import { EXPOSURE_ADJECTIVE, EXPOSURE_REACH, exposureFromSpec, type ServiceExposure } from './service-exposure';

export interface DeployTargetService {
  id: string;
  name: string;
  origin: 'managed' | 'external';
  /** Why Soldeck cannot deploy to this service here. `null` when it can. */
  disabledReason: string | null;
  /** Who can reach a Soldeck-managed service today, from its stored access settings. Deploying keeps it. */
  exposure?: ServiceExposure | null;
}

/** `'new'` or the id of a Soldeck-managed service. */
export type DeployTargetId = 'new' | (string & {});

export const NEW_SERVICE_TARGET = 'new';

/** Same sentences as the service page header (`service-detail-body.tsx`). */
export const ADOPTED_SERVICE_REASON = 'Adopted from GCP: it keeps its configuration in GCP, so Soldeck does not deploy to it. Deploy to it from GCP.';
export const EXTERNAL_SERVICE_REASON = 'Existing in GCP. Soldeck deploys only to services it created, so deploy to this one from GCP.';

/**
 * Services of one environment as Deploy targets: Soldeck-managed ones first, then services that
 * exist only in GCP (in the project's region, without a managed twin), each sorted by name.
 */
export function deployTargetServices(
  managed: readonly ManagedResource[],
  external: readonly ExternalResource[],
  region: string,
): DeployTargetService[] {
  const services = managed.filter(resource => resource.resourceType === 'service');
  const managedNames = new Set(services.map(resource => resource.adoption?.identity.nativeName ?? resource.name));
  const byName = (a: DeployTargetService, b: DeployTargetService) => a.name.localeCompare(b.name);
  return [
    ...services.map((resource): DeployTargetService => ({
      id: resource.id,
      name: resource.name,
      origin: 'managed',
      ...(exposureFromSpec(resource.spec) ? { exposure: exposureFromSpec(resource.spec) } : {}),
      disabledReason: resource.adoption ? ADOPTED_SERVICE_REASON
        : !resource.appliedTopology
          ? resource.status === 'failed'
            ? 'Setting up this service failed. Fix or remove it from its page first.'
            : 'Available once this service is set up in Google Cloud.'
          : null,
    })).sort(byName),
    ...external
      .filter(resource => resource.resourceType === 'service' && resource.region === region && !managedNames.has(resource.nativeName))
      .map((resource): DeployTargetService => ({
        id: resource.id, name: resource.nativeName, origin: 'external', disabledReason: EXTERNAL_SERVICE_REASON,
      }))
      .sort(byName),
  ];
}

/** The `?traffic=` value written when the new revision should not get traffic. */
export const NO_TRAFFIC_PARAM = 'none';

/** Review sentence for a deploy to an existing service. */
export function existingServiceSummary(name: string, promote: boolean): string {
  return promote
    ? `Updates ${name}: new revision, sends 100% of traffic to it.`
    : `Updates ${name}: new revision with no traffic. Promote it later from the service page.`;
}

/** Review sentence for a deploy that creates a service, with who can reach it in plain words. */
export function newServiceSummary({ name, exposure, minInstances, maxInstances, promote }: {
  name: string; exposure: ServiceExposure; minInstances: string | number; maxInstances: string | number; promote: boolean;
}): string {
  const created = `Creates a new ${EXPOSURE_ADJECTIVE[exposure]} service ${name || '(unnamed)'}: ${EXPOSURE_REACH[exposure]}.`;
  const scale = `Scales ${minInstances}–${maxInstances} instances`;
  return promote
    ? `${created} ${scale} and sends 100% of traffic to the new revision.`
    : `${created} ${scale}. The new revision gets no traffic until you promote it from the service page.`;
}
