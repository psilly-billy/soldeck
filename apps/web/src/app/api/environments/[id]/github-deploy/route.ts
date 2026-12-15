import { apiRoute } from '../../../../../api-route';
import { postGitHubDeploy } from '../../../../../github-deploy-api';
import { WORKLOAD_BODY_LIMIT_BYTES, WORKLOAD_BODY_TOO_LARGE } from '../../../../../json-body';

type Context = { params: Promise<{ id: string }> };

// A new Service's environment variables travel with this request, so it takes what the Services route takes.
export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return postGitHubDeploy((await params).id, request);
}, { maxBodyBytes: WORKLOAD_BODY_LIMIT_BYTES, tooLargeMessage: WORKLOAD_BODY_TOO_LARGE });
