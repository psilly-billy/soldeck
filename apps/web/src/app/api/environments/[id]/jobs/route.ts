import { apiRoute } from '../../../../../api-route';
import { WORKLOAD_BODY_LIMIT_BYTES, WORKLOAD_BODY_TOO_LARGE } from '../../../../../json-body';
import { managedExtrasRoute } from '../../../../../managed-extras-api';

export const dynamic = 'force-dynamic';

const handlers = managedExtrasRoute('job');
export const GET = apiRoute(handlers.GET);
export const POST = apiRoute(handlers.POST, { maxBodyBytes: WORKLOAD_BODY_LIMIT_BYTES, tooLargeMessage: WORKLOAD_BODY_TOO_LARGE });
export const DELETE = apiRoute(handlers.DELETE);
