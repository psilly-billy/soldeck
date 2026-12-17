'use client';

/**
 * The last part of "Set up Google Cloud for me": turning on the APIs Soldeck needs (SETUP_APIS) in
 * the project the setup created or the user chose. Each API is turned on through the same request
 * as the APIs tab (`POST /api/cloud-targets/<id>/apis/enable`), so it is checked, recorded in
 * Activity and refused the same way. The go-ahead is a click: "Create my project" (the summary
 * says so, SETUP_APIS_LINE) or, for a project the user chose, "Turn them on".
 *
 * One request at a time, never twice at once. APIs already on are not asked again, so running it
 * again is safe. Google is asked for every other API, and each line says what it answered:
 * - "accept the terms first" stops the run (the setup shows its terms step and runs it again once
 *   they are accepted);
 * - billing needed: the API waits for billing, which is not an error;
 * - no confirmation in time: "Google did not confirm"; the list is read once more before the end;
 * - Soldeck's own "Are you sure?" for the project (a protected environment runs there): the user
 *   confirms in the project's APIs tab; the APIs after it are not asked.
 * When the list of APIs cannot be read (the Service Usage API itself is off), Service Usage is
 * turned on first and the list is read again, so the APIs already on are not asked. The project
 * card's button (TurnOnScope) names what it turns on: it asks only those (`only`), and stops after
 * Service Usage when the list still cannot be read (`stopIfUnread`) rather than asking for all.
 * The run lives in this page: it stops when the page goes away (closing the browser, going back).
 * The same run serves the project card and Settings → Connection ("Turn on the APIs Soldeck
 * needs", turn-on-needed-apis.tsx). Decisions live in lib/first-time-setup.ts.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { GOOGLE_CLOUD_TERMS_URL, type ApiMutationResult, type ProjectApis } from '@soldeck/core';
import { CheckCircle2, LoaderCircle } from 'lucide-react';
import { permissionGateReason, type GcpProjectAccess } from '../../../../packages/core/src/gcp-permissions';
import { StepLine } from '@/components/create-project-dialog';
import { GoogleAccountNote, GoogleLink } from '@/components/google-account';
import { Button } from '@/components/ui/button';
import { ApiError, errorMessage, fetchJson, sendJson } from '@/lib/api';
import {
  apiRefusal, APIS_CONFIRM_TEXT, APIS_FAILED_TEXT, APIS_LIST_UNREAD_TEXT, APIS_UNCONFIRMED_TEXT, apisUnconfirmed, billingWaitNote, plannedApis, recheckedApis,
  retryOnReturn, RETURN_RETRY_MAX, termsIdOf, TERMS_RETURN_AUTO, TERMS_RETURN_MANUAL, type SetupApiResult, type SetupApiState,
} from '@/lib/first-time-setup';
import { projectHref } from '@/lib/workspace-urls';
import { startConnectionCheck } from '../app/cloud-targets';

export interface ApisTarget {
  cloudTargetId: string;
  displayName: string;
}

export interface ApisRun extends ApisTarget {
  /** `terms`: Google wants terms accepted first; the APIs still `waiting` are asked once they are. */
  status: 'running' | 'terms' | 'done';
  results: SetupApiResult[];
  /** Google's page for accepting its terms (the one its refusal named). */
  termsUrl: string;
  /** The terms Google named: `cloud` for Google Cloud's. */
  tosId: string;
  /** The API being asked now. */
  current: string | null;
  /** Service Usage was turned on but the list still could not be read: the run stopped there (TurnOnScope.stopIfUnread). */
  listUnread?: boolean;
}

/** What one run may ask for (the project card's button names it before the click). */
export interface TurnOnScope {
  /** Only these APIs (the ones the button's sentence named); the others, even if off, are left for the next check. */
  only?: readonly string[];
  /** After turning Service Usage on, stop when the list still cannot be read, instead of asking for every API. */
  stopIfUnread?: boolean;
}

/** Only Google's own console pages are linked from a refusal. */
export function googleTermsPage(url: unknown): string {
  return typeof url === 'string' && /^https:\/\/console\.(?:developers|cloud)\.google\.com\/[\w/?=&.-]*$/.test(url) ? url : GOOGLE_CLOUD_TERMS_URL;
}

const SERVICE_USAGE = 'serviceusage.googleapis.com';

type Answer = { state: SetupApiState; message?: string } | { terms: string; tosId: string };

