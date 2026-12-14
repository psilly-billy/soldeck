import { gcpConsoleUrl, isUuid, soldeckArtifactRepository, type ExternalResourceLogEntry } from '@soldeck/core';
import { fetchCloudLogPage } from '@soldeck/gcp/gcp-cloud-logging';
import { GcpApiError } from '@soldeck/gcp/gcp-api-error';
import { GcpCredentialsError } from '@soldeck/gcp/gcp-user-credentials';
import { GcpUserTokenProvider } from '@soldeck/gcp/gcp-token-provider';
import { unexpectedErrorResponse } from './api-route';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { isHiddenFrom } from '../../../packages/db/src/project-reach';
import { getRuntime } from './runtime';

export type DiagnosticPhase = 'build' | 'migration';

export interface DeploymentDiagnostics {
  status: 'available' | 'no_data' | 'denied' | 'unavailable' | 'not_submitted' | 'awaiting_execution';
  entries: ExternalResourceLogEntry[];
  consoleUrl?: string;
  truncated?: boolean;
}

interface DeploymentDiagnosticTarget {
  projectId: string;
  region: string;
  resourceName: string;
  disconnected: boolean;
  buildId: string | null;
  buildSubmitted: boolean;
  migrationOperationName: string | null;
  migrationSubmitted: boolean;
  migrationJobName: string | null;
  commitSha: string;
  repository: string | null;
  createdAt: Date;
}

async function resolveTarget(organizationId: string, deploymentId: string) {
  const { pool } = await getRuntime();
  const { rows: [target] } = await pool.query<DeploymentDiagnosticTarget>(`
    SELECT ct.project_id AS "projectId", ct.default_region AS region,
      ct.disconnected_at IS NOT NULL AS disconnected, mr.name AS "resourceName",
      d.build_id AS "buildId", d.build_submitted_at IS NOT NULL AS "buildSubmitted",
      d.migration_submitted_at IS NOT NULL AS "migrationSubmitted",
      d.migration_operation_name AS "migrationOperationName", job.name AS "migrationJobName",
      d.commit_sha AS "commitSha", d.source_config->>'repo' AS repository, d.created_at AS "createdAt"
    FROM deployments d
    JOIN environments e ON (e.organization_id, e.id) = (d.organization_id, d.environment_id)
    JOIN cloud_targets ct ON (ct.organization_id, ct.id) = (e.organization_id, e.cloud_target_id)
    JOIN managed_resources mr ON (mr.organization_id, mr.environment_id, mr.id) =
      (d.organization_id, d.environment_id, d.managed_resource_id)
    LEFT JOIN managed_resources job ON (job.organization_id, job.environment_id) =
      (d.organization_id, d.environment_id) AND job.id::text = d.source_config->>'preDeployMigrationJobId'
      AND job.resource_type = 'job'
    WHERE d.organization_id = $1 AND d.id = $2`, [organizationId, deploymentId]);
  return target;
}

interface BuildIdentity {
  id?: string;
  projectId?: string;
  tags?: string[];
  images?: string[];
  source?: { gitSource?: { url?: string; revision?: string } };
}

interface MigrationOperation {
  name?: string;
  metadata?: { name?: string };
  response?: { name?: string };
}

const validRunName = (value: string) => /^[a-z][a-z0-9-]{0,62}$/.test(value);

function executionName(operation: MigrationOperation, target: DeploymentDiagnosticTarget) {
  for (const value of [operation.response?.name, operation.metadata?.name]) {
    const parts = value?.split('/');
    if (parts?.length === 8 && parts[0] === 'projects' &&
      (parts[1] === target.projectId || /^\d+$/.test(parts[1])) && parts[2] === 'locations' &&
      parts[3] === target.region && parts[4] === 'jobs' && parts[5] === target.migrationJobName &&
      parts[6] === 'executions' && validRunName(parts[7])) return parts[7];
  }
}

