import { apiRoute } from '../../../../../api-route';
import { getManagedResources, listStructuralChanges, viewStructuralChange } from '../../../../../managed-resources-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  const { id } = await params;
  const changeId = new URL(request.url).searchParams.get('changeId');
  return changeId === null
    ? listStructuralChanges(id, getManagedResources, request)
    : viewStructuralChange(id, changeId, getManagedResources, request);
});