async function enableOne(cloudTargetId: string, serviceName: string): Promise<Answer> {
  try {
    const result = await sendJson<Partial<ApiMutationResult> | null>(
      `/api/cloud-targets/${encodeURIComponent(cloudTargetId)}/apis/enable`, { serviceName });
    if (result?.status === 'pending') return { state: 'pending' };
    if (result?.status === 'unknown') return { state: 'unconfirmed' };
    return { state: 'turned_on' };
  } catch (error) {
    const body = error instanceof ApiError && error.body && typeof error.body === 'object'
      ? error.body as { code?: unknown; status?: unknown; details?: { termsUrl?: unknown; tosId?: unknown } }
      : null;
    // Google did not confirm in time (or answered 429/5xx): it may or may not have turned it on.
    if (error instanceof ApiError && error.status === 503 && body?.status === 'unknown') return { state: 'unconfirmed' };
    const refusal = apiRefusal(body?.code ?? (error instanceof ApiError ? error.code : undefined));
    if (refusal === 'terms') {
      const url = googleTermsPage(body?.details?.termsUrl);
      return { terms: url, tosId: termsIdOf(body?.details?.tosId, url) };
    }
    if (refusal === 'billing') return { state: 'billing' };
    if (refusal === 'confirm') return { state: 'confirm' };
    return { state: 'failed', message: errorMessage(error, `Soldeck could not turn on ${serviceName}.`) };
  }
}

/** The APIs on in the project, or null when the list could not be read. */
export async function enabledApis(cloudTargetId: string): Promise<Set<string> | null> {
  try {
    const listed = await fetchJson<Partial<ProjectApis> | null>(`/api/cloud-targets/${encodeURIComponent(cloudTargetId)}/apis`);
    return Array.isArray(listed?.services) ? new Set(listed.services.map(service => service.serviceName)) : null;
  } catch {
    return null;
  }
}

/**
 * The APIs step. `turnOn` reads which APIs are on, then asks for the others one by one; `onEnd`
 * is called when it stops (done, or at the terms). Once the component is gone nothing more is
 * asked and `onEnd` is not called (no late redirect after the user left). `starting` is true
 * while the list is first read, before any line shows. `checkAfter` (default true): when an API
 * was turned on, the connection check is started here; a caller that runs the check itself (and
 * waits for it) passes false, so it is started once.
 */
export function useSetupApis(onEnd: (run: ApisRun) => void, { checkAfter = true }: { checkAfter?: boolean } = {}) {
  const [run, setRun] = useState<ApisRun | null>(null);
  const [starting, setStarting] = useState(false);
  const busy = useRef(false);
  const mounted = useRef(true);
  const ended = useRef(onEnd);
  ended.current = onEnd;
  const checks = useRef(checkAfter);
  checks.current = checkAfter;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const turnOn = useCallback(async (target: ApisTarget, scope: TurnOnScope = {}) => {
    if (busy.current) return;
    busy.current = true;
    setStarting(true);
    try {
      const listed = await enabledApis(target.cloudTargetId);
      if (!mounted.current) return;
      const only = scope.only ? new Set(scope.only) : null;
      const results = plannedApis(listed).filter(api => !only || only.has(api.serviceName));
      setStarting(false);
      let state: ApisRun = {
        cloudTargetId: target.cloudTargetId, displayName: target.displayName,
        status: 'running', results, termsUrl: GOOGLE_CLOUD_TERMS_URL, tosId: 'cloud', current: null,
      };
      setRun(state);
      for (const [index, api] of results.entries()) {
        if (api.state !== 'waiting') continue;
        state = { ...state, current: api.label };
        setRun(state);
        const answer = await enableOne(target.cloudTargetId, api.serviceName);
        if (!mounted.current) return;
        if ('terms' in answer) {
          state = { ...state, status: 'terms', current: null, termsUrl: answer.terms, tosId: answer.tosId };
          setRun(state);
          ended.current(state);
          return;
        }
        results[index] = { ...api, ...answer };
        if (answer.state === 'confirm') {
          // The same "Are you sure?" holds for every API in this project: none is asked after it.
          for (const [later, rest] of results.entries()) if (rest.state === 'waiting') results[later] = { ...rest, state: 'confirm' };
        }
        state = { ...state, results: [...results] };
        setRun(state);
        if (answer.state === 'confirm') break;
        if (listed === null && api.serviceName === SERVICE_USAGE && answer.state !== 'failed' && answer.state !== 'billing') {
          // The list could not be read, likely because Service Usage was off: read it now, so the
          // APIs already on are shown as on and not asked.
          const enabled = await enabledApis(target.cloudTargetId);
          if (!mounted.current) return;
          if (enabled === null && scope.stopIfUnread) {
            // Still unreadable: the others are not asked blind. The next check names the ones off.
            const asked = results.filter(rest => rest.state !== 'waiting');
            state = { ...state, results: asked, listUnread: true };
            results.splice(0, results.length, ...asked);
            setRun(state);
            break;
          }
          for (const [later, rest] of results.entries()) {
            if (rest.state === 'waiting' && enabled?.has(rest.serviceName)) results[later] = { ...rest, state: 'on' };
          }
          state = { ...state, results: [...results] };
          setRun(state);
        }
      }
      let final = results;
      if (apisUnconfirmed(final) || final.some(result => result.state === 'failed')) {
        // Read once more: an API Google did not confirm may be on by now.
        final = recheckedApis(final, await enabledApis(target.cloudTargetId));
        if (!mounted.current) return;
      }
      state = { ...state, results: final, status: 'done', current: null };
      setRun(state);
      // The project card shows the connection check's notes: checked again, so the APIs show as on.
      if (checks.current && final.some(result => result.state === 'turned_on')) void startConnectionCheck(target.cloudTargetId).catch(() => {});
      ended.current(state);
    } finally {
      busy.current = false;
      if (mounted.current) setStarting(false);
    }
  }, []);

  /** Forgets the last run (the setup starts over for a new project). */
  const reset = useCallback(() => {
    if (!busy.current) setRun(null);
  }, []);

  return { run, turnOn, reset, busy, starting };
}

