import { getOperationHandler, getOperationsService } from '../../../../operations-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function GET(request: Request, { params }: Context) {
  return getOperationHandler((await params).id, getOperationsService, request);
}
