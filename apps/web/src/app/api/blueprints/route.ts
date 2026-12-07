import { listBlueprints } from '../../../blueprints-api';

export const dynamic = 'force-dynamic';

export function GET(request: Request) {
  return listBlueprints(request);
}

