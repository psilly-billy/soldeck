import { GitHubAppError, githubAppClientFromEnv } from '@soldeck/core/github-app';
import { GITHUB_APP_NOT_SET_UP } from './components/services/github-app-setup';
import { DeploymentConflict, DeploymentNotFound, InvalidDeploymentConfig, type DeploymentSourceConfig } from '../../../packages/core/src/deployments';
import { EnvironmentLockedError, InvalidConfirmationError, InvalidManagedResource, ManagedResourceNotFound } from '../../../packages/core/src/managed-resources';
import { respond } from './api-route';
import { authorizeRequest, jsonNoStore } from './auth';
import { requestJson } from './json-body';
import { getManagedResources } from './managed-resources-api';

async function resolveBranch(installationId: string, repositoryId: string, repository: string, branch: string,
  buildStrategy: DeploymentSourceConfig['buildStrategy'] | 'auto') {
  const app = githubAppClientFromEnv();
  if (!app) throw new GitHubAppError(GITHUB_APP_NOT_SET_UP, 503);
  return app.deploymentBranch(installationId, repositoryId, repository, branch, buildStrategy);
}

export function postGitHubDeploy(environmentId: string, request: Request, get = getManagedResources, resolve = resolveBranch) {
  return respond(async () => {
    const actor = await authorizeRequest(request);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 });
    }
    const input: unknown = await requestJson(request);
    return jsonNoStore(await (await get(actor)).createServiceFromGitHub(environmentId, input, resolve), { status: 202 });
  }, {
    failure: 'GitHub deployment request failed. Try again.',
    errors: error => {
      if (error instanceof GitHubAppError && error.status !== 500) {
        return jsonNoStore({ error: error.message }, { status: error.status });
      }
      if (error instanceof InvalidDeploymentConfig || error instanceof InvalidConfirmationError || error instanceof InvalidManagedResource) {
        return jsonNoStore({ error: error.message }, { status: 400 });
      }
      if (error instanceof DeploymentNotFound || error instanceof ManagedResourceNotFound) {
        return jsonNoStore({ error: error.message }, { status: 404 });
      }
      if (error instanceof DeploymentConflict || error instanceof EnvironmentLockedError) {
        return jsonNoStore({ error: error.message }, { status: 409 });
      }
      return null;
    },
  });
}
