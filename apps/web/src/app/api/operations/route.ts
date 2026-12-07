import {
  createOperationHandler,
  getOperationsPort,
  getOperationsService,
  listOperationsHandler,
} from '../../../operations-api';

export const dynamic = 'force-dynamic';

export async function GET(request: Request) {
  return listOperationsHandler(request, getOperationsService);
}

export async function POST(request: Request) {
  return createOperationHandler(request, getOperationsService, getOperationsPort);
}
