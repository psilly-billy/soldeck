import { soldeckArtifactRepository, soldeckCleanupPolicies, type ImageCleanupSettings } from '@soldeck/core';
import { GcpApiError } from '@soldeck/gcp/gcp-api-error';
import type { GcpUserTokenProvider } from '@soldeck/gcp/gcp-token-provider';
import { apisTurnedOnNote, checkRequiredGcpApis } from './opentofu-google-apis';

const requiredApis = [
  'artifactregistry.googleapis.com',
  'cloudbuild.googleapis.com',
  'cloudresourcemanager.googleapis.com',
  'iam.googleapis.com',
  'run.googleapis.com',
  'storage.googleapis.com',
];
const registryApi = 'https://artifactregistry.googleapis.com/v1';
const repositoryId = soldeckArtifactRepository();
const writerRole = 'roles/artifactregistry.writer';
const registryPushRoles = new Set([
  writerRole, 'roles/artifactregistry.repoAdmin', 'roles/artifactregistry.editor', 'roles/artifactregistry.admin',
]);
const inheritedPushRoles = new Set([
  ...registryPushRoles, 'roles/cloudbuild.builds.builder', 'roles/run.builder', 'roles/editor', 'roles/owner',
]);
const pollIntervalMs = 1_000;
const maxPollAttempts = 90;
const iamAttempts = 3;
const waitToPoll = () => new Promise(resolve => setTimeout(resolve, pollIntervalMs));

interface Repository {
  format?: string;
  mode?: string;
}

interface RepositoryOperation {
  name?: string;
  done?: boolean;
  error?: { code?: number };
}

interface IamPolicy {
  version?: number;
  etag?: string;
  bindings?: { role: string; members: string[]; condition?: object }[];
}

/**
 * Gets a project ready for building images, as the signed-in Google account, as part of a deploy
 * the user started. Returns one log line per API it turned on.
 *
 * A repository it creates gets Soldeck's image cleanup rules for `cleanup` (the settings of the
 * environments in this project and region). Those rules delete only images Soldeck later marks as
 * unused (see image-cleanup.ts), so a new repository loses nothing until such a check has run. An
 * existing repository's rules are never changed here: that is the environment's image cleanup
 * preview, applied by the user.
 */
