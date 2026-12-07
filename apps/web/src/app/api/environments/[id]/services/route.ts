import { getManagedResources, listServices, upsertService } from '../../../../../managed-resources-api';
import { deleteService } from '../../../../../managed-services-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return listServices((await params).id, getManagedResources, request);
}

export async function POST(request: Request, { params }: Context) {
  return upsertService((await params).id, request);
}

export async function DELETE(request: Request, { params }: Context) {
  return deleteService((await params).id, request);
}
