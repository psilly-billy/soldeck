import { reconnectCloudTarget } from '../../../../../cloud-target-api';
import { getCloudTargets } from '../../../../../runtime';

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  return reconnectCloudTarget((await params).id, request, getCloudTargets);
}
