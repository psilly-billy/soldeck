import { apiRoute } from '../../../api-route';
import {
  createOperationHandler,
  getOperationsPort,
  getOperationsService,
  listOperationsHandler,
  OPERATION_BODY_LIMIT_BYTES,
} from '../../../operations-api';

export const dynamic = 'force-dynamic';

export const GET = apiRoute(async (request: Request) => {
  return listOperationsHandler(request, getOperationsService);
});

export const POST = apiRoute(async (request: Request) => {
  return createOperationHandler(request, getOperationsService, getOperationsPort);
}, { maxBodyBytes: OPERATION_BODY_LIMIT_BYTES });
