import { apiRoute } from '../../../../api-route';
import { getUpdateStatusResponse } from '../../../../update-api';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** Whether a newer release of Soldeck is out (update-api.ts). Starts a look at GitHub when one is due. */
export const GET = apiRoute(() => getUpdateStatusResponse());
