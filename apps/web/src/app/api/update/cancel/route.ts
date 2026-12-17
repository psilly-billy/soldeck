import { apiRoute } from '../../../../api-route';
import { cancelUpdateResponse } from '../../../../update-api';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Cancels the update while it is still being prepared (update-api.ts). Reads no body. */
export const POST = apiRoute(() => cancelUpdateResponse());
