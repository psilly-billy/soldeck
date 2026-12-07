import { retryApplicationDeletion } from '../../../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  return retryApplicationDeletion((await params).id, request);
}
