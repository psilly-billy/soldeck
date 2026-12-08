import { apiRoute } from '../../../api-route';
import { getHealth } from '../../../health-api';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';
export const GET = apiRoute(() => getHealth());
