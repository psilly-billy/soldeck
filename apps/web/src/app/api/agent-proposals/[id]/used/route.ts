import { apiRoute } from '../../../../../api-route';
import { markUsed } from '../../../../../agent/browser-routes';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const POST = apiRoute(async (request: Request, { params }: Context) => markUsed((await params).id, request));
