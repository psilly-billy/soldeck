import { apiRoute } from '../../../../../api-route';
import { applyImageCleanupRequest, getImageCleanup, saveImageCleanup } from '../../../../../image-cleanup-api';

export const dynamic = 'force-dynamic';

type Context = { params: Promise<{ id: string }> };

export const GET = apiRoute(async (request: Request, { params }: Context) => getImageCleanup((await params).id, request));
export const PATCH = apiRoute(async (request: Request, { params }: Context) => saveImageCleanup((await params).id, request));
export const POST = apiRoute(async (request: Request, { params }: Context) => applyImageCleanupRequest((await params).id, request));
