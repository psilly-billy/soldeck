'use client';

/**
 * Soldeck's own readiness (`GET /api/health`), read once for the whole app.
 *
 * The app shell holds the one read: every 30 seconds while the tab is visible, and at once when the
 * tab becomes visible again. The System health page, the notice that the worker has stopped, and the
 * in-progress items that wait for the worker all use this same read, so no page adds a poll of its own.
 *
 * A page that already polls the server (an open workspace polls `GET /api/environments/{id}/workspace`,
 * which carries the worker's status) reports what it reads with `useReportWorkerStatus`. While a page
 * reports, the shell skips its own 30-second read, and the worker's status is as fresh as that poll.
 * When the last such page stops reporting (it closed, or its poll fails), the shell reads at once and
 * keeps the page's last status until that read answers: its own read from before may be hours old.
 */
import { createContext, useCallback, useContext, useEffect, useMemo, useRef, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { Hourglass, LoaderCircle, ServerOff } from 'lucide-react';
import { fetchWhenFree } from '@/lib/change-queue';

export const HEALTH_POLL_INTERVAL_MS = 30_000;

export interface HealthReport {
  status: 'ready' | 'not_ready';
  database: { status: 'up' | 'down' };
  schema: { status: 'current' | 'mismatch' | 'unknown'; expectedVersion: number; actualVersion: number | null };
  worker: { status: 'fresh' | 'stale' | 'missing' | 'unknown'; freshnessThresholdSeconds: number };
  authentication: { status: 'configured' | 'misconfigured' };
  /** `configured` while a Google account is signed in: Soldeck acts as that account. `unknown` while the database is down. */
  provisioning?: { status: 'configured' | 'unconfigured' | 'unknown' };
}

export type WorkerStatus = HealthReport['worker']['status'];

/** What to do while Soldeck's own database is down: System health and the error page say it. */
export const DATABASE_DOWN_TEXT = "Soldeck's database is not running or cannot be reached. Check that Docker is running. "
  + 'If the database does not come back, stop Soldeck (Ctrl-C where pnpm start runs) and run pnpm start again: it starts the database container.';

export interface HealthState {
  report: HealthReport | null;
  httpStatus: number | null;
  loading: boolean;
  /** The read itself failed (no answer, or an answer that is not a readiness report). */
  error: string;
  refresh: () => void;
  /** The worker's status as a page's own poll last read it; null while no page reports one. */
  reportedWorker: WorkerStatus | null;
  /** Registers a page's poll as the source of the worker's status. Answers the function that ends it. */
  reportWorker: (status: WorkerStatus) => () => void;
}

const HealthContext = createContext<HealthState | null>(null);

function isHealthReport(body: unknown): body is HealthReport {
  const report = body as HealthReport | null;
  return !!report && typeof report.status === 'string' && !!report.database && !!report.schema && !!report.worker && !!report.authentication;
}

/** Holds the one `/api/health` read. Mounted by the app shell; the System health page mounts its own only when used alone. */
export function HealthProvider({ children }: { children: ReactNode }) {
  const [report, setReport] = useState<HealthReport | null>(null);
  const [httpStatus, setHttpStatus] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [error, setError] = useState('');
  const [reportedWorker, setReportedWorker] = useState<WorkerStatus | null>(null);
  const controller = useRef<AbortController | null>(null);
  /** How many mounted pages report the worker's status from their own poll. */
  const reporters = useRef(0);

  const load = useCallback(async () => {
    const signal = controller.current?.signal;
    if (!signal || signal.aborted) return;
    setLoading(true);
    setError('');
    try {
      const response = await fetchWhenFree('/api/health', { cache: 'no-store', signal });
      const body: unknown = await response.json().catch(() => null);
      if (signal.aborted) return;
      setHttpStatus(response.status);
      if (isHealthReport(body)) {
        setReport(body);
      } else {
        setReport(null);
        setError(`Health endpoint returned HTTP ${response.status} without a valid readiness report.`);
      }
    } catch (err) {
      if (!signal.aborted && (err as { name?: string })?.name !== 'AbortError') {
        setReport(null);
        setHttpStatus(null);
        setError('Could not reach /api/health. Check that the Soldeck web service is running.');
      }
    } finally {
      if (!signal.aborted) {
        setLoading(false);
        // This read is now the freshest: a status a page reported before it stopped gives way to it.
        if (reporters.current === 0) setReportedWorker(null);
      }
    }
  }, []);

  useEffect(() => {
    controller.current = new AbortController();
    const hidden = () => typeof document !== 'undefined' && document.visibilityState === 'hidden';
    void load();
    // A page that polls anyway brings the worker's status with its own poll: no second request then.
    const interval = setInterval(() => {
      if (!hidden() && reporters.current === 0) void load();
    }, HEALTH_POLL_INTERVAL_MS);
    const onVisible = () => {
      if (!hidden() && reporters.current === 0) void load();
    };
    document.addEventListener('visibilitychange', onVisible);
    return () => {
      clearInterval(interval);
      document.removeEventListener('visibilitychange', onVisible);
      controller.current?.abort();
    };
  }, [load]);

  const reportWorker = useCallback((status: WorkerStatus) => {
    reporters.current += 1;
    setReportedWorker(status);
    let ended = false;
    return () => {
      if (ended) return;
      ended = true;
      reporters.current -= 1;
      // A page that reports a new status ends its old report and starts the next one in the same
      // commit; only when no page reports after it does the shell read again, at once.
      queueMicrotask(() => {
        if (reporters.current === 0) void load();
      });
    };
  }, [load]);

  const value = useMemo<HealthState>(() => ({
    report, httpStatus, loading, error, refresh: () => void load(), reportedWorker, reportWorker,
  }), [report, httpStatus, loading, error, load, reportedWorker, reportWorker]);
  return <HealthContext.Provider value={value}>{children}</HealthContext.Provider>;
}

/** The shared health read, or null outside a `HealthProvider`. */
export function useHealth(): HealthState | null {
  return useContext(HealthContext);
}

/**
 * `stale` (it reported in before, not in the last minute) or `missing` (it never reported in) while
 * the background worker is not running; null while it runs or while that is not known.
 */
export function useWorkerStopped(): 'stale' | 'missing' | null {
  const health = useContext(HealthContext);
  const status = health?.reportedWorker ?? health?.report?.worker.status;
  return status === 'stale' || status === 'missing' ? status : null;
}

/**
 * For a page that polls the server anyway: hands the worker's status from that poll to the shell,
 * which then skips its own 30-second read while the page is open. `status` undefined (nothing read
 * yet) leaves the shell's read in charge. Does nothing outside the app shell.
 */
export function useReportWorkerStatus(status: WorkerStatus | undefined) {
  const reportWorker = useContext(HealthContext)?.reportWorker;
  useEffect(() => {
    if (!reportWorker || status === undefined) return;
    return reportWorker(status);
  }, [reportWorker, status]);
}

/** What a stopped worker means and how to start it again, in plain words. Shared by the notice and System health. */
export function workerStoppedText(state: 'stale' | 'missing'): { title: string; body: string } {
  return {
    title: state === 'missing' ? 'The background worker has not started' : 'The background worker is not running',
    body: 'The worker is the part of Soldeck that makes changes in Google Cloud and runs syncs and scans. '
      + 'What you ask for is saved, but nothing moves until it runs again. '
      + 'Start Soldeck again with pnpm start in the Soldeck folder (it starts the web app and the worker together), '
      + 'or run pnpm worker in a second terminal if you started the web app on its own.'
      + (state === 'stale'
        ? ' If a worker from before an update of Soldeck is still open in a terminal, it counts as not running: stop it with Ctrl+C first.'
        : ''),
  };
}

/** The notice at the top of every page while the worker is not running. Renders nothing otherwise. */
export function WorkerStoppedNotice() {
  const stopped = useWorkerStopped();
  if (!stopped) return null;
  const { title, body } = workerStoppedText(stopped);
  return (
    <div role="alert" aria-labelledby="worker-stopped-title" className="worker-stopped-notice border-b border-warning/40 bg-warning/[0.07] px-4 py-3 sm:px-7">
      <div className="grid max-w-3xl gap-1">
        <p id="worker-stopped-title" className="flex items-start gap-2 text-[13.5px] font-semibold leading-snug text-foreground">
          <ServerOff size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />{title}
        </p>
        <p className="text-xs leading-relaxed text-foreground/85">
          {body}{' '}
          <Link href="/status" className="font-medium underline underline-offset-2">System health</Link> shows when it reports in again.
        </p>
      </div>
    </div>
  );
}

/** True for an item that is in progress while the worker is not running: it waits for the worker. */
export function useWaitingForWorker(inProgress: boolean): boolean {
  return useWorkerStopped() !== null && inProgress;
}

/** The status label of an in-progress item, with "waiting for the worker" while the worker is not running. */
export function waitingLabel(label: string, waiting: boolean): string {
  return waiting ? `${label.replace(/(…|\.\.\.)$/, '')}: waiting for the worker` : label;
}

/** A status badge's status, in the warning tone and saying it waits, while the worker is not running. */
export function waitingStatus<T extends { label: string; tone: string }>(status: T, waiting: boolean): T {
  return waiting ? { ...status, label: waitingLabel(status.label, true), tone: 'warning' } : status;
}

/**
 * The spinner and text of a step the worker carries out (a preview, an import, a deletion). While
 * the worker is not running the spinner stops, the text says it waits for the worker, and a line
 * under it says how to start the worker. Render it inside the step's own row.
 */
export function WorkerProgress({ label, iconClassName = 'size-4 text-primary' }: { label: string; iconClassName?: string }) {
  const waiting = useWaitingForWorker(true);
  return (
    <>
      {waiting
        ? <Hourglass className={`${iconClassName.replace(/\btext-\S+/g, '')} shrink-0 text-warning`} aria-hidden="true" />
        : <LoaderCircle className={`${iconClassName} shrink-0 animate-spin`} aria-hidden="true" />}
      <span>{waitingLabel(label, waiting)}</span>
    </>
  );
}

/** `WorkerWaitNote` while the worker is not running and `inProgress`; nothing otherwise. */
export function WorkerWaitNoteWhenStopped({ inProgress = true, className }: { inProgress?: boolean; className?: string }) {
  return useWaitingForWorker(inProgress) ? <WorkerWaitNote className={className} /> : null;
}

/** One line under an in-progress item while the worker is not running. */
export function WorkerWaitNote({ className }: { className?: string }) {
  return (
    <p className={className ?? 'text-xs text-muted-foreground'}>
      Waiting for the worker. It is not running, so this stays here until you start it again with pnpm start.
    </p>
  );
}
