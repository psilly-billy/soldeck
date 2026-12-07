import { GitHubAppError, githubAppClientFromEnv } from '@soldeck/core/github-app';
import { DeploymentConflict, DeploymentNotFound, InvalidDeploymentConfig, type DeploymentSourceConfig } from '../../../packages/core/src/deployments';
import { EnvironmentLockedError, InvalidConfirmationError, InvalidManagedResource, ManagedResourceNotFound } from '../../../packages/core/src/managed-resources';
import { authErrorResponse, authorizeRequest, jsonNoStore } from './auth';
import { getManagedResources } from './managed-resources-api';

async function resolveBranch(installationId: string, repositoryId: string, repository: string, branch: string,
  buildStrategy: DeploymentSourceConfig['buildStrategy'] | 'auto') {
  const app = githubAppClientFromEnv();
  if (!app) throw new GitHubAppError('GitHub App is unavailable. Check the GitHub App settings in the Soldeck configuration.', 503);
  return app.deploymentBranch(installationId, repositoryId, repository, branch, buildStrategy);
}

export async function postGitHubDeploy(environmentId: string, request: Request, get = getManagedResources, resolve = resolveBranch) {
  try {
    const actor = await authorizeRequest(request);
    if (request.headers.get('content-type')?.split(';')[0].trim().toLowerCase() !== 'application/json') {
      return jsonNoStore({ error: 'Send an application/json request body.' }, { status: 415 });
    }
    const input: unknown = await request.json();
    return jsonNoStore(await (await get(actor)).createServiceFromGitHub(environmentId, input, resolve), { status: 202 });
  } catch (error) {
    const authResponse = authErrorResponse(error);
    if (authResponse) return authResponse;
    if (error instanceof SyntaxError) return jsonNoStore({ error: 'Invalid JSON body.' }, { status: 400 });
    const status = error instanceof GitHubAppError ? error.status
      : error instanceof InvalidDeploymentConfig || error instanceof InvalidConfirmationError || error instanceof InvalidManagedResource ? 400
      : error instanceof DeploymentNotFound || error instanceof ManagedResourceNotFound ? 404
      : error instanceof DeploymentConflict || error instanceof EnvironmentLockedError ? 409 : 500;
    return jsonNoStore({ error: status === 500 ? 'GitHub deployment request failed. Try again.' : (error as Error).message }, { status });
  }
}
