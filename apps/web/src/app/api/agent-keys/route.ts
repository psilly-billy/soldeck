import { apiRoute } from '../../../api-route';
import { createKey, listKeys } from '../../../agent/browser-routes';

export const dynamic = 'force-dynamic';

export const GET = apiRoute((request: Request) => listKeys(request));

export const POST = apiRoute((request: Request) => createKey(request));
