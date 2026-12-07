import { queryActivity } from '../../../activity-api';

export const dynamic = 'force-dynamic';

/** Read-only. Activity is built from the append-only audit record and has no write methods. */
export function GET(request: Request) {
  return queryActivity(request);
}
