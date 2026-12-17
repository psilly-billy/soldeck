'use client';

import { forgetAccountLocalState } from '@/lib/account-local-state';
import { useEffect, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { usePathname } from 'next/navigation';
import {
  Activity, Building2, ChevronDown, Cloud, Eye, EyeOff, History, Layers, LogOut, Moon, RefreshCw, Settings, ShieldCheck, ShieldOff, Sun, UserCheck,
} from 'lucide-react';
import { Badge } from '@/components/ui/badge';
import { Button } from '@/components/ui/button';
import { Separator } from '@/components/ui/separator';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { errorMessage, sendJson } from '@/lib/api';
import { fetchWhenFree } from '@/lib/change-queue';
import { isResourceDetailPath } from '@/lib/workspace-urls';
import { SignInFallback, SignInProgress, useGoogleSignInFlow } from './auth-gate';
import { ConfirmDialog } from './confirm-dialog';
import { InstallPrompt } from './install/install-prompt';
import { EnsureSensitiveProvider, Sensitive, useSensitivePreferences } from './sensitive';
import { ViewerContext } from './started-by';
import { UpdateNotice } from './update-notice';
import { HealthProvider, WorkerStoppedNotice } from './worker-status';

export const navigation = [
  { href: '/', label: 'Projects', icon: Cloud },
  { href: '/blueprints', label: 'Blueprints', icon: Layers },
  { href: '/activity', label: 'Activity', icon: History },
  { href: '/settings', label: 'Settings', icon: Settings },
];

/** Control-plane health lives in the sidebar footer, not in the primary navigation. */
const SYSTEM_HEALTH_HREF = '/status';

/** `GET /api/auth/session` while signed in. */
interface SessionSummary {
  /** The signed-in Google account. */
  actor: string;
  signedIn: boolean;
}

function reloadPage() {
  window.location.reload();
}

/**
 * The signed-in Google account, with Sign out, Switch account, and Sign out and revoke. Sign out
 * only makes Soldeck forget you (gcloud stays signed in); revoking also signs gcloud's application
 * login out on this computer, so it asks first.
 */
export function AccountMenu({ session, variant = 'menu' }: {
  session: Pick<SessionSummary, 'actor'>;
  /** `menu`: the top bar's dropdown. `buttons`: the same actions as buttons (Settings). */
  variant?: 'menu' | 'buttons';
}) {
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [switching, setSwitching] = useState(false);
  const [confirmRevoke, setConfirmRevoke] = useState(false);
  const { hideSensitive, setHideSensitive } = useSensitivePreferences();
  const signIn = useGoogleSignInFlow({ resume: false, onDone: () => { forgetAccountLocalState(); reloadPage(); } });

  async function signOut() {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      const res = await fetchWhenFree('/api/auth/session', { method: 'DELETE', cache: 'no-store' });
      if (!res.ok) {
        const body = (await res.json().catch(() => null)) as { error?: string } | null;
        setError(body?.error || 'Could not sign out. Try again.');
        return;
      }
      forgetAccountLocalState();
      reloadPage();
    } catch {
      setError('Could not sign out. Check your connection and try again.');
    } finally {
      setBusy(false);
    }
  }

  async function startSwitch() {
    setSwitching(true);
    await signIn.start();
  }

  const switchFailed = signIn.flow?.state === 'failed' || signIn.flow?.state === 'cancelled';
  return (
    <>
      {variant === 'buttons' ? (
        <div className="grid gap-3" data-testid="account-actions">
          <div className="grid gap-1">
            <div><Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void signOut()}>
              <LogOut size={13} aria-hidden="true" />Sign out
            </Button></div>
            <p className="text-xs text-muted-foreground">
              Soldeck forgets you. gcloud stays signed in on this computer. Background work pauses until you sign in
              again. Jobs that are already running finish.
            </p>
          </div>
          <div className="grid gap-1">
            <div><Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => void startSwitch()}>
              <RefreshCw size={13} aria-hidden="true" />Switch account
            </Button></div>
            <p className="text-xs text-muted-foreground">Sign in with another Google account in the browser.</p>
          </div>
          <div className="grid gap-1">
            <div><Button type="button" variant="outline" size="sm" disabled={busy} onClick={() => setConfirmRevoke(true)}
              className="h-auto min-h-7 max-w-full whitespace-normal py-1 text-left text-destructive">
              <ShieldOff size={13} className="shrink-0" aria-hidden="true" />Sign out and revoke Google access on this computer…
            </Button></div>
            <p className="text-xs text-muted-foreground">Also signs out other tools that use gcloud&apos;s application login.</p>
          </div>
        </div>
      ) : (
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={hideSensitive ? 'Account menu' : `Signed in as ${session.actor}. Account menu`}
          className="inline-flex h-8 min-w-0 max-w-[min(18rem,55vw)] items-center gap-1.5 rounded-full border border-border bg-card px-3 text-xs shadow-xs transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-popup-open:bg-muted/60"
        >
          <UserCheck size={13} className="shrink-0" aria-hidden="true" />
          <Sensitive value={session.actor} what="email address" interactive={false} className="min-w-0 truncate" />
          <ChevronDown size={12} className="shrink-0 text-muted-foreground" aria-hidden="true" />
        </DropdownMenuTrigger>
        <DropdownMenuContent className="w-72 max-w-[calc(100vw-2rem)]">
          <DropdownMenuLabel className="break-all">
            Signed in with Google as{' '}
            <Sensitive value={session.actor} what="email address" />
          </DropdownMenuLabel>
          <DropdownMenuSeparator />
          <DropdownMenuItem onClick={() => setHideSensitive(!hideSensitive)}>
            {hideSensitive ? <Eye aria-hidden="true" /> : <EyeOff aria-hidden="true" />}
            <span>{hideSensitive ? 'Show sensitive details' : 'Hide sensitive details'}</span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem disabled={busy} onClick={() => void signOut()}>
            <LogOut aria-hidden="true" />
            <span className="grid">
              <span>Sign out</span>
              <span className="text-[11px] text-muted-foreground">Soldeck forgets you and background work pauses. gcloud stays signed in.</span>
            </span>
          </DropdownMenuItem>
          <DropdownMenuItem disabled={busy} onClick={() => void startSwitch()}>
            <RefreshCw aria-hidden="true" />
            <span>Switch account</span>
          </DropdownMenuItem>
          <DropdownMenuSeparator />
          <DropdownMenuItem variant="destructive" disabled={busy} onClick={() => setConfirmRevoke(true)}>
            <ShieldOff aria-hidden="true" />
            <span>Sign out and revoke Google access on this computer…</span>
          </DropdownMenuItem>
        </DropdownMenuContent>
      </DropdownMenu>
      )}
      {error && (
        <p role="alert" className="max-w-[40vw] truncate text-xs text-destructive" title={error}>{error}</p>
      )}
      <ConfirmDialog
        open={confirmRevoke}
        onOpenChange={setConfirmRevoke}
        title="Sign out and revoke Google access?"
        description={(
          <>
            Soldeck runs <code className="font-mono">gcloud auth application-default revoke</code> and forgets you. Google then
            cancels the sign-in that tools on this computer share through gcloud&apos;s application login, so other tools and
            scripts that use it are signed out too. The gcloud command&apos;s own login is not changed. You can sign in again
            at any time.
          </>
        )}
        confirmLabel="Sign out and revoke"
        pendingLabel="Revoking…"
        destructive
        onConfirm={async () => {
          await sendJson('/api/auth/google/revoke', { confirm: true }).catch((failure: unknown) => {
            throw new Error(errorMessage(failure, 'Could not revoke Google access. Try again.'));
          });
          reloadPage();
        }}
      />
      <Dialog open={switching} onOpenChange={open => {
        if (open) return;
        if (signIn.running) void signIn.cancel();
        setSwitching(false);
      }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Switch Google account</DialogTitle>
            <DialogDescription>
              Sign in with the other account in the browser. Soldeck then works as that account.
            </DialogDescription>
          </DialogHeader>
          {signIn.flow && signIn.running && (
            <SignInProgress flow={signIn.flow} busy={signIn.busy} onCancel={() => void signIn.cancel()} />
          )}
          {!signIn.running && (signIn.error || switchFailed) && (
            <p role="alert" className="break-words text-xs text-destructive">{signIn.error || signIn.flow?.message}</p>
          )}
          {!signIn.running && signIn.busy && <p className="text-xs text-muted-foreground" role="status">Starting Google sign-in…</p>}
          {!signIn.running && !signIn.busy && <SignInFallback open={switchFailed || Boolean(signIn.error)} />}
          {!signIn.running && !signIn.busy && (
            <DialogFooter>
              <Button type="button" variant="outline" size="sm" onClick={() => setSwitching(false)}>Close</Button>
              <Button type="button" size="sm" disabled={signIn.busy} onClick={() => void signIn.start()}>Try again</Button>
            </DialogFooter>
          )}
        </DialogContent>
      </Dialog>
    </>
  );
}

