/**
 * Server side of the Deploy flow, shared by `/projects/{id}/environments/{envId}/deploy` and the
 * older `/projects/{id}/environments/{envId}/github-deploy` (which opens it with GitHub preselected
 * and is where the GitHub App setup returns, with `?githubSetup=`).
 *
 * `?service={managedResourceId}` preselects a service of this environment as the target (the
 * service page's Deploy button links here with it), `?traffic=none` preselects "Deploy without
 * traffic". Both are only a starting point: every request is checked again by its API.
 *
 * Without a GitHub App on this install the page opens on "Container image", which needs nothing
 * set up; the GitHub option says what is missing and links the guide.
 */
import Link from 'next/link';
import { redirect } from 'next/navigation';
import { AuthGate } from '@/components/auth-gate';
import { Breadcrumbs } from '@/components/breadcrumbs';
import { PageHeading } from '@/components/page-heading';
import { Sensitive } from '@/components/sensitive';
import { DeployFlow } from '@/components/services/deploy-flow';
import { GITHUB_APP_NOT_SET_UP } from '@/components/services/github-app-setup';
import { NEW_SERVICE_TARGET, NO_TRAFFIC_PARAM, deployTargetServices, type DeployTargetService } from '@/components/services/deploy-target';
import { buttonVariants } from '@/components/ui/button';
import { InlineAlert } from '@/components/workspace/primitives';
import { getExternalResourcesService } from '@/external-resources-api';
import { githubAppSetupAvailable } from '@/github-app-api';
import { getManagedResources } from '@/managed-resources-api';
import { projectBillingOff } from '@/lib/billing-state';
import { getApplicationsRuntime, getBillingRuntime } from '@/runtime';
import {
  parseDeploySource, resourceDetailHref, withSearchParams, workspaceHref, type DeploySource, type PageSearchParams,
} from '@/lib/workspace-urls';
import { resolvePageAuth } from '@/server-auth';
import { changesWaitForReview, type ActorContext } from '@soldeck/core';
import { firstParam, loadEnvironment } from './workspace-page';

/** Services of the environment as Deploy targets. Empty when they cannot be read: "New service" still works. */
async function loadTargetServices(actor: ActorContext, environmentId: string, cloudTargetId: string, region: string) {
  const [managed, external] = await Promise.all([
    getManagedResources(actor).then(store => store.listForEnvironment(environmentId)).catch(() => []),
    getExternalResourcesService(actor).then(store => store.listForCloudTarget(cloudTargetId)).catch(() => []),
  ]);
  return deployTargetServices(managed, external, region);
}

