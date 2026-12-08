import { apiRoute } from '../../../api-route';
import { listBlueprints } from '../../../blueprints-api';

export const dynamic = 'force-dynamic';

export const GET = apiRoute((request: Request) => {
  return listBlueprints(request);
});

