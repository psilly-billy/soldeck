import { apiRoute } from '../../../../api-route';
import { installRoute } from '../../../../install-api';

export const dynamic = 'force-dynamic';
/** The signed-in account closes its take-over notice: `{ "event": "<from the notice>" }`. */
export const POST = apiRoute(request => installRoute().closeNotice(request));