export async function renderDeployPage({ params, searchParams, canonicalHref, defaultSource }: {
  params: Promise<{ id: string; envId: string }>;
  searchParams?: Promise<PageSearchParams>;
  /** This route's URL for another project and environment, used when the project in the URL is wrong. */
  canonicalHref: (projectRecordId: string, environmentId: string) => string;
  /** Source preselected when the query has no `?source=`. */
  defaultSource: DeploySource;
}) {
  const auth = await resolvePageAuth();
  if (auth.status !== 'authenticated') return <AuthGate status={auth.status} message={auth.message} />;

  const [{ id, envId }, query] = await Promise.all([params, searchParams]);
  const { environment, cloudTarget } = await loadEnvironment(auth.actor, envId);
  if (cloudTarget.id !== id) {
    redirect(withSearchParams(canonicalHref(cloudTarget.id, environment.id), query));
  }
  const githubSetup = firstParam(query?.githubSetup);
  const githubUnavailable = githubAppSetupAvailable() ? undefined : GITHUB_APP_NOT_SET_UP;
  // A source in the link is kept; otherwise a fresh install opens on the source that works without set-up.
  const source = parseDeploySource(firstParam(query?.source)) ?? (githubUnavailable && defaultSource === 'github' ? 'image' : defaultSource);
  const requestedService = firstParam(query?.service)?.trim() || undefined;
  const protectedName = environment.protectionTier === 'protected' ? environment.name : undefined;
  // A new service's setup waits for approval here too (Protected, or "Review changes to resources").
  const reviewChanges = changesWaitForReview(environment);
  // Only a disconnected project blocks the page. The Deploy button itself is disabled when the
  // signed-in Google account lacks the GCP permission; a Protected environment asks "Are you sure?".
  const blocked = cloudTarget.disconnectedAt !== null
    ? 'Reconnect this GCP project from Projects to deploy a Service.'
    : undefined;
  const [environments, services, billingOff] = blocked ? [[], [] as DeployTargetService[], null] : await Promise.all([
    (await getApplicationsRuntime(auth.actor))
      .listProjectEnvironments(cloudTarget.id)
      .then(list => list.map(item => ({ id: item.id, name: item.name, protectionTier: item.protectionTier })))
      .catch(() => []),
    loadTargetServices(auth.actor, environment.id, cloudTarget.id, cloudTarget.defaultRegion),
    // The same read-only answer Cost & Billing shows: a missing or turned-off billing account is said up front.
    // Cap the wait so a slow Google Cloud billing/budgets response never stalls rendering the Deploy page.
    (async () => {
      let timer: ReturnType<typeof setTimeout> | undefined;
      try {
        return await Promise.race([
          getBillingRuntime(auth.actor).then(runtime => runtime.get(cloudTarget.id)).then(projectBillingOff),
          new Promise<null>(resolve => { timer = setTimeout(() => resolve(null), 1_500); }),
        ]);
      } finally {
        if (timer) clearTimeout(timer);
      }
    })().catch(() => null),
  ]);

  const requested = requestedService ? services.find(item => item.id === requestedService && item.origin === 'managed') : undefined;
  const initialTarget = requested && !requested.disabledReason ? requested.id : NEW_SERVICE_TARGET;
  const targetNotice = !requestedService || blocked || initialTarget !== NEW_SERVICE_TARGET ? undefined
    : requested ? `Soldeck cannot deploy to ${requested.name} here. ${requested.disabledReason}`
    : 'The service in the link is not in this environment. Choose where to deploy below.';
  // Cancel returns to the service page the flow was opened from, otherwise to the workspace.
  const cancelHref = requested
    ? resourceDetailHref({ kind: 'service', origin: 'managed', id: requested.id })
    : workspaceHref(cloudTarget.id, environment.id);

  return (
    <main id="main-content" className="page-content">
      <div className="mx-auto grid max-w-3xl gap-5">
        <Breadcrumbs
          project={{ id: cloudTarget.id, projectId: cloudTarget.projectId }}
          environment={{ id: environment.id, name: environment.name }}
          current="Deploy"
        />
        <PageHeading
          title="Deploy"
          description={(
            <>
              {environment.name} · <Sensitive value={cloudTarget.projectId} what="project ID" kind="project-id" /> · {cloudTarget.defaultRegion}
            </>
          )}
        >
          <Link href={cancelHref} className={buttonVariants({ variant: 'outline', size: 'sm' })}>
            {blocked ? 'Back' : 'Cancel'}
          </Link>
        </PageHeading>
        {blocked
          ? <InlineAlert tone="warning">{blocked}</InlineAlert>
          : <DeployFlow cloudTargetId={cloudTarget.id} region={cloudTarget.defaultRegion} environmentId={environment.id} environments={environments}
              initialSource={source} protectedName={protectedName} reviewChanges={reviewChanges} canInstall
              githubSetup={githubSetup} githubUnavailable={githubUnavailable} services={services}
              initialTarget={initialTarget} initialPromote={firstParam(query?.traffic) !== NO_TRAFFIC_PARAM}
              targetNotice={targetNotice} billingOff={billingOff} />}
      </div>
    </main>
  );
}
