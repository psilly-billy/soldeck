import { postGitHubDeploy } from '../../../../../github-deploy-api';

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  return postGitHubDeploy((await params).id, request);
}
