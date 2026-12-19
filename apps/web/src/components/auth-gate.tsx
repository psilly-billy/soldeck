'use client';

/**
 * What a page shows instead of its content when the request is not signed in.
 *
 * One step: the Google account Soldeck acts as, "Sign in with Google". Soldeck starts
 * `gcloud auth application-default login` on this computer, which opens Google's sign-in page in
 * the browser; this screen follows it until it is done. When gcloud is already signed in,
 * "Continue as <email>" confirms that account. The command to run by hand is always one click
 * away, and opens by itself when Soldeck cannot start gcloud.
 */
import { forgetAccountLocalState } from '@/lib/account-local-state';
import { useCallback, useEffect, useRef, useState } from 'react';
import { ExternalLink, LoaderCircle, Lock, ShieldAlert } from 'lucide-react';
import { Sensitive, SensitiveText, useSensitivePreferences } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { errorMessage, fetchJson, sendJson } from '@/lib/api';
import { ACCESS_LINK_REQUIRED_CODE, reloadForAccessLink } from '@/lib/change-queue';

/** `GET /api/auth/session`: answered whether or not a Google account is signed in. */
export interface GoogleSessionSummary {
  signedIn: boolean;
  account: string | null;
  gcloudAccount: string | null;
  sessionAccount: string | null;
  /** Whether the worker starts new work, and how many queued jobs wait. Absent on older answers. */
  backgroundWork?: { paused: boolean; reason: 'signed_out' | 'account_changed' | null; waiting: number; githubWebhookQueue?: boolean } | null;
}

/** `flow` of `/api/auth/google/*` (packages/gcp/src/gcloud-sign-in.ts). */
export interface SignInFlow {
  state: 'idle' | 'starting' | 'waiting_for_browser' | 'finishing' | 'done' | 'failed' | 'cancelled';
  kind: 'application_default' | 'cli' | null;
  message: string;
  url: string | null;
  account: string | null;
  gcloudMissing: boolean;
  fallbackCommand: string;
  installUrl: string;
  offerCliLogin: boolean;
}

export const ADC_LOGIN_COMMAND = 'gcloud auth application-default login';
const POLL_MS = 1000;

export function isFlowRunning(flow: SignInFlow | null): boolean {
  return Boolean(flow && ['starting', 'waiting_for_browser', 'finishing'].includes(flow.state));
}

async function readJson(response: Response): Promise<unknown> {
  return response.json().catch(() => null);
}

/** Reloads the page (a seam for tests). */
function reloadPage() {
  window.location.reload();
}

/**
 * Starts, follows and cancels the gcloud browser sign-in. Shared by the sign-in screen and the
 * account menu ("Switch account").
 */
