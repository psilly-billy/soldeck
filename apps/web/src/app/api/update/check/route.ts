import { apiRoute } from '../../../../api-route';
import { checkForUpdateResponse } from '../../../../update-api';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

/** "Check now": looks at GitHub's release list now, at most once a minute (update-api.ts). Reads no body. */
export const POST = apiRoute(() => checkForUpdateResponse());
