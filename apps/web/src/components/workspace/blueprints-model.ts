import type {
  BlueprintCategory, BlueprintDefinition, BlueprintId, BlueprintParams, BlueprintResource,
} from '@soldeck/core';
import { serviceExposure } from '@soldeck/core';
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
  'web-app-postgres': 'Cloud Run web service, PostgreSQL database, and a secret for app configuration.',
  'api-async-worker': 'Cloud Run API service, a worker service only the API may call, and a configuration secret.',
  'scheduled-etl': 'Scheduled Cloud Run job, Cloud Storage data bucket, and configuration secret.',
  'internal-admin-tool': 'Cloud Run admin service for signed-in callers only, PostgreSQL database, and configuration secret.',
  'n8n-automation': 'Cloud Run service running the n8n image, PostgreSQL database, and encryption key secret for workflow automation.',
  'self-hosted-analytics': 'Cloud Run service for the Umami analytics image, PostgreSQL database, and configuration secret.',
  'static-site-spa': 'Cloud Run web service paired with a Cloud Storage bucket for static site assets.',
  'webhook-receiver': 'Cloud Run webhook service, a processor service only the webhook may call, and a signing key secret.',
  'ai-rag-service': 'Cloud Run API service, PostgreSQL database, document storage bucket, and config secret.',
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

export function defaultBlueprintParams(blueprint: BlueprintDefinition): BlueprintParams {
  const params: BlueprintParams = { stackPrefix: '' };
  for (const param of blueprint.parameters) {
    if (param.key === 'exposure') params.exposure = param.default;
    if (param.key === 'databaseTier') params.databaseTier = param.default;
    if (param.key === 'schedule') params.schedule = param.default;
  }
  return params;
}

export function blueprintResourceSummary(resource: BlueprintResource): {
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
        detail: `${resource.spec.tierPreset} · bound to ${resource.spec.boundWorkloads.join(', ') || 'none'}`,
      };
    case 'secret':
      return {
        name: resource.spec.name,
        kindLabel: 'Secret Manager',
        detail: `Empty initial secret · bound to ${resource.spec.boundWorkloads.join(', ') || 'none'}`,
      };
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
