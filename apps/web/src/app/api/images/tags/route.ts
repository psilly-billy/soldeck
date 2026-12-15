import { apiRoute } from '../../../../api-route';
import { imagesApi } from '../../../../images-api';

export const dynamic = 'force-dynamic';
/** `?ref=<repository without tag>&projectId=<id>`: the tags of an image, newest first. Only reads. */
export const GET = apiRoute(request => imagesApi().tags(request));
