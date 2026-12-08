import { apiRoute } from '../../../api-route';
import { installRoute } from '../../../install-api';

export const dynamic = 'force-dynamic';
export const GET = apiRoute(request => installRoute().detail(request));
