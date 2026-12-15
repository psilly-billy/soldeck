import { apiRoute } from '../../../../../api-route';
import { WORKLOAD_BODY_LIMIT_BYTES, WORKLOAD_BODY_TOO_LARGE } from '../../../../../json-body';
import { getManagedResources, listServices, upsertService } from '../../../../../managed-resources-api';
import { deleteService } from '../../../../../managed-services-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => {
  return listServices((await params).id, getManagedResources, request);
});

export const POST = apiRoute(async (request: Request, { params }: Context) => {
  return upsertService((await params).id, request);
}, { maxBodyBytes: WORKLOAD_BODY_LIMIT_BYTES, tooLargeMessage: WORKLOAD_BODY_TOO_LARGE });

export const DELETE = apiRoute(async (request: Request, { params }: Context) => {
  return deleteService((await params).id, request);
});
