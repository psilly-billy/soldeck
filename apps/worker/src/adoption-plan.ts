import type { ServiceNativeIdentity } from '../../../packages/core/src/resource-adoption';

export const adoptedServiceAddress = 'google_cloud_run_v2_service.adopted' as const;
const provider = 'registry.opentofu.org/hashicorp/google';

export function adoptedServiceProviderId(identity: ServiceNativeIdentity) {
  return `projects/${identity.projectId}/locations/${identity.region}/services/${identity.nativeName}`;
}

export function adoptedServiceStatePrefix(organizationId: string, environmentId: string, resourceId: string) {
  return `soldeck/${organizationId}/${environmentId}/adopted-services/${resourceId}`;
}

interface PlanResourceChange {
  address?: string;
  previous_address?: string;
  deposed?: string;
  mode?: string;
  type?: string;
  provider_name?: string;
  change?: {
    actions?: string[];
    importing?: { id?: string };
    after?: { project?: string; location?: string; name?: string };
  };
}

interface AdoptionPlan {
  format_version?: string;
  errored?: boolean;
  complete?: boolean;
  resource_changes?: PlanResourceChange[];
  resource_drift?: unknown[];
  deferred_changes?: unknown[];
  action_invocations?: unknown[];
  output_changes?: Record<string, { actions?: string[] }>;
}

export function verifyAdoptionPlan(plan: AdoptionPlan, identity: ServiceNativeIdentity): void {
  const fail = () => { throw new Error('The saved plan must contain exactly one Cloud Run service import and no other actions.'); };
  if (!plan?.format_version?.startsWith('1.') || plan.errored || plan.complete === false ||
      (plan.resource_drift?.length ?? 0) > 0 || (plan.deferred_changes?.length ?? 0) > 0 ||
      (plan.action_invocations?.length ?? 0) > 0 || Object.keys(plan.output_changes ?? {}).length > 0 ||
      !Array.isArray(plan.resource_changes) || plan.resource_changes.length !== 1) {
    return fail();
  }
  const [resource] = plan.resource_changes;
  const change = resource?.change;
  if (resource?.address !== adoptedServiceAddress || resource.previous_address !== undefined ||
      resource.deposed !== undefined || resource.mode !== 'managed' || resource.type !== 'google_cloud_run_v2_service' ||
      (resource.provider_name !== provider && resource.provider_name !== 'registry.terraform.io/hashicorp/google') ||
      change?.actions?.length !== 1 || change.actions[0] !== 'no-op' ||
      change.importing?.id !== adoptedServiceProviderId(identity) ||
      change.after?.project !== identity.projectId || change.after.location !== identity.region ||
      change.after.name !== identity.nativeName) {
    fail();
  }
}
