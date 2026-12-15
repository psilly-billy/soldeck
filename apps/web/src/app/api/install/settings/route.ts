import { apiRoute } from '../../../../api-route';
import { installSettingsRoute } from '../../../../install-settings-api';

export const dynamic = 'force-dynamic';
/** Settings of this whole install: `{ costConfirmationUsd }`. */
export const GET = apiRoute(request => installSettingsRoute().detail(request));
/** `{ "costConfirmationUsd": 100 }`: the amount above which a change's cost is asked about. */
export const PATCH = apiRoute(request => installSettingsRoute().update(request));
