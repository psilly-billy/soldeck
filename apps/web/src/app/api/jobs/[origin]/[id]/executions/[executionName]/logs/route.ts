import { jobLogsHandler } from '../../../../../../../../jobs-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ origin: string; id: string; executionName: string }> };

export async function GET(request: Request, { params }: Context) {
  return jobLogsHandler(request, await params);
}

