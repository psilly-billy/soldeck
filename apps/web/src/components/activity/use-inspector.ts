'use client';

/**
 * Which record the one inspector shows, kept in the page URL (`?inspect=kind:id`, see
 * `lib/inspect-url.ts`). Every component on the page reads the same value: a row click calls
 * `open`, which writes the parameter without a navigation or scroll; the Next.js router picks the
 * change up through its patched `history` methods, which keep its own state keys on the entry.
 *
 * Opening from closed pushes a history entry (marked in `history.state`), so browser Back closes
 * the inspector. Switching to another record while open replaces that entry. Closing steps back
 * when the current entry is the one the inspector pushed; otherwise (a reload or a shared link
 * that already had `?inspect=`) it only removes the parameter with `replaceState`, so closing never
 * leaves the page. Reloading or sharing the URL reopens the same record. The legacy
 * `?operationId=` is read too and is rewritten to `inspect` on the next open or close.
 *
 * A row can pass what it already knows (`hint`) so the sheet has a title before the record loads.
 * Hints live in memory only; the URL alone must be enough to show the record.
 */
import { useCallback, useSyncExternalStore } from 'react';
import type { OperationRecord } from '@soldeck/core';
import type { ActivityTimelineEvent } from './activity-timeline';
import {
  INSPECT_PARAM, LEGACY_OPERATION_PARAM, parseInspectParam, serializeInspectTarget, withInspectParam,
  type InspectRequest, type InspectTarget,
} from '@/lib/inspect-url';

/** What the opener already knows about the record. */
export interface InspectHint {
  /** The timeline row, for its title, actor and merged audit entries. */
  event?: ActivityTimelineEvent | null;
  operation?: OperationRecord | null;
}

const CHANGE_EVENT = 'soldeck:inspect';
/** Joins the parts of the snapshot. Only a malformed value contains one, and it still parses safely. */
const SEPARATOR = '\n';

let hint: { key: string; value: InspectHint } | null = null;
/** The search a close stepped back from; the inspector reads as closed until the URL moves on. */
let closingFrom: string | null = null;
/** A record opened while that Back step is still pending; it opens once the step lands. */
let openAfterBack: { target: InspectTarget; value: InspectHint } | null = null;
/** An event with no audit entry has no URL; it is shown from memory until closed. */
let local: { request: InspectRequest; hint: InspectHint } | null = null;

function emit() {
  if (typeof window !== 'undefined') window.dispatchEvent(new Event(CHANGE_EVENT));
}

function currentSearch(): string {
  if (typeof window === 'undefined') return '';
  return window.location.search;
}

function subscribe(onChange: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(CHANGE_EVENT, onChange);
  window.addEventListener('popstate', onChange);
  return () => {
    window.removeEventListener(CHANGE_EVENT, onChange);
    window.removeEventListener('popstate', onChange);
  };
}

/**
 * The inspect-relevant part of the URL as one comparable string: `inspect`, a newline, then the
 * legacy `operationId`, plus a marker while an in-memory selection is shown. The server and the
 * first client render see the empty snapshot, so hydration always starts closed.
 */
function snapshot(): string {
  if (closingFrom !== null && closingFrom === currentSearch()) return SEPARATOR;
  closingFrom = null;
  const params = new URLSearchParams(currentSearch());
  const key = `${params.get(INSPECT_PARAM) ?? ''}${SEPARATOR}${params.get(LEGACY_OPERATION_PARAM) ?? ''}`;
  return local ? `${key}${SEPARATOR}local` : key;
}

function serverSnapshot(): string {
  return SEPARATOR;
}

/** Marks a history entry the inspector pushed, so closing can step back instead of stacking. */
const PUSHED_MARKER = 'soldeckInspector';

function inspectorIsInUrl(): boolean {
  const params = new URLSearchParams(currentSearch());
  return Boolean(params.get(INSPECT_PARAM) || params.get(LEGACY_OPERATION_PARAM));
}

function pushedByInspector(): boolean {
  if (typeof window === 'undefined') return false;
  const state: unknown = window.history?.state;
  return Boolean(state && typeof state === 'object' && (state as Record<string, unknown>)[PUSHED_MARKER] === true);
}

/**
 * The current entry's custom state without the Next.js router keys. The router's patched
 * `pushState`/`replaceState` copy those back and only then apply the new URL to `useSearchParams`;
 * a state that already carries them is treated as the router's own write and left unobserved.
 */
function customHistoryState(): Record<string, unknown> {
  const state: unknown = window.history.state;
  if (!state || typeof state !== 'object') return {};
  const rest: Record<string, unknown> = { ...(state as Record<string, unknown>) };
  delete rest.__NA;
  delete rest.__PRIVATE_NEXTJS_INTERNALS_TREE;
  return rest;
}

