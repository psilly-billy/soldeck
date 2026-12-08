import { apiRoute } from '../../../../../../api-route';
import { bucketsRoute } from '@/buckets-api';

export const runtime = 'nodejs';
export const GET = apiRoute(bucketsRoute().observe);

