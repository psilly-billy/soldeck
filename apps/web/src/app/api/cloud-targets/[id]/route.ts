import { changeCloudTarget, renameCloudTarget } from '../../../../cloud-target-api';
import { getCloudTargets } from '../../../../runtime';

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  return changeCloudTarget((await params).id, 'verify', request, getCloudTargets);
}

export async function PATCH(request: Request, { params }: Context) {
  return renameCloudTarget((await params).id, request, getCloudTargets);
}

export async function DELETE(request: Request, { params }: Context) {
  return changeCloudTarget((await params).id, 'disconnect', request, getCloudTargets);
}