export async function readDeploymentDiagnostics(
  target: DeploymentDiagnosticTarget, deploymentId: string, phase: DiagnosticPhase,
  signal: AbortSignal, provider = new GcpUserTokenProvider(),
): Promise<DeploymentDiagnostics> {
  const project = encodeURIComponent(target.projectId);
  let consoleUrl: string | undefined;
  const status = (value: DeploymentDiagnostics['status']): DeploymentDiagnostics => ({ status: value, entries: [], consoleUrl });
  try {
    const filters = [`resource.labels.project_id=${JSON.stringify(target.projectId)}`,
      `timestamp>=${JSON.stringify(new Date(target.createdAt).toISOString())}`];
    if (phase === 'build') {
      if (!target.buildSubmitted) return status('not_submitted');
      consoleUrl = `https://console.cloud.google.com/cloud-build/builds?project=${project}`;
      if (target.disconnected) return status('unavailable');
      if (!target.buildId || !isUuid(target.buildId) || !target.repository) return status('awaiting_execution');
      const buildId = encodeURIComponent(target.buildId);
      const build = await provider.requestJson<BuildIdentity>(target.projectId,
        `https://cloudbuild.googleapis.com/v1/projects/${project}/builds/${buildId}`, { signal });
      // Recovery can save an operator-supplied ID before the worker verifies it.
      const image = `${target.region}-docker.pkg.dev/${target.projectId}/${soldeckArtifactRepository()}/${target.resourceName}:${deploymentId}`;
      if (build.id !== target.buildId || build.projectId !== target.projectId ||
        !(build.tags?.includes(`soldeck-deploy-${deploymentId}`) || build.tags?.includes(`soldeck-deploy-${deploymentId.slice(0, 8)}`)) ||
        !build.images?.includes(image) || build.source?.gitSource?.url !== `https://github.com/${target.repository}.git` ||
        build.source.gitSource.revision !== target.commitSha) return status('unavailable');
      consoleUrl = `https://console.cloud.google.com/cloud-build/builds/${buildId}?project=${project}`;
      filters.push('resource.type="build"', `resource.labels.build_id=${JSON.stringify(target.buildId)}`);
    } else {
      if (!target.migrationSubmitted) return status('not_submitted');
      if (!target.migrationJobName || !validRunName(target.migrationJobName)) return status('awaiting_execution');
      consoleUrl = gcpConsoleUrl(target.projectId, target.region, 'job', target.migrationJobName);
      if (target.disconnected) return status('unavailable');
      const parts = target.migrationOperationName?.split('/');
      if (parts?.length !== 6 || parts[0] !== 'projects' ||
        (parts[1] !== target.projectId && !/^\d+$/.test(parts[1])) || parts[2] !== 'locations' ||
        parts[3] !== target.region || parts[4] !== 'operations' || !/^[\w-]+$/.test(parts[5])) {
        return status('awaiting_execution');
      }
      const operationPath = parts.map(encodeURIComponent).join('/');
      const canonicalOperationPath = ['projects', target.projectId, ...parts.slice(2)].map(encodeURIComponent).join('/');
      const operation = await provider.requestJson<MigrationOperation>(target.projectId,
        `https://run.googleapis.com/v2/${canonicalOperationPath}`, { signal });
      if (operation.name !== operationPath && operation.name !== canonicalOperationPath) return status('unavailable');
      const execution = executionName(operation, target);
      if (!execution) return status('awaiting_execution');
      filters.push('resource.type="cloud_run_job"', `resource.labels.location=${JSON.stringify(target.region)}`,
        `resource.labels.job_name=${JSON.stringify(target.migrationJobName)}`,
        `labels."run.googleapis.com/execution_name"=${JSON.stringify(execution)}`);
    }

    let pageToken: string | undefined;
    for (let attempt = 0; attempt < 3; attempt += 1) {
      const page = await fetchCloudLogPage(provider, target.projectId, filters.join(' AND '), 50, pageToken, signal);
      if (page.entries.length) return {
        status: 'available', consoleUrl,
        truncated: Boolean(page.nextPageToken) || page.entries.some(entry => entry.message.length > 4000),
        entries: page.entries.map(entry => ({ ...entry, message: entry.message.slice(0, 4000) })),
      };
      if (!page.nextPageToken) return status('no_data');
      pageToken = page.nextPageToken;
    }
    return status('unavailable');
  } catch (error) {
    if ((error instanceof GcpApiError || error instanceof GcpCredentialsError) &&
      (error.status === 401 || error.status === 403)) return status('denied');
    return status('unavailable');
  }
}

export async function getDeploymentDiagnostics(
  request: Request, deploymentId: string, getTarget = resolveTarget, readDiagnostics = readDeploymentDiagnostics,
) {
  try {
    const actor = await authorizeRequest(request);
    const phase = new URL(request.url).searchParams.get('phase');
    if (!isUuid(deploymentId) || (phase !== 'build' && phase !== 'migration')) {
      return jsonNoStore({ error: 'Choose a Deployment and a diagnostics phase.' }, { status: 400 });
    }
    // A Deployment of a project the account cannot reach is answered like one that does not exist (docs/adr/0006).
    const hidden = actor.hiddenCloudTargetIds?.length ? await isHiddenFrom((await getRuntime()).pool, actor, deploymentId) : false;
    const target = hidden ? undefined : await getTarget(actor.organizationId, deploymentId);
    if (!target) return jsonNoStore({ error: 'Deployment not found.' }, { status: 404 });
    if (process.env.SOLDECK_USE_FAKE_CLOUD === 'true') {
      const submitted = phase === 'build' ? target.buildSubmitted : target.migrationSubmitted;
      return jsonNoStore({ status: submitted ? 'unavailable' : 'not_submitted', entries: [] } satisfies DeploymentDiagnostics);
    }
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(15_000)]);
    const result = await readDiagnostics(target, deploymentId, phase, signal);
    request.signal.throwIfAborted();
    return jsonNoStore(result);
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (request.signal.aborted) return jsonNoStore({ error: 'Deployment diagnostics were cancelled.' }, { status: 499 });
    // Nearly always Google not answering: 502, logged with the request id like every unforeseen failure.
    return unexpectedErrorResponse(error, 'Could not load Deployment diagnostics.', undefined, 502);
  }
}
