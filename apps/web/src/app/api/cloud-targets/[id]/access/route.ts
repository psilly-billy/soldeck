import { apiRoute } from '../../../../../api-route';
import { projectAccessRoute } from '../../../../../project-access-api';

export const dynamic = 'force-dynamic';

/** What the signed-in Google account can do in this project. `?refresh=1` asks Google again. */
export const GET = apiRoute(projectAccessRoute().GET);
