import { listCloudTargets, registerCloudTarget } from '../../../cloud-target-api';
import { getCloudTargets } from '../../../runtime';

export const dynamic = 'force-dynamic';

export function GET(request: Request) {
  return listCloudTargets(getCloudTargets, request);
}

export function POST(request: Request) {
  return registerCloudTarget(request, getCloudTargets);
}
