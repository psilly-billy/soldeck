'use client';

/**
 * Links to Google's console for the Google account Soldeck acts as (the signed-in account the app
 * shell provides through ViewerContext). The browser may be signed in to other Google accounts
 * too, and Google opens its pages as the browser's default one: each console link gets
 * `authuser=<email>` (withGoogleAccount in packages/core), and the links where the account
 * matters most (terms, billing) say which account Google should show.
 */
import { useCallback, useContext, type ReactNode } from 'react';
import { ExternalLink } from 'lucide-react';
import { withGoogleAccount } from '../../../../packages/core/src/google-console-links';
import { buttonVariants } from '@/components/ui/button';
import { Sensitive } from './sensitive';
import { ViewerContext } from './started-by';

/** The signed-in Google account's email, or null when it is not known (or not an email). */
export function useGoogleAccount(fallback?: string | null): string | null {
  const viewer = useContext(ViewerContext);
  for (const candidate of [viewer, fallback]) {
    if (typeof candidate === 'string' && candidate.includes('@')) return candidate.trim();
  }
  return null;
}

/**
 * `consoleHref(href)`: a Google console link for the signed-in account. Any other link comes back
 * unchanged, so it is safe on every external link.
 */
export function useConsoleHref(fallback?: string | null): (href: string) => string {
  const account = useGoogleAccount(fallback);
  return useCallback((href: string) => withGoogleAccount(href, account), [account]);
}

/** The sentence (a block `span`, so it fits in a paragraph too) next to a terms or billing link: "Make sure Google shows you signed in as <email> on that page." */
export function GoogleAccountNote({ account: fallback, className }: { account?: string | null; className?: string }) {
  const account = useGoogleAccount(fallback);
  if (!account) return null;
  return (
    <span className={`block ${className ?? 'text-xs text-muted-foreground'}`} data-testid="google-account-note">
      Make sure Google shows you signed in as <Sensitive value={account} what="email address" className="break-all" /> on that page.
    </span>
  );
}

/** A link styled as a button, opening one of Google's pages in a new tab as the signed-in account. */
export function GoogleLink({ href, onOpen, primary = false, children }: { href: string; onOpen?: () => void; primary?: boolean; children: ReactNode }) {
  const consoleHref = useConsoleHref();
  return (
    <a href={consoleHref(href)} target="_blank" rel="noopener noreferrer" onClick={onOpen}
      className={buttonVariants({ variant: primary ? 'default' : 'outline', size: 'sm', className: primary ? 'primary' : 'border! border-border!' })}>
      {children}<ExternalLink size={13} aria-hidden="true" />
    </a>
  );
}
