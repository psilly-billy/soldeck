import { apiRoute } from '../../../../../api-route';
import { listProposals } from '../../../../../agent/browser-routes';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => listProposals((await params).id, request));
