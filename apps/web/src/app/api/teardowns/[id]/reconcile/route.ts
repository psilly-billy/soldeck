import { reconcileEnvironmentTeardown } from '../../../../../audit-teardown-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function POST(request: Request, { params }: Context) {
  return reconcileEnvironmentTeardown((await params).id, request);
}
