import { cookies } from 'next/headers';
import {
  DEFAULT_SENSITIVE_PREFERENCES,
  parseSensitiveCookie,
  SENSITIVE_COOKIE_NAME,
  type SensitivePreferences,
} from './sensitive-preferences';

/**
 * Reads the browser's mirrored display-privacy cookie on the server so first paint and dynamic
 * page titles match the user's setting without flashing revealed values.
 * Defaults to hiding sensitive details ON and project IDs OFF when absent or outside a request.
 */
export async function readServerSensitivePreferences(): Promise<SensitivePreferences> {
  try {
    const cookieStore = await cookies();
    const parsed = parseSensitiveCookie(cookieStore.get(SENSITIVE_COOKIE_NAME)?.value);
    return parsed ?? DEFAULT_SENSITIVE_PREFERENCES;
  } catch {
    return DEFAULT_SENSITIVE_PREFERENCES;
  }
}
