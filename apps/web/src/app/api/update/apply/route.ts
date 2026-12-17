import { apiRoute } from '../../../../api-route';
import { applyUpdateResponse } from '../../../../update-api';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Starts an update to the newest release: `{ version }` must be that release (update-api.ts). Never a ref or URL. */
export const POST = apiRoute(request => applyUpdateResponse(request));
