import { apiRoute } from '../../../../../api-route';
import { SECRET_BODY_LIMIT_BYTES, SECRET_BODY_TOO_LARGE } from '../../../../../json-body';
import { managedExtrasRoute } from '../../../../../managed-extras-api';

export const dynamic = 'force-dynamic';

const handlers = managedExtrasRoute('secret');
export const GET = apiRoute(handlers.GET);
export const POST = apiRoute(handlers.POST, { maxBodyBytes: SECRET_BODY_LIMIT_BYTES, tooLargeMessage: SECRET_BODY_TOO_LARGE });
export const DELETE = apiRoute(handlers.DELETE);
