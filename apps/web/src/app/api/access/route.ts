/**
 * `GET /api/access?link=<ticket>`: links this browser to Soldeck.
 *
 * Soldeck prints a one-time link in the terminal where it runs (`pnpm start`, `pnpm access-link`).
 * Opening it gives the browser the access key as a cookie that page scripts cannot read and that
 * the browser sends only with requests Soldeck's own pages make. A ticket works once and for ten
 * minutes. This is the one address that needs no cookie; it still answers this computer only.
 * See local-access.ts and docs/adr/0008-access-key-for-the-local-port.md.
 */
import { apiRoute } from '../../../api-route';
import { linkBrowser } from '../../../local-access';

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export const GET = apiRoute(request => linkBrowser(request));
