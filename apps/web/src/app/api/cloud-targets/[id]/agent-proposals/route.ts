import { apiRoute } from '../../../../../api-route';
import { listProjectProposals } from '../../../../../agent/browser-routes';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => listProjectProposals((await params).id, request));
