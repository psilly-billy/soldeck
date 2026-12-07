import { viewApplicationDeletion, getApplicationDeletions } from '../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return viewApplicationDeletion((await params).id, getApplicationDeletions, request);
}
