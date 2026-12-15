import { apiRoute } from '../../../../api-route';
import { imagesApi } from '../../../../images-api';

export const dynamic = 'force-dynamic';
/** `?ref=<full reference>&projectId=<id>`: the digest a reference names now and its platforms. Only reads. */
export const GET = apiRoute(request => imagesApi().resolve(request));
