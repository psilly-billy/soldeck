import { apiRoute } from '../../../../../api-route';
import { managedExtrasRoute } from '../../../../../managed-extras-api';

export const dynamic = 'force-dynamic';

const handlers = managedExtrasRoute('database');
export const GET = apiRoute(handlers.GET);
export const POST = apiRoute(handlers.POST);
export const DELETE = apiRoute(handlers.DELETE);
