import { apiRoute } from '../../../../../api-route';
import { installRoute } from '../../../../../install-api';

export const dynamic = 'force-dynamic';
/** "The other copy is stopped for good": every other database running under this install id has stopped. */
export const POST = apiRoute(request => installRoute().otherCopyStopped(request));
