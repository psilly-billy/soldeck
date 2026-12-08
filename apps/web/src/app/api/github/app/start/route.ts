import { apiRoute } from '../../../../../api-route';
import { githubAppSetupPage, startGitHubAppSetup } from '../../../../../github-app-api';

export const dynamic = 'force-dynamic';
export const POST = apiRoute(startGitHubAppSetup);
export const GET = apiRoute(githubAppSetupPage);
