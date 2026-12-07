import { jobRunHandler } from '../../../../../../jobs-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ origin: string; id: string }> };

export async function POST(request: Request, { params }: Context) {
  return jobRunHandler(request, await params);
}

