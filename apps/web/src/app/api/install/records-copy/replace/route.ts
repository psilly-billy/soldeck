import { apiRoute } from '../../../../../api-route';
import { installRoute } from '../../../../../install-api';

export const dynamic = 'force-dynamic';
/** "Replace the copy in the bucket with this database": `{ environmentId, bucketGeneration, confirmation }`. */
export const POST = apiRoute(request => installRoute().replaceRecordsCopy(request));
