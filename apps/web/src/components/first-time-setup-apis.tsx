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
 * The run lives in this page: it stops when the page goes away (closing the browser, going back).
 * Decisions live in lib/first-time-setup.ts.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { GOOGLE_CLOUD_TERMS_URL, type ApiMutationResult, type ProjectApis } from '@soldeck/core';
import { CheckCircle2, LoaderCircle } from 'lucide-react';
import { StepLine } from '@/components/create-project-dialog';
import { Button } from '@/components/ui/button';
import { ApiError, errorMessage, fetchJson, sendJson } from '@/lib/api';
import {
  apiRefusal, apisUnconfirmed, plannedApis, recheckedApis, termsIdOf, type SetupApiResult, type SetupApiState,
} from '@/lib/first-time-setup';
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
}

/** Only Google's own console pages are linked from a refusal. */
export function googleTermsPage(url: unknown): string {
  return typeof url === 'string' && /^https:\/\/console\.(?:developers|cloud)\.google\.com\/[\w/?=&.-]*$/.test(url) ? url : GOOGLE_CLOUD_TERMS_URL;
}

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
 * asked and `onEnd` is not called (no late redirect after the user left).
 */
export function useSetupApis(onEnd: (run: ApisRun) => void) {
  const [run, setRun] = useState<ApisRun | null>(null);
  const busy = useRef(false);
  const mounted = useRef(true);
  const ended = useRef(onEnd);
  ended.current = onEnd;

  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);

  const turnOn = useCallback(async (target: ApisTarget) => {
    if (busy.current) return;
    busy.current = true;
    try {
      const results = plannedApis(await enabledApis(target.cloudTargetId));
      if (!mounted.current) return;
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
      if (final.some(result => result.state === 'turned_on')) void startConnectionCheck(target.cloudTargetId).catch(() => {});
      ended.current(state);
    } finally {
      busy.current = false;
    }
  }, []);

  /** Forgets the last run (the setup starts over for a new project). */
  const reset = useCallback(() => {
    if (!busy.current) setRun(null);
  }, []);

  return { run, turnOn, reset, busy };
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
