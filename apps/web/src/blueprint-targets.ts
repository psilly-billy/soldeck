import type { ActorContext } from '../../../packages/core/src/actor';
import { pickDefaultEnvironment, type Application, type Environment } from '../../../packages/core/src/applications';
import { getApplicationsRuntime, getCloudTargets } from './runtime';

export interface BlueprintTargetOption {
  id: string;
  projectId: string;
  displayName: string;
  /** The project's region, where a launch creates its resources (decides which database tiers Cloud SQL offers). */
  region?: string;
  defaultEnvironmentId: string | null;
  environments: Array<{
    id: string;
    applicationId: string;
    applicationName: string;
    name: string;
    protectionTier: 'standard' | 'protected';
    /** The environment holds each change at its preview until you approve it. */
    reviewChanges?: boolean;
  }>;
}

export interface BlueprintTargetOptions {
  targets: BlueprintTargetOption[];
}

export function selectDefaultEnvironment(
  projectId: string,
  apps: readonly Application[],
  envsByApp: ReadonlyMap<string, readonly Environment[]>,
  cloudTargetId: string,
): string | null {
  const environments = apps.flatMap(app => (envsByApp.get(app.id) ?? [])
    .filter(env => env.cloudTargetId === cloudTargetId)
    .map(env => ({ ...env, applicationId: app.id, applicationName: app.name })));
  return pickDefaultEnvironment(projectId, environments)?.id ?? null;
}

export async function loadBlueprintTargetOptions(actor: ActorContext): Promise<BlueprintTargetOptions> {
  const [cloudTargets, applications] = await Promise.all([getCloudTargets(actor), getApplicationsRuntime(actor)]);
  const [targets, apps] = await Promise.all([cloudTargets.list(), applications.listApplications()]);
  const envsByApp = new Map(await Promise.all(apps.map(async app => [app.id, await applications.listEnvironments(app.id)] as const)));
  const byTarget = new Map<string, BlueprintTargetOption['environments']>();
  for (const app of apps) {
    for (const { id, applicationId, cloudTargetId, name, protectionTier, reviewChanges } of envsByApp.get(app.id) ?? []) {
      const options = byTarget.get(cloudTargetId) ?? [];
      options.push({ id, applicationId, applicationName: app.name, name, protectionTier, reviewChanges: reviewChanges === true });
      byTarget.set(cloudTargetId, options);
    }
  }
  const connected = (target: { status: string; disconnectedAt?: unknown }) =>
    target.status !== 'disconnected' && target.disconnectedAt == null;
  return {
    targets: targets.filter(connected).map(({ id, projectId, displayName, defaultRegion }) => ({
      id, projectId, displayName, region: defaultRegion,
      defaultEnvironmentId: selectDefaultEnvironment(projectId, apps, envsByApp, id),
      environments: byTarget.get(id) ?? [],
    })),
  };
}
