import { jobObserveHandler } from '../../../../../../jobs-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ origin: string; id: string }> };

export async function GET(request: Request, { params }: Context) {
  return jobObserveHandler(request, await params);
}

