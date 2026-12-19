import { apiRoute } from '../../../../api-route';
import { revokeKey } from '../../../../agent/browser-routes';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const DELETE = apiRoute(async (request: Request, { params }: Context) => revokeKey((await params).id, request));
