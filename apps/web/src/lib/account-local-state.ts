/**
 * What the browser remembers about one Google account's projects (round 21).
 *
 * When the signed-in account changes, nothing of the previous account's projects may stay behind.
 * Pages reload on sign-in and sign-out, which drops everything held in memory. localStorage
 * survives a reload, so the keys that carry a project id or a project creation are removed here.
 * Preferences that say nothing about a project stay: the theme, the default region and
 * "Hide sensitive details".
 */
const ACCOUNT_KEY_PREFIXES = ['soldeck-legacy-operator-dismissed:', 'soldeck-project-creation-dismissed'];

/** Call when signing out and when signing in. Never throws (private mode, blocked storage). */
export function forgetAccountLocalState(storage: Pick<Storage, 'length' | 'key' | 'removeItem'> | undefined =
  typeof window === 'undefined' ? undefined : window.localStorage): void {
  if (!storage) return;
  try {
    const keys: string[] = [];
    for (let index = 0; index < storage.length; index++) {
      const key = storage.key(index);
      if (key && ACCOUNT_KEY_PREFIXES.some(prefix => key.startsWith(prefix))) keys.push(key);
    }
    for (const key of keys) storage.removeItem(key);
  } catch {
    // Nothing to forget where storage cannot be read.
  }
}
