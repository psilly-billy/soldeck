import type {
  BlueprintCategory, BlueprintDefinition, BlueprintId, BlueprintParams, BlueprintResource, DatabaseTier,
} from '@soldeck/core';
import { databaseTiersIn, serviceExposure } from '@soldeck/core';
import { EXPOSURE_OPTIONS } from '@/components/services/service-exposure';

export const BLUEPRINT_CATEGORY_LABELS: Record<'all' | BlueprintCategory, string> = {
  all: 'All',
  applications: 'Web apps',
  automation: 'Automation',
  content: 'Content',
  analytics: 'Analytics',
  ai: 'AI',
};

export const BLUEPRINT_DESCRIPTIONS: Record<BlueprintId, string> = {
  'web-app-postgres': 'Cloud Run web service, PostgreSQL database with its own user and DATABASE_URL, and a secret for app configuration.',
  'api-async-worker': 'Cloud Run API service, a worker service only the API may call, and a configuration secret.',
  'scheduled-etl': 'Scheduled Cloud Run job, Cloud Storage data bucket, and configuration secret.',
  'internal-admin-tool': 'Cloud Run admin service for signed-in callers only, PostgreSQL database with its own user and DATABASE_URL, and configuration secret.',
  'n8n-automation': 'Cloud Run service running the n8n image, connected to its own PostgreSQL database, with a generated encryption key, for workflow automation.',
  'self-hosted-analytics': 'Cloud Run service running the Umami analytics image, connected to its own PostgreSQL database, with a generated app secret.',
  'static-site-spa': 'Cloud Run web service paired with a Cloud Storage bucket for static site assets.',
  'webhook-receiver': 'Cloud Run webhook service, a processor service only the webhook may call, and a signing key secret.',
  'ai-rag-service': 'Cloud Run API service, PostgreSQL database with its own user and DATABASE_URL, document storage bucket, and config secret.',
};

export function blueprintDescription(blueprint: BlueprintDefinition): string {
  return BLUEPRINT_DESCRIPTIONS[blueprint.id] ?? blueprint.costEstimate.notes;
}

/**
 * The GCP permissions the signed-in Google account needs to launch this blueprint, for
 * `useProjectAccess().gate(...)`. Google still decides when the resources are created.
 */
export function blueprintPermissions(blueprint: Pick<BlueprintDefinition, 'requiredPermissions'>): string[] {
  return [...new Set(blueprint.requiredPermissions)];
}

/**
 * The database tier to show for a project in `region`: the chosen one when Cloud SQL offers it there, else
 * the smallest one it offers (micro is not offered in every region, cloud-sql-tiers.ts). No region known: as chosen.
 */
export function blueprintTierIn<T extends BlueprintParams['databaseTier']>(tier: T, region: string | undefined): T | DatabaseTier {
  if (!tier || !region) return tier;
  const offered = databaseTiersIn(region);
  return offered.includes(tier) ? tier : offered[0]!;
}

export function defaultBlueprintParams(blueprint: BlueprintDefinition, region?: string): BlueprintParams {
  const params: BlueprintParams = { stackPrefix: '' };
  for (const param of blueprint.parameters) {
    if (param.key === 'exposure') params.exposure = param.default;
    if (param.key === 'databaseTier') params.databaseTier = blueprintTierIn(param.default, region);
    if (param.key === 'pointInTimeRecovery') params.pointInTimeRecovery = param.default;
    if (param.key === 'schedule') params.schedule = param.default;
  }
  return params;
}

/**
 * One line per resource of the launch form. `filled`: the secrets the launch's database setup fills
 * (`BlueprintPreviewResponse.setup`); the others start empty.
 */
export function blueprintResourceSummary(resource: BlueprintResource, filled: ReadonlySet<string> = new Set()): {
  name: string;
  kindLabel: string;
  detail: string;
} {
  switch (resource.resourceType) {
    case 'service': {
      const exposure = serviceExposure(resource.spec);
      const reach = EXPOSURE_OPTIONS.find(option => option.id === exposure)?.label ?? `${resource.spec.ingress} ingress`;
      return {
        name: resource.spec.name,
        kindLabel: 'Cloud Run Service',
        detail: `${reach} · ${resource.spec.cpuPreset} vCPU · ${resource.spec.memoryPreset}` +
          ((resource.spec as { cpuAlwaysAllocated?: boolean }).cpuAlwaysAllocated === true ? ' · CPU always allocated' : '') +
          // The permission the launch grants: each caller's service account may invoke this service.
          (resource.spec.invokers?.length ? ` · ${resource.spec.invokers.join(', ')} may call it (Cloud Run invoker on this service)` : ''),
      };
    }
    case 'job':
      return {
        name: resource.spec.name,
        kindLabel: 'Cloud Run Job',
        detail: resource.spec.schedule ? `Schedule: ${resource.spec.schedule} (UTC)` : 'On demand',
      };
    case 'database':
      return {
        name: resource.spec.name,
        kindLabel: 'Cloud SQL Postgres',
        detail: `${resource.spec.tierPreset}`
          + ` · point-in-time recovery ${(resource.spec as { pointInTimeRecovery?: boolean }).pointInTimeRecovery === true ? 'on' : 'off'}`
          + ` · bound to ${resource.spec.boundWorkloads.join(', ') || 'none'}`,
      };
    case 'secret': {
      const variables = (resource.spec as { variables?: Record<string, string> }).variables ?? {};
      // Own keys only: a workload named like an Object member ("constructor") must not read one.
      const bound = resource.spec.boundWorkloads.map(name =>
        Object.hasOwn(variables, name) && typeof variables[name] === 'string' ? `${name} as ${variables[name]}` : name);
      return {
        name: resource.spec.name,
        kindLabel: 'Secret Manager',
        detail: `${filled.has(resource.spec.name) ? 'Filled by the launch once the database exists' : 'Empty initial secret'}`
          + ` · bound to ${bound.join(', ') || 'none'}`,
      };
    }
    case 'bucket':
      return {
        name: resource.spec.name,
        kindLabel: 'Cloud Storage Bucket',
        detail: `${resource.spec.storageClass} · bound to ${resource.spec.boundWorkloads.join(', ') || 'none'}`,
      };
  }
}

export function newBlueprintRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-000000000000'.replace(/[0]/g, () =>
    Math.floor(Math.random() * 16).toString(16),
  );
}
