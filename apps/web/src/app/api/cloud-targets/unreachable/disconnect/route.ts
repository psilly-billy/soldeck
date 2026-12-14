import { apiRoute } from '../../../../../api-route';
import { disconnectUnreachableCloudTarget } from '../../../../../cloud-target-api';
import { getCloudTargets, getProjectLifecyclePort } from '../../../../../runtime';

export const dynamic = 'force-dynamic';

export const POST = apiRoute((request: Request) => {
  return disconnectUnreachableCloudTarget(request, getCloudTargets, getProjectLifecyclePort());
});