function lineState(result: SetupApiResult, current: string | null) {
  if (result.state === 'on' || result.state === 'turned_on') return 'done' as const;
  if (result.state === 'failed') return 'failed' as const;
  if (result.state !== 'waiting') return 'skipped' as const;
  return current === result.label ? 'running' as const : 'waiting' as const;
}

function lineText(result: SetupApiResult) {
  switch (result.state) {
    case 'on': return `${result.label} was already on`;
    case 'turned_on': return `${result.label} turned on`;
    case 'billing': return `${result.label} waits for billing`;
    case 'pending': return `${result.label}: Google is still turning it on`;
    case 'unconfirmed': return `${result.label}: Google did not confirm it is on`;
    case 'confirm': return `${result.label} waits for your confirmation`;
    case 'failed': return `${result.label} not turned on`;
    default: return `Turning on ${result.label}`;
  }
}

/** One line per API: on, turning on, waiting for billing, not confirmed, or not turned on with Google's reason. */
export function ApiLines({ run }: { run: ApisRun }) {
  return (
    <ol className="grid gap-2" role="status" aria-live="polite" data-testid="setup-apis">
      {run.results.map(result => (
        <StepLine key={result.serviceName} state={lineState(result, run.current)} detail={result.message}>
          {lineText(result)}
        </StepLine>
      ))}
    </ol>
  );
}

/** One line on the page while the setup's window is closed: its APIs being turned on, or how that ended. */
export function ApisStatusLine({ run, created, onShow }: { run: ApisRun; created: boolean; onShow: () => void }) {
  const whose = run.tosId === 'cloud' ? 'its terms' : `its "${run.tosId}" terms`;
  const text = run.status === 'running' ? <>Turning on Google Cloud APIs in {run.displayName}…</>
    : run.status === 'terms' ? <>Google wants {whose} accepted before Soldeck can turn on APIs in {run.displayName}.</>
      : created ? <>Project {run.displayName} was created.</> : <>Project {run.displayName} is ready.</>;
  return (
    <div role={run.status === 'terms' ? 'alert' : 'status'} data-testid="setup-status"
      className="flex basis-full flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-border bg-muted/30 px-3 py-2 text-xs text-foreground">
      {run.status === 'running' && <LoaderCircle size={13} className="shrink-0 animate-spin" aria-hidden="true" />}
      {run.status === 'done' && <CheckCircle2 size={13} className="shrink-0 text-success" aria-hidden="true" />}
      <span className="min-w-0 flex-1 break-words">{text}</span>
      <Button type="button" size="xs" variant="outline" onClick={onShow}>{run.status === 'running' ? 'Show progress' : 'Show'}</Button>
    </div>
  );
}

/**
 * Coming back to the page after opening Google's terms page tries again by itself (lib:
 * retryOnReturn): only while `active`, never while `busy()`, at most RETURN_RETRY_MAX times.
 * `openedConsole` goes on the terms link; `autoRetryLeft` picks the step's second line.
 */
