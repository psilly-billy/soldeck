import { EnvironmentNotFound } from '../../../packages/core/src/applications';
import type { ActorContext } from '../../../packages/core/src/actor';
import { ManagedResourceNotFound } from '../../../packages/core/src/managed-resources';
import { serviceCopyPlan, ServiceCopyRefused, type ServiceCopyPlan } from '../../../packages/db/src/service-copy';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { getRuntime } from './runtime';

/**
 * `GET /api/environments/{id}/services/{serviceId}/copy-plan`: what "Copy to another environment"
 * would do with one service Soldeck manages. Reads Soldeck's records only; nothing is written and
 * Google Cloud is not asked.
 *
 * - no query: `{ source, candidates, target: null }`: the image the service runs and every other
 *   environment of its Application, each with whether it can take the copy and why not.
 * - `?targetEnvironmentId=<id>`: also `target`, what the copy would do there. `&targetServiceId=<id>`
 *   copies onto that service, `&targetServiceId=new` makes a new one, and without it the service
 *   that already has the proposed name is taken, if there is one.
 *
 * 404 for an environment or service that does not exist or is in a project the signed-in account
 * cannot reach; 409 with the reason when the copy cannot be made (an adopted service, no image
 * running yet, another Google Cloud project, the same environment).
 */
export function getServiceCopyPlan(environmentId: string, serviceId: string, request: Request,
  plan: (actor: ActorContext, ...ids: PlanIds) => Promise<ServiceCopyPlan> = planWithRuntime) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    const query = new URL(request.url).searchParams;
    const target = query.get('targetEnvironmentId') ?? undefined;
    const targetService = query.get('targetServiceId');
    return jsonNoStore(await plan(actor, environmentId, serviceId, target,
      targetService === null ? undefined : targetService === 'new' ? null : targetService));
  }, {
    failure: 'Soldeck could not work out this copy. Try again.',
    errors: error => {
      if (error instanceof EnvironmentNotFound || error instanceof ManagedResourceNotFound) return jsonNoStore({ error: error.message }, { status: 404 });
      if (error instanceof ServiceCopyRefused) return jsonNoStore({ error: error.message }, { status: 409 });
      return null;
    },
  });
}

/** The source environment and service, the target environment, and the service there (null: a new one). */
type PlanIds = [environmentId: string, serviceId: string, targetEnvironmentId?: string, targetServiceId?: string | null];

async function planWithRuntime(actor: ActorContext, ...ids: PlanIds) {
  return serviceCopyPlan((await getRuntime()).pool, actor, ...ids);
}
