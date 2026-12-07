import { previewApplicationDeletion, requestApplicationDeletion, getApplicationDeletions } from '../../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return previewApplicationDeletion((await params).id, getApplicationDeletions, request);
}

export async function POST(request: Request, { params }: Context) {
  return requestApplicationDeletion((await params).id, request);
}