export function useGoogleSignInFlow({ onDone, resume = true }: { onDone?: (flow: SignInFlow) => void; resume?: boolean } = {}) {
  const [flow, setFlow] = useState<SignInFlow | null>(null);
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);
  const onDoneRef = useRef(onDone);
  onDoneRef.current = onDone;
  const reported = useRef<SignInFlow | null>(null);

  const accept = useCallback((next: SignInFlow) => {
    setFlow(next);
    if (next.state === 'done' && reported.current !== next) {
      reported.current = next;
      onDoneRef.current?.(next);
    }
  }, []);

  useEffect(() => {
    if (!resume) return;
    const controller = new AbortController();
    fetchJson<{ flow: SignInFlow }>('/api/auth/google/status', { signal: controller.signal })
      .then(body => {
        // Pick up a sign-in that is still running (the page was reloaded meanwhile).
        if (!controller.signal.aborted && isFlowRunning(body.flow)) setFlow(body.flow);
      })
      .catch(() => {});
    return () => controller.abort();
  }, [resume]);

  const running = isFlowRunning(flow);
  useEffect(() => {
    if (!running) return;
    let stopped = false;
    const timer = setInterval(() => {
      fetchJson<{ flow: SignInFlow }>('/api/auth/google/status')
        .then(body => { if (!stopped) accept(body.flow); })
        .catch(failure => { if (!stopped) setError(errorMessage(failure, 'Soldeck lost track of the sign-in. Reload the page.')); });
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [running, accept]);

  const start = useCallback(async (kind: 'application_default' | 'cli' = 'application_default') => {
    setBusy(true);
    setError('');
    try {
      const body = await sendJson<{ flow: SignInFlow }>('/api/auth/google/start', kind === 'cli' ? { kind } : {});
      accept(body.flow);
    } catch (failure) {
      setError(errorMessage(failure, 'Soldeck could not start the Google sign-in.'));
    } finally {
      setBusy(false);
    }
  }, [accept]);

  const cancel = useCallback(async () => {
    setBusy(true);
    try {
      const body = await sendJson<{ flow: SignInFlow }>('/api/auth/google/cancel', {});
      accept(body.flow);
    } catch (failure) {
      setError(errorMessage(failure, 'Soldeck could not cancel the sign-in.'));
    } finally {
      setBusy(false);
    }
  }, [accept]);

  return { flow, error, busy, running, start, cancel };
}

/** The copy-paste way in, for when the button cannot work. */
export function SignInFallback({ open, command = ADC_LOGIN_COMMAND }: {
  open: boolean;
  command?: string;
}) {
  const [copied, setCopied] = useState(false);
  return (
    <details open={open} className="rounded-md border border-border bg-muted/30 px-3 py-2 text-xs leading-relaxed text-muted-foreground"
      data-testid="sign-in-fallback">
      <summary className="cursor-pointer select-none font-medium text-foreground">
        Sign in from a terminal instead
      </summary>
      <div className="mt-2 grid gap-2">
        <p>
          Run this in a terminal on the computer running Soldeck, finish signing in in the
          browser, then reload this page:
        </p>
        <pre className="overflow-x-auto whitespace-pre-wrap break-all rounded bg-muted px-2 py-1.5 font-mono text-[11px] text-foreground"><code>{command}</code></pre>
        <div>
          <Button type="button" size="xs" variant="outline" onClick={() => {
            void navigator.clipboard?.writeText(command).then(() => setCopied(true), () => setCopied(false));
          }}>
            {copied ? 'Copied' : 'Copy command'}
          </Button>
        </div>
      </div>
    </details>
  );
}

/** Progress of a running sign-in: what is happening, the link, and Cancel. */
export function SignInProgress({ flow, busy, onCancel }: { flow: SignInFlow; busy: boolean; onCancel: () => void }) {
  return (
    <div className="grid gap-3" role="status" aria-live="polite">
      <p className="flex items-start gap-2 text-sm text-foreground">
        <LoaderCircle size={16} className="mt-0.5 shrink-0 animate-spin" aria-hidden="true" />
        <span>{flow.message}</span>
      </p>
      {flow.url && flow.state === 'waiting_for_browser' && (
        <p className="text-xs leading-relaxed text-muted-foreground">
          If your browser did not open,{' '}
          <a href={flow.url} target="_blank" rel="noreferrer" className="inline-flex items-center gap-1 font-medium text-primary underline">
            open Google&apos;s sign-in page<ExternalLink size={11} aria-hidden="true" />
          </a>
          {' '}on this computer.
        </p>
      )}
      <div>
        <Button type="button" variant="outline" size="sm" disabled={busy || flow.state === 'finishing'} onClick={onCancel}>
          Cancel
        </Button>
      </div>
    </div>
  );
}

/** Tells a signed-out user that queued work waits for them, or that the account changed. */
export function BackgroundWorkPausedBanner({ google }: { google: GoogleSessionSummary }) {
  const work = google.backgroundWork;
  if (!work?.paused) return null;
  if (work.waiting === 0 && work.reason !== 'account_changed' && !work.githubWebhookQueue) return null;
  const confirming = work.reason === 'account_changed' && Boolean(google.gcloudAccount);
  const queued = work.waiting === 1 ? '1 queued item' : `${work.waiting} queued items`;
  return (
    <p role="status" data-testid="background-work-paused"
      className="break-words rounded-md border border-warning/40 bg-warning/10 px-3 py-2 text-xs leading-relaxed text-foreground">
      {confirming ? 'Background work is paused until you confirm this account.' : 'Background work is paused until you sign in.'}
      {work.waiting > 0 && (confirming
        ? <> {queued} will then run as <Sensitive value={google.gcloudAccount!} what="email address" />.</>
        : ` ${queued} will then run as the account you sign in with.`)}
      {work.waiting > 0 && ' Work for projects that account cannot reach keeps waiting.'}
      {work.githubWebhookQueue && ' GitHub pushes wait in Google Cloud meanwhile, for 7 days unless you set the queue up differently. After that they are lost.'}
    </p>
  );
}

function GoogleAccountStep({ google }: { google: GoogleSessionSummary }) {
  const { hideSensitive } = useSensitivePreferences();
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');
  const [finished, setFinished] = useState<SignInFlow | null>(null);
  const { flow, error: flowError, busy, running, start, cancel } = useGoogleSignInFlow({
    onDone: done => {
      // The session was confirmed on the server. The optional gcloud command sign-in is offered first.
      if (done.kind === 'application_default' && done.offerCliLogin) setFinished(done);
      else { forgetAccountLocalState(); reloadPage(); }
    },
  });

  async function continueAs(account: string) {
    if (submitting) return;
    setSubmitting(true);
    setError('');
    try {
      await sendJson('/api/auth/session', { action: 'continue', account });
      forgetAccountLocalState();
      reloadPage();
    } catch (failure) {
      setError(errorMessage(failure, 'Could not sign in. Try again.'));
      setSubmitting(false);
    }
  }

  const switched = Boolean(google.gcloudAccount && google.sessionAccount &&
    google.gcloudAccount.toLowerCase() !== google.sessionAccount.toLowerCase());
  const failed = flow?.state === 'failed';
  const shownError = error || flowError || (failed ? flow.message : '') || (flow?.state === 'cancelled' ? flow.message : '');

  if (finished) {
    const accountIndex = finished.account ? finished.message.indexOf(finished.account) : -1;
    return (
      <div className="mt-5 grid gap-3" data-testid="sign-in-done">
        <p className="break-words text-sm font-medium text-foreground">
          {finished.account && accountIndex >= 0 ? (
            <>
              {finished.message.slice(0, accountIndex)}
              <Sensitive value={finished.account} what="email address" />
              {finished.message.slice(accountIndex + finished.account.length)}
            </>
          ) : finished.message}
        </p>
        {running && flow ? (
          <SignInProgress flow={flow} busy={busy} onCancel={() => void cancel()} />
        ) : (
          <div className="grid gap-2 rounded-md border border-border bg-muted/30 px-3 py-2 text-xs leading-relaxed text-muted-foreground">
            <p>
              The gcloud command on this computer is not signed in. Only needed if you also use the gcloud command yourself.
            </p>
            <div>
              <Button type="button" size="xs" variant="outline" disabled={busy} onClick={() => void start('cli')}>
                Sign in the gcloud command too
              </Button>
            </div>
          </div>
        )}
        {shownError && <p role="alert" className="break-words text-xs text-destructive">{shownError}</p>}
        <Button type="button" size="sm" onClick={reloadPage}>Continue to Soldeck</Button>
      </div>
    );
  }

  return (
    <div className="mt-5 grid gap-3">
      <BackgroundWorkPausedBanner google={google} />
      {running && flow ? (
        <SignInProgress flow={flow} busy={busy} onCancel={() => void cancel()} />
      ) : (
        <>
          {switched && (
            <p className="break-words rounded-md border border-border bg-muted/40 px-3 py-2 text-xs leading-relaxed text-foreground">
              Google is now signed in as <Sensitive value={google.gcloudAccount!} what="email address" /> on this computer, not{' '}
              <Sensitive value={google.sessionAccount!} what="email address" />.
            </p>
          )}
          {google.gcloudAccount ? (
            <>
              <Button type="button" size="sm" disabled={submitting || busy} aria-busy={submitting || undefined}
                aria-label={submitting ? 'Signing in…' : hideSensitive ? 'Continue with your Google account' : undefined}
                className="h-auto min-h-8 whitespace-normal break-all"
                onClick={() => void continueAs(google.gcloudAccount!)}>
                {submitting ? 'Signing in…' : (
                  <>
                    Continue as{' '}
                    <Sensitive value={google.gcloudAccount} what="email address" interactive={false} className="break-all" />
                  </>
                )}
              </Button>
              <Button type="button" size="sm" variant="outline" disabled={submitting || busy} onClick={() => void start()}>
                Use a different account
              </Button>
            </>
          ) : (
            <Button type="button" size="sm" disabled={busy} aria-busy={busy || undefined} onClick={() => void start()}>
              {busy ? 'Starting…' : 'Sign in with Google'}
            </Button>
          )}
          {failed && flow.gcloudMissing && (
            <p className="text-xs leading-relaxed text-muted-foreground">
              Install the Google Cloud CLI from{' '}
              <a href={flow.installUrl} target="_blank" rel="noreferrer" className="font-medium text-primary underline">
                cloud.google.com/sdk/docs/install
              </a>
              , then try again.
            </p>
          )}
        </>
      )}
      {shownError && (
        <p role="alert" className="break-words rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
          {shownError}
        </p>
      )}
      {!running && <SignInFallback open={failed} />}
    </div>
  );
}

export function AuthGate({
  status,
  message,
}: {
  status: 'unauthenticated' | 'misconfigured';
  message: string;
}) {
  const [google, setGoogle] = useState<GoogleSessionSummary | null>(null);
  const [loading, setLoading] = useState(status === 'unauthenticated');
  const [loadError, setLoadError] = useState('');

  useEffect(() => {
    if (status !== 'unauthenticated') {
      setLoading(false);
      return;
    }
    const controller = new AbortController();
    setLoading(true);
    setLoadError('');
    // Answers 200 whether or not a Google account is signed in.
    void fetch('/api/auth/session', { cache: 'no-store', signal: controller.signal })
      .then(async res => ({ ok: res.ok, body: await readJson(res) }))
      .then(result => {
        if (controller.signal.aborted) return;
        // The browser is not linked to Soldeck (any more): the server shows what to do.
        if ((result.body as { code?: unknown } | null)?.code === ACCESS_LINK_REQUIRED_CODE) {
          reloadForAccessLink();
          return;
        }
        const session = result.ok ? result.body as Partial<GoogleSessionSummary> | null : null;
        if (session && typeof session.signedIn === 'boolean') {
          setGoogle({
            signedIn: session.signedIn,
            account: session.account ?? null,
            gcloudAccount: session.gcloudAccount ?? null,
            sessionAccount: session.sessionAccount ?? null,
            backgroundWork: session.backgroundWork ?? null,
          });
        } else {
          const refusal = (result.body as { error?: unknown } | null)?.error;
          setLoadError(typeof refusal === 'string' && refusal ? refusal : 'Could not check your sign-in. Try reloading the page.');
        }
      })
      .catch(err => {
        if (!controller.signal.aborted && err?.name !== 'AbortError') {
          setLoadError('Could not check your sign-in. Try reloading the page.');
        }
      })
      .finally(() => {
        if (!controller.signal.aborted) setLoading(false);
      });
    return () => controller.abort();
  }, [status]);

  const misconfigured = status === 'misconfigured';
  const showGoogleAccount = !misconfigured && google !== null;
  const title = misconfigured ? 'Soldeck cannot run this way' : 'Sign in with Google';

  return (
    <main id="main-content" className="page-content">
      <section className="mx-auto mt-6 w-full max-w-md rounded-xl border border-border bg-card p-5 shadow-sm sm:mt-10 sm:p-6">
        <div className="flex items-start gap-3">
          <span className="grid size-9 shrink-0 place-items-center rounded-lg border border-border bg-muted/50 text-foreground">
            {misconfigured ? <ShieldAlert size={18} aria-hidden="true" /> : <Lock size={18} aria-hidden="true" />}
          </span>
          <div className="grid min-w-0 gap-1">
            <h1 className="text-base font-semibold tracking-tight text-foreground">{title}</h1>
            <p className="break-words text-xs leading-relaxed text-muted-foreground">
              {showGoogleAccount
                ? 'Soldeck uses your own Google login and nothing more. It can do exactly what your account can do in Google Cloud.'
                : <SensitiveText text={message} />}
            </p>
          </div>
        </div>

        {status === 'unauthenticated' && loading && (
          <p className="mt-5 flex items-center gap-2 text-xs text-muted-foreground" aria-busy="true">
            <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
            Checking your sign-in…
          </p>
        )}

        {status === 'unauthenticated' && !loading && loadError && !showGoogleAccount && (
          <p role="alert" className="mt-5 rounded-md border border-destructive/30 bg-destructive/10 px-3 py-2 text-xs text-destructive">
            {loadError}
          </p>
        )}

        {showGoogleAccount && google && <GoogleAccountStep google={google} />}
      </section>
    </main>
  );
}
