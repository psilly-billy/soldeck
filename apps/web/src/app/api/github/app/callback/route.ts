import { apiRoute } from '../../../../../api-route';
import { finishGitHubAppSetup } from '../../../../../github-app-api';

export const dynamic = 'force-dynamic';
export const GET = apiRoute(finishGitHubAppSetup);
