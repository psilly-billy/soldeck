import { listApplications, createApplication, getApplications } from '../../../applications-api';

export const dynamic = 'force-dynamic';

export function GET(request: Request) {
  return listApplications(getApplications, request);
}

export function POST(request: Request) {
  return createApplication(request);
}
