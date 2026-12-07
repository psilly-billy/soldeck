import { setProtectionTier } from '../../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export async function PATCH(request: Request, { params }: Context) {
  return setProtectionTier((await params).id, request);
}
