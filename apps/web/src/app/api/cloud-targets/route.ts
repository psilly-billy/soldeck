import { apiRoute } from '../../../api-route';
import { listCloudTargets, registerCloudTarget } from '../../../cloud-target-api';
import { getCloudTargets } from '../../../runtime';

export const dynamic = 'force-dynamic';

export const GET = apiRoute((request: Request) => {
  return listCloudTargets(getCloudTargets, request);
});

export const POST = apiRoute((request: Request) => {
  return registerCloudTarget(request, getCloudTargets);
});
