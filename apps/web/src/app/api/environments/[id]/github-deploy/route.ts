import { apiRoute } from '../../../../../api-route';
import { postGitHubDeploy } from '../../../../../github-deploy-api';

type Context = { params: Promise<{ id: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return postGitHubDeploy((await params).id, request);
});
