import { apiRoute } from '../../../../api-route';
import { countUnreachableCloudTargets } from '../../../../cloud-target-api';
import { getCloudTargets } from '../../../../runtime';

export const dynamic = 'force-dynamic';

export const GET = apiRoute((request: Request) => {
  return countUnreachableCloudTargets(request, getCloudTargets);
});
