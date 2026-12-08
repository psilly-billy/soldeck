import { apiRoute } from '../../../api-route';
import { listApplications, createApplication, getApplications } from '../../../applications-api';

export const dynamic = 'force-dynamic';

export const GET = apiRoute((request: Request) => {
  return listApplications(getApplications, request);
});

export const POST = apiRoute((request: Request) => {
  return createApplication(request);
});
