import { apiRoute } from '../../../../../api-route';
import { setProtectionTier } from '../../../../../applications-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const PATCH = apiRoute(async (request: Request, { params }: Context) => {
  return setProtectionTier((await params).id, request);
});
