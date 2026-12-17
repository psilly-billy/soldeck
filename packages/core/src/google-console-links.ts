/**
 * Links to Google's own console pages, for the Google account Soldeck acts as.
 *
 * A browser is often signed in to several Google accounts. Google's console opens a page as the
 * browser's first (default) account, which may not be the account Soldeck acts as: the terms page
 * then says "already accepted" for the wrong account, and billing or a resource opens in the wrong
 * place. Google's `authuser=<email>` query parameter picks the account, so every console link
 * Soldeck shows carries it once the signed-in email is known. Only Google's console hosts get it;
 * any other link is left exactly as it is. Pure: the email is added where the link is shown, never
 * stored.
 */
export const GOOGLE_CONSOLE_HOSTS: readonly string[] = ['console.cloud.google.com', 'console.developers.google.com'];

/** An `https://` link to one of Google's console hosts. */
export function isGoogleConsoleUrl(href: unknown): href is string {
  if (typeof href !== 'string') return false;
  try {
    const url = new URL(href);
    return url.protocol === 'https:' && !url.username && !url.password && !url.port && GOOGLE_CONSOLE_HOSTS.includes(url.hostname);
  } catch {
    return false;
  }
}

/** A plausible Google account email (the signed-in account), else null. */
function accountEmail(email: string | null | undefined): string | null {
  const trimmed = email?.trim() ?? '';
  return /^[^\s@/?#&]+@[^\s@/?#&]+$/.test(trimmed) ? trimmed : null;
}

/**
 * `href` with `authuser=<email>` (URL-encoded) for a Google console link, keeping its other query
 * parameters and its `#fragment` as they are; a link that already names an `authuser` gets this
 * one instead. Any other link, or no known email, gives `href` back unchanged.
 */
export function withGoogleAccount(href: string, email: string | null | undefined): string {
  const account = accountEmail(email);
  if (!account || !isGoogleConsoleUrl(href)) return href;
  const hashAt = href.indexOf('#');
  const fragment = hashAt >= 0 ? href.slice(hashAt) : '';
  const beforeHash = hashAt >= 0 ? href.slice(0, hashAt) : href;
  const queryAt = beforeHash.indexOf('?');
  const base = queryAt >= 0 ? beforeHash.slice(0, queryAt) : beforeHash;
  const query = queryAt >= 0 ? beforeHash.slice(queryAt + 1) : '';
  const kept = query.split('&').filter(part => part !== '' && !/^authuser(?:=|$)/i.test(part));
  kept.push(`authuser=${encodeURIComponent(account)}`);
  return `${base}?${kept.join('&')}${fragment}`;
}

/**
 * A console page where the account matters most to the user (Google's terms, billing, free trial):
 * shown with a sentence naming the account Google should show.
 */
export function isAccountPage(href: unknown): boolean {
  if (!isGoogleConsoleUrl(href)) return false;
  return /^\/(?:terms|billing|freetrial)(?:[/?#]|$)/.test(new URL(href).pathname);
}
