'use client';

/**
 * What the signed-in Google account can do in a project, on the client.
 *
 *   const { gate } = useProjectAccess();                       // under <ProjectAccessProvider>
 *   const { gate } = useProjectAccess({ cloudTargetId, project }); // anywhere else
 *   <GatedButton reason={gate('run.services.update')}>Deploy</GatedButton>
 *
 * One request per project per page (`GET /api/cloud-targets/{id}/access`), shared by every
 * component through a small store. `gate` answers "Checking what your Google account can do…"
 * while loading, the "Your Google account doesn't have <permission> in <project>." sentence when a
 * permission is missing, and null otherwise. When Google could not be asked (or the request
 * failed) nothing is gated: Google decides when the action runs.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useSyncExternalStore, type ReactNode } from 'react';
import { permissionGateReason, type GcpProjectAccess } from '../../../../packages/core/src/gcp-permissions';
import { errorMessage, fetchJson } from '@/lib/api';

export interface ProjectAccessTarget {
  /** Soldeck's id for the connected project (Cloud Target id). */
  cloudTargetId: string;
  /** The project's display name, for the reason sentence. Defaults to the name the server returns. */
  project?: string;
}

interface ProjectAccessAnswer {
  project: { cloudTargetId: string | null; projectId: string; name: string };
  access: GcpProjectAccess;
}

interface Entry {
  answer: ProjectAccessAnswer | null;
  loading: boolean;
  /** Set when Soldeck could not load the answer (then nothing is gated). */
  error: string;
}

export interface ProjectAccessState {
  /** The answer, or null while loading, when it failed, or without a project. */
  access: GcpProjectAccess | null;
  /** The project's name used in reasons. */
  project: string;
  cloudTargetId: string | null;
  loading: boolean;
  /** Why the access could not be loaded (nothing is gated then). Google's own failure is `access.error`. */
  error: string;
  /** "Check my access again": asks Google now. */
  refresh: () => Promise<void>;
  /** The reason to show on a control needing `permission` (all of them, for a list), or null. */
  gate: (permission: string | readonly string[]) => string | null;
}

const EMPTY: Entry = { answer: null, loading: false, error: '' };
const entries = new Map<string, Entry>();
const inFlight = new Map<string, Promise<void>>();
const listeners = new Set<() => void>();
/** Bumped by `resetProjectAccessCache`: an answer to a request sent before the reset is dropped. */
let generation = 0;

function emit() {
  for (const listener of listeners) listener();
}

function setEntry(id: string, entry: Entry) {
  entries.set(id, entry);
  emit();
}

function load(id: string, refresh: boolean): Promise<void> {
  const running = inFlight.get(id);
  if (running && !refresh) return running;
  const previous = entries.get(id) ?? EMPTY;
  setEntry(id, { ...previous, loading: true, error: '' });
  const sentIn = generation;
  const request = fetchJson<ProjectAccessAnswer>(
    `/api/cloud-targets/${encodeURIComponent(id)}/access${refresh ? '?refresh=1' : ''}`,
  ).then(answer => {
    // After a reset (the next test) this answer belongs to a page that is gone.
    if (sentIn === generation) setEntry(id, { answer, loading: false, error: '' });
  }, (error: unknown) => {
    if (sentIn === generation) {
      setEntry(id, { answer: previous.answer, loading: false, error: errorMessage(error, 'Could not check what your Google account can do.') });
    }
  }).finally(() => {
    if (inFlight.get(id) === request) inFlight.delete(id);
  });
  inFlight.set(id, request);
  return request;
}

/**
 * Forgets every cached answer, and drops answers to requests still on their way. For tests only, so
 * one test's late answer never fills the next test's page. The app needs no call: signing in, signing
 * out and switching account reload the page, which starts with an empty cache. A page that stays
 * mounted does not ask again after this call, so it would show "Checking…" until it changes project.
 */
export function resetProjectAccessCache(): void {
  generation += 1;
  entries.clear();
  inFlight.clear();
  emit();
}

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

const ProjectAccessTargetContext = createContext<ProjectAccessTarget | null>(null);

/** Names the project for every `useProjectAccess()` below it. Mount once per workspace or resource page. */
export function ProjectAccessProvider({ cloudTargetId, project, children }: ProjectAccessTarget & { children: ReactNode }) {
  const value = useMemo(() => ({ cloudTargetId, project }), [cloudTargetId, project]);
  return <ProjectAccessTargetContext.Provider value={value}>{children}</ProjectAccessTargetContext.Provider>;
}

export function useProjectAccess(target?: ProjectAccessTarget | null): ProjectAccessState {
  const fromContext = useContext(ProjectAccessTargetContext);
  const resolved = target ?? fromContext;
  const id = resolved?.cloudTargetId ?? null;
  const entry = useSyncExternalStore(
    subscribe,
    () => (id ? entries.get(id) ?? EMPTY : EMPTY),
    () => EMPTY,
  );

  useEffect(() => {
    if (id && !entries.has(id)) void load(id, false);
  }, [id]);

  const refresh = useCallback(async () => {
    if (id) await load(id, true);
  }, [id]);

  const access = entry.answer?.access ?? null;
  // Before the first answer the entry may not exist yet: that is loading too.
  const loading = Boolean(id) && (entry.loading || (!entry.answer && !entry.error));
  const project = resolved?.project || entry.answer?.project?.name || 'this project';
  const gate = useCallback(
    (permission: string | readonly string[]) => permissionGateReason({ access, permission, project, loading: loading && !access }),
    [access, project, loading],
  );

  return { access, project, cloudTargetId: id, loading, error: entry.error, refresh, gate };
}
