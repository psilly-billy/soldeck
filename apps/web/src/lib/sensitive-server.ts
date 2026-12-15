import { cookies, headers } from 'next/headers';
import {
  DEFAULT_SENSITIVE_PREFERENCES,
  parseSensitiveCookie,
  portOfHost,
  SENSITIVE_COOKIE_NAME,
  sensitiveCookieName,
  type SensitivePreferences,
} from './sensitive-preferences';

/**
 * Reads the browser's mirrored display-privacy cookie on the server so first paint and dynamic
 * page titles match the user's setting without flashing revealed values.
 * Defaults to hiding sensitive details ON and project IDs OFF when absent or outside a request. The
 * cookie of this port is read (another Soldeck on this computer has its own). A browser that has
 * only the cookie without a port in its name, which older versions wrote, gets what hides the most of
 * that one and the defaults for one first paint; the page then writes this port's cookie from what it
 * keeps in localStorage.
 */
export async function readServerSensitivePreferences(): Promise<SensitivePreferences> {
  try {
    const cookieStore = await cookies();
    // The cookie of the port this page was opened on: another Soldeck on this computer has its own.
    // An address without a port means the default port of its protocol, which the page names from
    // `location.protocol` (443 for https). The server does not always know the protocol (a local
    // https proxy may not say), so it tries the protocol it is told first, then the other default.
    const requestHeaders = await headers();
    const host = requestHeaders.get('host');
    const https = requestHeaders.get('x-forwarded-proto')?.split(',')[0]?.trim().toLowerCase() === 'https';
    const ports = new Set([portOfHost(host, https ? 'https:' : 'http:'), portOfHost(host, https ? 'http:' : 'https:')]);
    for (const port of ports) {
      const parsed = parseSensitiveCookie(cookieStore.get(sensitiveCookieName(port))?.value);
      if (parsed) return parsed;
    }
    // Only the cookie an older version wrote, for every port alike: it may be another Soldeck's
    // choice, so it may only hide more than the defaults, never show more.
    const shared = parseSensitiveCookie(cookieStore.get(SENSITIVE_COOKIE_NAME)?.value);
    return shared ? {
      hideSensitive: shared.hideSensitive || DEFAULT_SENSITIVE_PREFERENCES.hideSensitive,
      hideProjectIds: shared.hideProjectIds || DEFAULT_SENSITIVE_PREFERENCES.hideProjectIds,
    } : DEFAULT_SENSITIVE_PREFERENCES;
  } catch {
    return DEFAULT_SENSITIVE_PREFERENCES;
  }
}