export function useReturnRetry(active: boolean, busy: () => boolean, retry: () => void) {
  const state = useRef<{ openedConsole: boolean; tries: number; lastTryAt: number | null }>({ openedConsole: false, tries: 0, lastTryAt: null });
  const [tries, setTries] = useState(0);
  const latest = useRef({ busy, retry });
  latest.current = { busy, retry };

  useEffect(() => {
    if (!active) return;
    const back = () => {
      if (document.visibilityState !== 'visible') return;
      const now = Date.now();
      if (!retryOnReturn({ ...state.current, busy: latest.current.busy(), now })) return;
      state.current = { ...state.current, tries: state.current.tries + 1, lastTryAt: now };
      setTries(state.current.tries);
      latest.current.retry();
    };
    window.addEventListener('focus', back);
    document.addEventListener('visibilitychange', back);
    return () => {
      window.removeEventListener('focus', back);
      document.removeEventListener('visibilitychange', back);
    };
  }, [active]);

  const openedConsole = useCallback(() => {
    // A new visit to the console: the next return tries at once (within the cap).
    state.current = { ...state.current, openedConsole: true, lastTryAt: null };
  }, []);

  return { openedConsole, autoRetryLeft: tries < RETURN_RETRY_MAX };
}

/** The terms step's body: what Google asks, the two steps, and Google's terms page for the signed-in account. */
export function TermsSteps({ text, href, autoRetryLeft, onOpen }: { text: string; href: string; autoRetryLeft: boolean; onOpen: () => void }) {
  return (
    <>
      <p className="text-[13px] text-foreground" data-testid="terms-text">{text}</p>
      <ol className="grid list-decimal gap-1 pl-5 text-[13px] text-foreground">
        <li>Open Google&apos;s terms page with the link below and accept the terms there.</li>
        <li data-testid="terms-return">{autoRetryLeft ? TERMS_RETURN_AUTO : TERMS_RETURN_MANUAL}</li>
      </ol>
      <div className="grid gap-1.5">
        <div><GoogleLink href={href} onOpen={onOpen}>Open Google&apos;s terms page</GoogleLink></div>
        <GoogleAccountNote />
      </div>
    </>
  );
}

/**
 * What a finished run leaves to do: APIs waiting for billing, APIs Google refused or did not
 * confirm, and Soldeck's own confirmation for the project. `again` names the button that asks again.
 */
export function ApisOutcome({ run, cloudTargetId, again }: { run: ApisRun; cloudTargetId: string; again: string }) {
  const billingNote = run.status === 'done' ? billingWaitNote(run.results) : null;
  return (
    <>
      {billingNote && (
        <p role="status" className="grid gap-1 rounded-xl border border-border bg-muted/30 px-3 py-2 text-[13px] text-foreground" data-testid="setup-billing-wait">
          <span>{billingNote} Link a billing account to the project, then press &quot;{again}&quot; here, or use the project&apos;s APIs tab.</span>
          <Link href={projectHref(cloudTargetId, { tab: 'billing' })} className="text-xs font-medium text-primary underline">Open Cost &amp; Billing</Link>
        </p>
      )}
      {run.results.some(result => result.state === 'failed') && (
        <p role="alert" className="text-[13px] text-foreground">{APIS_FAILED_TEXT}</p>
      )}
      {run.status === 'done' && run.results.some(result => result.state === 'pending' || result.state === 'unconfirmed') && (
        <p role="status" className="text-[13px] text-foreground" data-testid="setup-apis-unconfirmed">{APIS_UNCONFIRMED_TEXT}</p>
      )}
      {run.status === 'done' && run.listUnread && (
        <p role="status" className="text-[13px] text-foreground" data-testid="setup-apis-list-unread">{APIS_LIST_UNREAD_TEXT}</p>
      )}
      {run.status === 'done' && run.results.some(result => result.state === 'confirm') && (
        <p role="status" className="grid gap-1 rounded-xl border border-border bg-muted/30 px-3 py-2 text-[13px] text-foreground" data-testid="setup-apis-confirm">
          <span>{APIS_CONFIRM_TEXT} Turn them on in the project&apos;s APIs tab, where Soldeck asks you to confirm.</span>
          <Link href={projectHref(cloudTargetId, { tab: 'apis' })} className="text-xs font-medium text-primary underline">Open the APIs tab</Link>
        </p>
      )}
    </>
  );
}

/** Why the account may not turn APIs on in the project, or null (allowed, or not known: Google decides). */
export async function enableDenied(cloudTargetId: string, displayName: string): Promise<string | null> {
  try {
    const answer = await fetchJson<{ access?: GcpProjectAccess } | null>(`/api/cloud-targets/${encodeURIComponent(cloudTargetId)}/access`);
    if (!answer?.access || !Array.isArray(answer.access.granted)) return null;
    return permissionGateReason({ access: answer.access, permission: 'serviceusage.services.enable', project: displayName });
  } catch {
    return null;
  }
}
