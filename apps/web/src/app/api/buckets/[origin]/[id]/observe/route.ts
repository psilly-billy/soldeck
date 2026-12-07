import { bucketsRoute } from '@/buckets-api';

export const runtime = 'nodejs';
export const GET = bucketsRoute().observe;