export async function ensureImageBuildDependencies(
  projectId: string, region: string, tokens: GcpUserTokenProvider, cleanup?: ImageCleanupSettings,
): Promise<string[]> {
  const notes = apisTurnedOnNote(projectId, await checkRequiredGcpApis(projectId, requiredApis, await tokens.getAccessToken(projectId)));

  const project = encodeURIComponent(projectId);
  const location = encodeURIComponent(region);
  const parent = `projects/${project}/locations/${location}`;
  const repositoriesUrl = `${registryApi}/${parent}/repositories`;
  const repositoryUrl = `${repositoriesUrl}/${repositoryId}`;
  const repositoryDescription = `Artifact Registry repository "${repositoryId}" in ${projectId}/${region}`;
  const request = async <T>(url: string, permission: string, init?: RequestInit): Promise<T> => {
    try {
      return await tokens.requestJson<T>(projectId, url, { redirect: 'error', ...init });
    } catch (error) {
      if (error instanceof GcpApiError && error.status === 403) {
        throw new GcpApiError(
          `${error.message} Building images needs ${permission} in ${projectId}.`,
          error.status, error.endpoint,
        );
      }
      throw error;
    }
  };
  const submitPermission = 'cloudbuild.builds.create';
  const submission = await request<{ permissions?: string[] }>(
    `https://cloudresourcemanager.googleapis.com/v1/projects/${project}:testIamPermissions`, submitPermission,
    { method: 'POST', body: JSON.stringify({ permissions: [submitPermission] }) },
  );
  if (!submission.permissions?.includes(submitPermission)) {
    throw new Error(`Your Google account doesn't have ${submitPermission} in ${projectId}, so Soldeck cannot build the image.`);
  }
  const [target, identity] = await Promise.all([
    request<{ projectNumber?: string }>(
      `https://cloudresourcemanager.googleapis.com/v1/projects/${project}`, 'resourcemanager.projects.get',
    ),
    // Global builds use the global default account even when the image repository is regional.
    request<{ serviceAccountEmail?: string }>(
      `https://cloudbuild.googleapis.com/v1/projects/${project}/locations/global/defaultServiceAccount`, 'cloudbuild.builds.get',
    ),
  ]);
  const projectNumber = target.projectNumber;
  const email = identity.serviceAccountEmail?.split('/').at(-1);
  if (!projectNumber || !/^\d+$/.test(projectNumber) ||
      (email !== `${projectNumber}@cloudbuild.gserviceaccount.com` &&
       email !== `${projectNumber}-compute@developer.gserviceaccount.com`)) {
    throw new Error(`Cloud Build did not return a default service account for project "${projectId}". Check the project's Cloud Build default service account settings.`);
  }

  const readRepository = () => request<Repository>(repositoryUrl, 'artifactregistry.repositories.get').catch(error => {
    if (error instanceof GcpApiError && error.status === 404) return undefined;
    throw error;
  });
  let repository = await readRepository();
  if (!repository) {
    let operation = await request<RepositoryOperation>(
      `${repositoriesUrl}?repositoryId=${repositoryId}`, 'artifactregistry.repositories.create',
      { method: 'POST', body: JSON.stringify({
        format: 'DOCKER', mode: 'STANDARD_REPOSITORY', description: 'Soldeck deployment images',
        ...(cleanup ? { cleanupPolicies: soldeckCleanupPolicies(cleanup), cleanupPolicyDryRun: cleanup.dryRun } : {}),
      }) },
    ).catch(error => {
      if (error instanceof GcpApiError && error.status === 409) return undefined;
      throw error;
    });

    for (let attempt = 0; operation && !operation.done && !operation.error && attempt < maxPollAttempts; attempt++) {
      const path = operation.name?.split('/');
      if (path?.length !== 6 || path[0] !== 'projects' || (path[1] !== project && path[1] !== projectNumber) ||
          path[2] !== 'locations' || path[3] !== location || path[4] !== 'operations' || !/^[\w-]+$/.test(path[5] ?? '')) {
        throw new Error(`Artifact Registry returned an invalid operation for ${repositoryDescription}.`);
      }
      await waitToPoll();
      operation = await tokens.requestJson<RepositoryOperation>(projectId, `${registryApi}/${path.join('/')}`, { redirect: 'error' });
    }
    if (operation?.error && operation.error.code !== 6) {
      const permission = operation.error.code === 7 ? ` Your Google account may not have artifactregistry.repositories.create in ${projectId}.` : '';
      throw new Error(`Artifact Registry could not create ${repositoryDescription} (status ${operation.error.code ?? 'unknown'}).${permission}`);
    }
    if (operation && !operation.done && !operation.error) {
      throw new Error(`Artifact Registry is still creating ${repositoryDescription}. Wait a moment and retry.`);
    }

    repository = await readRepository();
    for (let attempt = 0; !repository && attempt < maxPollAttempts; attempt++) {
      await waitToPoll();
      repository = await readRepository();
    }
    if (!repository) throw new Error(`${repositoryDescription} is still unavailable. Wait a moment and retry.`);
  }
  if (repository.format !== 'DOCKER' || (repository.mode && repository.mode !== 'STANDARD_REPOSITORY')) {
    throw new Error(`Deployments require ${repositoryDescription} to be a standard Docker repository.`);
  }

  const member = `serviceAccount:${email}`;
  const hasPushRole = (policy: IamPolicy, roles: ReadonlySet<string>) => policy.bindings?.some(binding =>
    roles.has(binding.role) && !binding.condition && binding.members.includes(member));
  try {
    for (let attempt = 1; ; attempt++) {
      const policy = await request<IamPolicy>(
        `${repositoryUrl}:getIamPolicy?options.requestedPolicyVersion=3`, 'artifactregistry.repositories.getIamPolicy',
      );
      if (hasPushRole(policy, registryPushRoles)) return notes;
      if (!policy.etag) {
        throw new Error(`Artifact Registry did not return an IAM policy etag for ${repositoryDescription}. Retry before granting ${writerRole} to ${email}.`);
      }
      const bindings = policy.bindings ?? [];
      const writer = bindings.find(binding => binding.role === writerRole && !binding.condition);
      if (writer) writer.members.push(member);
      else bindings.push({ role: writerRole, members: [member] });

      try {
        await request<IamPolicy>(`${repositoryUrl}:setIamPolicy`, 'artifactregistry.repositories.setIamPolicy', {
          method: 'POST',
          body: JSON.stringify({ policy: { ...policy, bindings } }),
        });
        return notes;
      } catch (error) {
        if (!(error instanceof GcpApiError) || ![409, 412].includes(error.status) || attempt === iamAttempts) throw error;
      }
    }
  } catch (error) {
    if (!(error instanceof GcpApiError) || error.status !== 403) throw error;
    const grantHint = `A project administrator can grant ${writerRole} to ${email} on ${repositoryDescription}.`;
    const projectPolicy = await request<IamPolicy>(
      `https://cloudresourcemanager.googleapis.com/v1/projects/${project}:getIamPolicy`,
      'resourcemanager.projects.getIamPolicy',
      { method: 'POST', body: JSON.stringify({ options: { requestedPolicyVersion: 3 } }) },
    ).catch((projectPolicyError: unknown) => {
      const detail = projectPolicyError instanceof Error ? projectPolicyError.message : 'Could not verify the project IAM policy.';
      throw new Error(`${error.message} ${detail} ${grantHint}`, { cause: projectPolicyError });
    });
    if (hasPushRole(projectPolicy, inheritedPushRoles)) return notes;
    throw new Error(`${error.message} ${grantHint}`, { cause: error });
  }
}
