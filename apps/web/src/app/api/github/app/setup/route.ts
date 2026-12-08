import { apiRoute } from '../../../../../api-route';
import { continueGitHubAppSetup } from '../../../../../github-app-api';

export const dynamic = 'force-dynamic';
export const GET = apiRoute(continueGitHubAppSetup);
