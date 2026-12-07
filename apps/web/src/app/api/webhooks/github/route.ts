import { handleGitHubWebhook } from '../../../../deployments-api';

export async function POST(request: Request) {
  return handleGitHubWebhook(request);
}