export function activeNavHref(pathname: string | null | undefined): string {
  const current = pathname ?? '/';
  if (
    current.startsWith('/projects/') ||
    isResourceDetailPath(current)
  ) {
    return '/';
  }
  if (current === '/activity' || current.startsWith('/activity/')) {
    return '/activity';
  }
  if (current === '/settings' || current.startsWith('/settings/')) {
    return '/settings';
  }
  return current;
}

export function AppShell({ children }: { children: ReactNode }) {
  const pathname = usePathname() ?? '/';
  const active = activeNavHref(pathname);
  const [dark, setDark] = useState(false);
  const [session, setSession] = useState<SessionSummary | null>(null);

  useEffect(() => {
    setDark(document.documentElement.classList.contains('dark'));
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void fetchWhenFree('/api/auth/session', { cache: 'no-store', signal: controller.signal })
      .then(async res => {
        if (!res.ok) return;
        const data = (await res.json()) as SessionSummary;
        if (!controller.signal.aborted && data && data.signedIn !== false && typeof data.actor === 'string') {
          setSession(data);
        }
      })
      .catch(() => {});
    return () => controller.abort();
  }, [pathname]);

  function toggleTheme() {
    const next = !dark;
    setDark(next);
    document.documentElement.classList.toggle('dark', next);
    try {
      localStorage.setItem('soldeck-theme', next ? 'dark' : 'light');
    } catch {
      // Storage can be off (private window); the theme still changes for this visit.
    }
  }

  return <EnsureSensitiveProvider><HealthProvider><div className="app-frame">
    <a href="#main-content" className="skip-link">Skip to content</a>
    <aside className="sidebar" aria-label="Main navigation">
      <Link href="/" className="brand" aria-label="Soldeck home">
        <span className="brand-mark"><Sun size={22} strokeWidth={1.8} aria-hidden="true" /></span>
        {/* On small screens only the mark shows, so the navigation fits in one row. */}
        <span className="brand-text">Soldeck</span><span className="brand-alpha ml-auto rounded border px-1.5 py-0.5 text-[9px] font-medium tracking-wide text-muted-foreground">ALPHA</span>
      </Link>
      <nav aria-label="Primary">
        {navigation.map(({ href, label, icon: Icon }) => <Link key={href} href={href} className="nav-link" aria-current={active === href ? 'page' : undefined}>
          <Icon size={17} strokeWidth={1.7} aria-hidden="true" />{label}
        </Link>)}
      </nav>
      <div className="sidebar-footer mt-auto px-3 pt-12">
        <div className="sidebar-footer-actions mb-4 flex flex-col items-start gap-2.5">
          <UpdateNotice />
          <Link
            href={SYSTEM_HEALTH_HREF}
            aria-current={active === SYSTEM_HEALTH_HREF ? 'page' : undefined}
            className="system-health-link inline-flex items-center gap-1.5 rounded text-xs text-muted-foreground transition-colors hover:text-foreground aria-[current=page]:font-medium aria-[current=page]:text-foreground"
          >
            <Activity size={13} strokeWidth={1.7} aria-hidden="true" /><span className="collapsible-label">System health</span>
          </Link>
        </div>
        <div className="sidebar-footer-note">
          <div className="mb-5 flex items-start gap-2 text-xs leading-relaxed text-muted-foreground"><ShieldCheck size={16} className="mt-0.5 shrink-0" aria-hidden="true" /><p>Your cloud. Your control.<br /><span className="text-[11px]">Resources stay in your GCP project.</span></p></div>
          <Separator />
          <p className="mt-4 text-[10px] font-medium tracking-wide text-muted-foreground">SOLDECK / GOOGLE CLOUD</p>
        </div>
      </div>
    </aside>
    <div className="app-body">
      <header className="topbar">
        <div className="flex items-center gap-2">
          <Button
            type="button"
            variant="outline"
            size="sm"
            onClick={toggleTheme}
            aria-label={dark ? 'Switch to light mode' : 'Switch to night mode'}
            className="h-8 gap-1.5 rounded-full px-3 text-xs font-normal"
          >
            {dark ? <Sun size={13} aria-hidden="true" /> : <Moon size={13} aria-hidden="true" />}
            <span className="collapsible-label">{dark ? 'Light' : 'Night'}</span>
          </Button>
          {session ? (
            <AccountMenu session={session} />
          ) : (
            <Badge variant="outline" className="gap-2 px-3 py-1.5 font-normal"><Building2 size={13} aria-hidden="true" /><span className="sr-only">Organization: </span>Soldeck</Badge>
          )}
        </div>
      </header>
      <WorkerStoppedNotice />
      <InstallPrompt pathname={pathname} account={session?.actor ?? null} />
      <ViewerContext.Provider value={session?.actor ?? null}>{children}</ViewerContext.Provider>
    </div>
  </div></HealthProvider></EnsureSensitiveProvider>;
}