function writeUrl(target: InspectTarget | null, mode: 'push' | 'replace' = 'replace') {
  if (typeof window === 'undefined' || !window.history?.replaceState) return;
  try {
    const url = new URL(window.location.href);
    const query = withInspectParam(url.searchParams, target);
    const href = `${url.pathname}${query ? `?${query}` : ''}${url.hash}`;
    const state = customHistoryState();
    if (mode === 'push' && window.history.pushState) {
      window.history.pushState({ ...state, [PUSHED_MARKER]: true }, '', href);
      return;
    }
    if (!target) delete state[PUSHED_MARKER];
    window.history.replaceState(state, '', href);
  } catch {
    // Synthetic test URLs cannot always be replaced.
  }
}

/** Opens the inspector on `target`, keeping every other query parameter. */
export function openInspector(target: InspectTarget, value: InspectHint = {}) {
  if (closingFrom !== null) {
    // Writing now would land on the entry the pending Back leaves.
    openAfterBack = { target, value };
    return;
  }
  hint = { key: serializeInspectTarget(target), value };
  local = null;
  // Opening from closed adds a Back step; switching records while open replaces it.
  writeUrl(target, inspectorIsInUrl() ? 'replace' : 'push');
  emit();
}

/** Shows an event that has no audit entry (so no URL) until the inspector closes. */
export function openLocalInspector(event: ActivityTimelineEvent) {
  hint = null;
  local = { request: { kind: 'activity', id: event.id, valid: true }, hint: { event } };
  writeUrl(null);
  emit();
}

/**
 * Closes the inspector and removes `inspect` (and a legacy `operationId`) from the URL: by stepping
 * back when the inspector pushed the current entry (the `popstate` re-renders), otherwise in place.
 */
export function closeInspector() {
  hint = null;
  local = null;
  openAfterBack = null;
  if (closingFrom !== null) return;
  if (inspectorIsInUrl() && pushedByInspector()) {
    closingFrom = currentSearch();
    window.addEventListener('popstate', settleBack, { once: true });
    window.history.back();
  } else {
    writeUrl(null);
  }
  emit();
}

function settleBack() {
  closingFrom = null;
  const next = openAfterBack;
  openAfterBack = null;
  if (next) openInspector(next.target, next.value);
}

export interface InspectorState {
  /** What to show, or null when the inspector is closed. */
  request: InspectRequest | null;
  hint: InspectHint;
  /** True for an event shown from memory, without a URL. */
  local: boolean;
}

function stateFor(snapshotKey: string): InspectorState {
  const [inspect = '', operationId = '', marker] = snapshotKey.split(SEPARATOR);
  if (marker === 'local' && local) return { request: local.request, hint: local.hint, local: true };
  const request = parseInspectParam({ [INSPECT_PARAM]: inspect, [LEGACY_OPERATION_PARAM]: operationId });
  if (!request) return { request: null, hint: {}, local: false };
  const key = request.kind ? `${request.kind}:${request.id}` : '';
  return { request, hint: hint && hint.key === key ? hint.value : {}, local: false };
}

/** The inspector state of this page and the functions that change it. */
export function useInspector() {
  const key = useSyncExternalStore(subscribe, snapshot, serverSnapshot);
  const state = stateFor(key);
  const open = useCallback((target: InspectTarget, value?: InspectHint) => openInspector(target, value), []);
  const close = useCallback(() => closeInspector(), []);
  return { ...state, open, openLocal: openLocalInspector, close };
}

/** Test helper: forgets hints and in-memory selections between tests. */
export function resetInspectorForTests() {
  hint = null;
  local = null;
  closingFrom = null;
  openAfterBack = null;
}

/**
 * Where a timeline row opens: its Operation, its Deployment, or its newest audit entry. Null for
 * an event without any of them (a live record whose audit entry has not arrived yet).
 */
export function inspectTargetForEvent(event: Pick<ActivityTimelineEvent, 'operationId' | 'deploymentId' | 'kind' | 'entries'>): InspectTarget | null {
  if (event.operationId) return { kind: 'operation', id: event.operationId };
  if (event.kind === 'deployment' && event.deploymentId) return { kind: 'deployment', id: event.deploymentId };
  const entry = event.entries[0];
  return entry ? { kind: 'activity', id: entry.id } : null;
}

/** Opens a timeline row in the inspector, from memory when it has nothing the URL can address. */
export function inspectEvent(event: ActivityTimelineEvent) {
  const target = inspectTargetForEvent(event);
  if (target) openInspector(target, { event });
  else openLocalInspector(event);
}

/** True when the inspector shows `event`, for the timeline's selected row. */
export function isEventInspected(event: ActivityTimelineEvent, state: Pick<InspectorState, 'request' | 'local' | 'hint'>): boolean {
  const request = state.request;
  if (!request) return false;
  if (state.local) return state.hint.event?.id === event.id;
  if (request.kind === 'operation') return event.operationId === request.id;
  if (request.kind === 'deployment') return event.kind === 'deployment' && event.deploymentId === request.id;
  if (request.kind === 'activity') return !event.operationId && event.kind !== 'deployment' && event.entries.some(entry => entry.id === request.id);
  return false;
}
