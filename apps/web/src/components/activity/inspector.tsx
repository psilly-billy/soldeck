'use client';

/**
 * The one inspector: a right-hand sheet for an Operation, a Deployment, or an activity entry,
 * opened from `?inspect=kind:id` (see `use-inspector.ts`). Every kind has the same layout, built
 * from `lib/inspector-model.ts`:
 *
 *   title → who and when → status badge → (failure cause and next step) → actions → related links
 *   → collapsed "Technical details" (ids, API detail, sanitized parameters, logs, stages).
 *
 * Data comes from the existing read routes, which apply the session, role and organization checks:
 * GET /api/operations/{id}, GET /api/deployments/{id}, GET /api/audit-log/{id}. Ids are validated
 * before any fetch, and a 400/404 shows the "not found" state.
 *
 * Actions keep their gates: confirming a protected Operation posts the typed environment name to
 * POST /api/operations/{id}/confirm (the server checks the role and the phrase). Deployment actions
 * (rollback, recovery) are supplied by the workspace through `renderDeploymentActions`, with the
 * role checks and typed confirmations they had in the Deployments tab.
 */
import { useCallback, useEffect, useId, useRef, useState, type FormEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { ArrowUpRight, ChevronRight, LoaderCircle, SearchX, ShieldAlert } from 'lucide-react';
import { useWaitingForWorker, waitingStatus, WorkerWaitNote } from '@/components/worker-status';
import { cn } from 'cn';
import type { AuditLogEntry, Deployment, OperationRecord } from '@soldeck/core';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive, SensitiveProjectText } from '@/components/sensitive';
import { StartedByText } from '@/components/started-by';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent, SheetDescription, SheetHeader, SheetTitle } from '@/components/ui/sheet';
import { activityEventFromEntries, missingTargetsFromKeys, removedSuffix, type ActivityEvent } from '@/lib/activity';
import { auditActionLabel, auditOutcomeLabel } from '@/lib/audit-labels';
import { ApiError, errorMessage, fetchJson, isAbortError, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import type { InspectKind, InspectRequest } from '@/lib/inspect-url';
import {
  activityView, deploymentView, inspectorLoadingTitle, inspectorNotFound, isDeploymentInFlight, operationView,
  type DeploymentViewContext, type InspectorLink, type InspectorView,
} from '@/lib/inspector-model';
import { DeploymentDiagnosticsPanel } from '@/components/workspace/deployment-diagnostics';
import { ErrorText, LiveItemDetail } from '@/components/workspace/live-activity';
import { ProgressSteps } from '@/components/workspace/progress-steps';
import type { LiveItem } from '@/components/workspace/model';
import { CodeBlock, DiffChips, InlineAlert, StatusBadge } from '@/components/workspace/primitives';
import type { ActivityTimelineEvent } from './activity-timeline';
import type { InspectHint } from './use-inspector';
import { ACTIVE_OPERATION_STATES } from '@/lib/active-states';
import { GoogleAccountNote, useConsoleHref } from '@/components/google-account';
import { isAccountPage } from '../../../../../packages/core/src/google-console-links';

const OPERATION_POLL_MS = 3000;
const DEPLOYMENT_POLL_MS = 5000;

export function isOperationActive(operation: Pick<OperationRecord, 'status'>): boolean {
  return ACTIVE_OPERATION_STATES.has(operation.status);
}

/** 400 and 404 mean the id is wrong or not visible to this organization. */
function isNotFound(error: unknown): boolean {
  return error instanceof ApiError && (error.status === 404 || error.status === 400);
}

interface Loaded<T> {
  record: T | null;
  notFound: boolean;
  error: string;
  reload: () => void;
  setRecord: (record: T) => void;
}

/**
 * Loads `url` and, while `keepPolling(record)` is true, loads it again every `pollMs`.
 * `url` is null for an invalid id: nothing is fetched and the result is "not found".
 */
function useRecord<T>(url: string | null, pollMs: number, keepPolling: (record: T) => boolean, fallback: string): Loaded<T> {
  const [state, setState] = useState<{ url: string | null; record: T | null; notFound: boolean; error: string }>(
    { url, record: null, notFound: false, error: '' },
  );
  const [tick, setTick] = useState(0);
  const pollRef = useRef(keepPolling);
  pollRef.current = keepPolling;

  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async () => {
      let again = false;
      try {
        const record = await fetchJson<T>(url, { signal: controller.signal });
        if (controller.signal.aborted) return;
        setState({ url, record, notFound: false, error: '' });
        again = pollRef.current(record);
      } catch (failure) {
        if (controller.signal.aborted || isAbortError(failure)) return;
        setState(current => ({
          url,
          record: current.url === url ? current.record : null,
          notFound: isNotFound(failure),
          error: isNotFound(failure) ? '' : errorMessage(failure, fallback),
        }));
      }
      if (again && !controller.signal.aborted) timer = setTimeout(() => void load(), pollMs);
    };
    void load();
    return () => {
      controller.abort();
      clearTimeout(timer);
    };
  }, [fallback, pollMs, tick, url]);

  const reload = useCallback(() => setTick(value => value + 1), []);
  const setRecord = useCallback((record: T) => setState({ url, record, notFound: false, error: '' }), [url]);
  const current = state.url === url ? state : { record: null, notFound: false, error: '' };
  return { record: url ? current.record : null, notFound: url ? current.notFound : true, error: url ? current.error : '', reload, setRecord };
}

/* ------------------------------------------------------------------ */
/* Layout                                                              */
/* ------------------------------------------------------------------ */

const LINK = 'rounded text-foreground underline decoration-foreground/30 underline-offset-2 transition-colors hover:decoration-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring';

function SectionLabel({ children }: { children: ReactNode }) {
  return <h3 className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{children}</h3>;
}

function ActionLink({ link, className, projectId }: { link: InspectorLink; className?: string; projectId?: string | null }) {
  const consoleHref = useConsoleHref();
  const label = <SensitiveProjectText text={link.label} projectId={projectId} interactive={false} />;
  if (link.removed) {
    // The page is gone: say so instead of linking to a 404.
    return (
      <span className={cn('inline-flex w-fit items-center gap-1 text-muted-foreground', className)} data-removed-link="">
        {label} {removedSuffix(link.removed)}
      </span>
    );
  }
  if (link.external) {
    return (
      <>
        <a href={consoleHref(link.href)} target="_blank" rel="noreferrer" className={cn(LINK, 'inline-flex w-fit items-center gap-1', className)}>
          {label}<ArrowUpRight size={12} aria-hidden="true" />
        </a>
        {isAccountPage(link.href) && <GoogleAccountNote />}
      </>
    );
  }
  return (
    <Link href={link.href} className={cn(LINK, 'inline-flex w-fit items-center gap-1', className)}>
      {label}<ArrowUpRight size={12} aria-hidden="true" />
    </Link>
  );
}

/** Raw detail for people who need it. Collapsed by default. */
function TechnicalDetails({ view, stages, children, projectId }: {
  view: InspectorView; stages?: LiveItem['steps'] | null; children?: ReactNode; projectId?: string | null;
}) {
  const { facts, data, logs } = view.technical;
  return (
    <details className="group rounded-xl border border-border" data-testid="inspector-technical">
      <summary className="flex cursor-pointer list-none items-center gap-1.5 px-3.5 py-2.5 text-[13px] font-medium text-foreground [&::-webkit-details-marker]:hidden">
        <ChevronRight size={14} className="text-muted-foreground transition-transform group-open:rotate-90" aria-hidden="true" />
        Technical details
      </summary>
      <div className="grid gap-4 border-t border-border p-3.5">
        {stages && stages.length > 0 && (
          <div className="grid gap-1.5">
            <SectionLabel>Stages</SectionLabel>
            <ProgressSteps steps={stages} />
          </div>
        )}
        {facts.length > 0 && (
          <dl className="grid gap-1.5 text-xs">
            {facts.map(item => (
              <div key={item.label} className="grid gap-0.5 sm:grid-cols-[9rem_minmax(0,1fr)] sm:gap-3">
                <dt className="text-muted-foreground">{item.label}</dt>
                <dd className="min-w-0 whitespace-pre-wrap break-all font-mono text-foreground"><SensitiveProjectText text={item.value} projectId={projectId} /></dd>
              </div>
            ))}
          </dl>
        )}
        {data.map(item => (
          <div key={item.label} className="grid gap-1.5">
            <SectionLabel>{item.label}</SectionLabel>
            <CodeBlock text={JSON.stringify(item.value, null, 2)} label={item.label} className="max-h-72" />
          </div>
        ))}
        {logs.map(item => (
          <div key={item.label} className="grid gap-1.5">
            <SectionLabel>{item.label}</SectionLabel>
            <CodeBlock text={item.text} label={item.label} className="max-h-80" />
          </div>
        ))}
        {children}
      </div>
    </details>
  );
}

/** The shared layout. `actions` sit under the status; `technical` extends Technical details. */
export function InspectorBody({ view, notice, actions, technical, stages, projectId }: {
  view: InspectorView;
  /** The GCP project ID, hidden in link labels and facts under "Also hide project IDs". */
  projectId?: string | null;
  notice?: ReactNode;
  actions?: ReactNode;
  technical?: ReactNode;
  stages?: LiveItem['steps'] | null;
}) {
  // In progress means the worker carries it out: while the worker is not running, it says it waits.
  const waiting = useWaitingForWorker(view.status.tone === 'progress');
  return (
    <div className="grid gap-5 p-5 text-sm">
      <div className="grid gap-2">
        <div className="flex flex-wrap items-center gap-2">
          <StatusBadge status={waitingStatus(view.status, waiting)} className="[&_.animate-ping]:hidden" />
        </div>
        {waiting && <WorkerWaitNote />}
        {view.summary && <p className="text-[13px] leading-relaxed text-foreground">{view.summary}</p>}
        {view.nextAction && <ActionLink link={view.nextAction} projectId={projectId} className="text-[13px] font-medium" />}
      </div>

      {view.failure && (
        <section aria-label="What went wrong" className="grid gap-1.5 rounded-xl border border-destructive/30 bg-destructive/[0.06] p-3.5">
          <h3 className="text-[13px] font-semibold text-foreground">What went wrong</h3>
          <p className="text-[13px] leading-relaxed text-foreground">{view.failure.cause}</p>
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            <span className="font-medium text-foreground">Next step: </span>{view.failure.nextStep}
          </p>
          {view.failure.action && <ActionLink link={view.failure.action} projectId={projectId} className="text-[13px] font-medium" />}
        </section>
      )}

      {notice}
      {actions}

      {view.links.length > 0 && (
        <div className="grid gap-1.5">
          <SectionLabel>Related</SectionLabel>
          <ul className="grid gap-1 text-[13px]">
            {view.links.map(link => (
              <li key={`${link.href}-${link.label}-${link.removed ?? ''}`}><ActionLink link={link} projectId={projectId} /></li>
            ))}
          </ul>
        </div>
      )}

      <TechnicalDetails view={view} stages={stages} projectId={projectId}>{technical}</TechnicalDetails>
    </div>
  );
}

function Header({ view, fallbackTitle, placeholder = 'Loading details…' }: {
  view: InspectorView | null; fallbackTitle: string;
  /** Shown under the title while there is no record: loading by default, or why there is none. */
  placeholder?: string;
}) {
  return (
    <SheetHeader className="gap-1.5 border-b border-border p-5 pr-14">
      <SheetTitle className="break-words font-semibold tracking-tight">{view?.title ?? fallbackTitle}</SheetTitle>
      <SheetDescription className="flex flex-wrap items-center gap-x-1.5 text-[13px]">
        {view ? (
          <>
            {view.startedBy ? <StartedByText startedBy={view.startedBy} className="break-all" />
              : view.actor
                ? view.actor.includes('@')
                  ? <Sensitive value={view.actor} what="email address" className="break-all" />
                  : <span className="break-all">{view.actor}</span>
                : <span>Started</span>}
            {view.occurredAt && (
              <>
                <span aria-hidden="true">·</span>
                <RelativeTime value={view.occurredAt} mode="stamp" />
              </>
            )}
          </>
        ) : placeholder}
      </SheetDescription>
    </SheetHeader>
  );
}

function NotFound({ kind }: { kind: InspectKind | null }) {
  const text = inspectorNotFound(kind);
  return (
    <div role="status" data-testid="inspector-not-found" className="grid justify-items-start gap-2 p-5 text-sm">
      <SearchX size={18} className="text-muted-foreground" aria-hidden="true" />
      <p className="font-medium text-foreground">{text.title}</p>
      <p className="text-[13px] text-muted-foreground">{text.description}</p>
    </div>
  );
}

function LoadFailure({ message, onRetry }: { message: string; onRetry: () => void }) {
  return (
    <div className="p-5">
      <InlineAlert title="Could not load the details">
        {message}{' '}
        <Button type="button" variant="link" size="xs" className="h-auto px-0" onClick={onRetry}>Retry</Button>
      </InlineAlert>
    </div>
  );
}

function Loading() {
  return (
    <p role="status" className="flex items-center gap-2 p-5 text-xs text-muted-foreground">
      <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />Loading details…
    </p>
  );
}

/* ------------------------------------------------------------------ */
/* Operation                                                           */
/* ------------------------------------------------------------------ */

function confirmationPhrase(operation: OperationRecord): string {
  return typeof operation.parameters.confirmationEnvironmentName === 'string'
    ? operation.parameters.confirmationEnvironmentName
    : operation.targetEnvironmentName ?? '';
}

/** Typed confirmation of a protected Operation. The server checks the phrase. */
function ConfirmOperationForm({ operation, onConfirmed }: {
  operation: OperationRecord; onConfirmed: (operation: OperationRecord) => void;
}) {
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const inputId = useId();
  const phrase = confirmationPhrase(operation);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending) return;
    setPending(true);
    setError('');
    try {
      const confirmed = await sendWithOverrides<OperationRecord>(
        `/api/operations/${encodeURIComponent(operation.id)}/confirm`,
        { confirmationText: text },
      );
      setText('');
      onConfirmed(confirmed);
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not confirm the Operation. Try again.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <form onSubmit={submit} className="grid gap-3 rounded-xl border border-warning/30 bg-warning/[0.07] p-3.5">
      <p className="flex items-start gap-2 text-[13px] leading-relaxed text-foreground">
        <ShieldAlert size={15} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
        <span>
          Protected Environment confirmation required. Type <strong>{phrase || 'the Environment name'}</strong> to proceed.
        </span>
      </p>
      <label htmlFor={inputId} className="sr-only">Environment name</label>
      <div className="flex flex-wrap items-center gap-2">
        <Input
          id={inputId}
          value={text}
          onChange={event => setText(event.target.value)}
          placeholder={phrase || 'Environment name'}
          autoComplete="off"
          spellCheck={false}
          required
          disabled={pending}
          className="min-w-0 flex-1 basis-40 bg-card font-mono md:text-[13px]"
        />
        <Button type="submit" disabled={pending || !text}>
          {pending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
          Confirm Protected Operation
        </Button>
      </div>
      {error && <InlineAlert>{error}</InlineAlert>}
    </form>
  );
}

function OperationContent({ id, valid, hint, projectId, onChanged }: {
  id: string; valid: boolean; hint: InspectHint; projectId?: string | null; onChanged?: () => void;
}) {
  const url = valid ? `/api/operations/${encodeURIComponent(id)}` : null;
  const loaded = useRecord<OperationRecord>(url, OPERATION_POLL_MS, isOperationActive, 'Could not load this Operation.');
  const operation = loaded.record ?? (hint.operation?.id === id ? hint.operation : null);
  const fallbackTitle = hint.event ? `${hint.event.title}${hint.event.subject ? ` ${hint.event.subject}` : ''}` : inspectorLoadingTitle('operation');
  if (loaded.notFound) return <><Header view={null} fallbackTitle={fallbackTitle} placeholder="Nothing to show" /><NotFound kind="operation" /></>;
  if (!operation) {
    return (
      <>
        <Header view={null} fallbackTitle={fallbackTitle} />
        {loaded.error ? <LoadFailure message={loaded.error} onRetry={loaded.reload} /> : <Loading />}
      </>
    );
  }
  const view = operationView(operation, {
    actor: hint.event?.actor || null, startedBy: hint.event?.startedBy, projectId: projectId ?? hint.event?.project?.projectId,
    removedTargets: hint.event?.removedTargets,
  });
  const cleanup = operation.transferIamCleanup;
  return (
    <>
      <Header view={view} fallbackTitle={fallbackTitle} />
      {loaded.error && <div className="px-5 pt-4"><InlineAlert>{loaded.error}</InlineAlert></div>}
      <InspectorBody
        view={view}
        projectId={projectId ?? hint.event?.project?.projectId}
        notice={cleanup && (cleanup.status === 'pending' || cleanup.status === 'failed') ? (
          <div role="status" className="rounded-xl border border-warning/30 bg-warning/[0.07] p-3 text-xs text-foreground">
            <p className="font-medium">
              {cleanup.status === 'failed'
                ? 'Soldeck could not remove the temporary Cloud Storage access it granted for this operation.'
                : 'Soldeck is still removing the temporary Cloud Storage access it granted for this operation.'}
            </p>
            <p className="mt-1 text-muted-foreground">
              {cleanup.warning ?? `${cleanup.pendingGrantCount} temporary grant(s) remaining.`}
            </p>
            {cleanup.nextAttemptAt && (
              <p className="mt-1 text-muted-foreground">
                Next attempt: <RelativeTime value={cleanup.nextAttemptAt} mode="stamp" />
              </p>
            )}
          </div>
        ) : null}
        actions={operation.status === 'awaiting_confirmation' ? (
          <div className="grid gap-3">
            {operation.previewSummary && (
              <div className="grid gap-1.5">
                <SectionLabel>What will change</SectionLabel>
                <CodeBlock text={operation.previewSummary} label="Impact preview" className="max-h-60" />
              </div>
            )}
            <ConfirmOperationForm
              operation={operation}
              onConfirmed={next => {
                loaded.setRecord(next);
                loaded.reload();
                onChanged?.();
              }}
            />
          </div>
        ) : null}
      />
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Deployment                                                          */
/* ------------------------------------------------------------------ */

export interface DeploymentInspectContext {
  /** Name and kind of the Service or Job, the removed/superseded flags, scope names. */
  view?: (deployment: Deployment) => DeploymentViewContext;
  /** The live record the workspace tracks for an in-flight Deployment, for its stages. */
  live?: (deploymentId: string) => LiveItem | undefined;
  /** Rollback and recovery controls, with their role checks. Only the workspace supplies them. */
  renderActions?: (deployment: Deployment) => ReactNode;
}

function DeploymentContent({ id, valid, hint, context }: {
  id: string; valid: boolean; hint: InspectHint; context?: DeploymentInspectContext;
}) {
  const url = valid ? `/api/deployments/${encodeURIComponent(id)}` : null;
  const loaded = useRecord<Deployment>(url, DEPLOYMENT_POLL_MS, isDeploymentInFlight, 'Could not load this Deployment.');
  const deployment = loaded.record;
  const fallbackTitle = hint.event ? `${hint.event.title}${hint.event.subject ? ` ${hint.event.subject}` : ''}` : inspectorLoadingTitle('deployment');
  if (loaded.notFound) return <><Header view={null} fallbackTitle={fallbackTitle} placeholder="Nothing to show" /><NotFound kind="deployment" /></>;
  if (!deployment) {
    return (
      <>
        <Header view={null} fallbackTitle={fallbackTitle} />
        {loaded.error ? <LoadFailure message={loaded.error} onRetry={loaded.reload} /> : <Loading />}
      </>
    );
  }
  const viewContext: DeploymentViewContext = {
    ...(hint.event?.subject ? { resource: { name: hint.event.subject, kind: null } } : {}),
    ...(hint.event?.project ? { cloudTargetId: hint.event.project.cloudTargetId, projectId: hint.event.project.projectId } : {}),
    ...(hint.event?.environment?.name ? { environmentName: hint.event.environment.name } : {}),
    ...(hint.event?.removedTargets ? { removedTargets: hint.event.removedTargets } : {}),
    ...context?.view?.(deployment),
  };
  const view = deploymentView(deployment, viewContext);
  const live = context?.live?.(deployment.id) ?? (hint.event?.live?.source === 'deployment' ? hint.event.live : undefined);
  return (
    <>
      <Header view={view} fallbackTitle={fallbackTitle} />
      {loaded.error && <div className="px-5 pt-4"><InlineAlert>{loaded.error}</InlineAlert></div>}
      <InspectorBody
        view={view}
        projectId={hint.event?.project?.projectId}
        stages={live?.steps}
        actions={context?.renderActions?.(deployment)}
        technical={<DeploymentDiagnosticsPanel deploymentId={deployment.id} />}
      />
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Activity entry                                                      */
/* ------------------------------------------------------------------ */

function EntryList({ entries, selectedId, onSelect }: {
  entries: readonly AuditLogEntry[]; selectedId: string | null; onSelect: (id: string) => void;
}) {
  if (entries.length < 2) return null;
  return (
    <div className="grid gap-1.5">
      <SectionLabel>Log entries ({entries.length})</SectionLabel>
      <ol className="grid gap-0.5">
        {entries.map(item => (
          <li key={item.id}>
            <button
              type="button"
              aria-pressed={item.id === selectedId}
              onClick={() => onSelect(item.id)}
              className={cn(
                'flex w-full items-center gap-2 rounded-lg px-2 py-1.5 text-left text-xs transition-colors hover:bg-muted/50',
                'focus-visible:outline-2 focus-visible:outline-ring',
                item.id === selectedId && 'bg-muted/60',
              )}
            >
              <span className="min-w-0 flex-1 truncate text-foreground">{auditActionLabel(item.action)}</span>
              <span className="shrink-0 text-muted-foreground">{auditOutcomeLabel(item.outcome)}</span>
              <RelativeTime value={item.occurredAt} mode="stamp" className="shrink-0 text-muted-foreground" />
            </button>
          </li>
        ))}
      </ol>
    </div>
  );
}

function LiveSummary({ live }: { live: LiveItem }) {
  return (
    <div className="grid gap-3">
      <DiffChips diff={live.diff} />
      {live.errorMessage && live.phase !== 'failed' && (
        <InlineAlert><ErrorText text={live.errorMessage} lines={4} /></InlineAlert>
      )}
      <LiveItemDetail item={live} />
    </div>
  );
}

function ActivityContent({ id, valid, local, hint, mapEvent }: {
  id: string; valid: boolean; local: boolean; hint: InspectHint; mapEvent?: (event: ActivityEvent) => ActivityEvent;
}) {
  const hintEvent: ActivityTimelineEvent | null = hint.event && (local || hint.event.entries.some(entry => entry.id === id))
    ? hint.event
    : null;
  const [selectedId, setSelectedId] = useState<string | null>(local ? hintEvent?.entries[0]?.id ?? null : id);
  const entryId = selectedId ?? (local ? null : id);
  const url = entryId && (local || valid) ? `/api/audit-log/${encodeURIComponent(entryId)}` : null;
  const loaded = useRecord<AuditLogEntry>(url, 0, () => false, 'Could not load this log entry.');
  const fallbackTitle = hintEvent ? `${hintEvent.title}${hintEvent.subject ? ` ${hintEvent.subject}` : ''}` : inspectorLoadingTitle('activity');

  if (!local && !valid) return <><Header view={null} fallbackTitle={fallbackTitle} placeholder="Nothing to show" /><NotFound kind="activity" /></>;
  if (!local && loaded.notFound && entryId === id) return <><Header view={null} fallbackTitle={fallbackTitle} placeholder="Nothing to show" /><NotFound kind="activity" /></>;

  const fresh = loaded.record;
  // An entry opened from a link carries the targets the server found gone (`removedTargets`).
  const freshMissing = fresh ? missingTargetsFromKeys((fresh as AuditLogEntry & { removedTargets?: string[] }).removedTargets) : null;
  const baseEvent: ActivityEvent | null = hintEvent ?? (fresh && !local ? activityEventFromEntries([fresh], { missing: freshMissing }) : null);
  if (!baseEvent) {
    return (
      <>
        <Header view={null} fallbackTitle={fallbackTitle} />
        {loaded.error ? <LoadFailure message={loaded.error} onRetry={loaded.reload} /> : <Loading />}
      </>
    );
  }
  const event = mapEvent ? mapEvent(baseEvent) : baseEvent;
  const shownEntry = fresh ?? event.entries.find(entry => entry.id === entryId) ?? event.entries[0] ?? null;
  const view = activityView(event, shownEntry);
  const live = hintEvent?.live;
  return (
    <>
      <Header view={view} fallbackTitle={fallbackTitle} />
      {loaded.error && <div className="px-5 pt-4"><InlineAlert>{loaded.error}</InlineAlert></div>}
      <InspectorBody
        view={view}
        projectId={event.project?.projectId}
        stages={live?.steps}
        notice={live ? <LiveSummary live={live} /> : null}
        technical={(
          <>
            <EntryList entries={event.entries} selectedId={shownEntry?.id ?? null} onSelect={setSelectedId} />
            {event.entries.length === 0 && (
              <p className="text-xs text-muted-foreground">No log entry has been recorded for this yet.</p>
            )}
            {shownEntry && (
              <p className="text-[11px] text-muted-foreground">
                Log entry #{shownEntry.id}. Log entries are append-only and cannot be edited or deleted.
              </p>
            )}
          </>
        )}
      />
    </>
  );
}

/* ------------------------------------------------------------------ */
/* Sheet                                                               */
/* ------------------------------------------------------------------ */

export interface InspectorSheetProps {
  /** What to show; the sheet is open while this is set. */
  request: InspectRequest | null;
  hint?: InspectHint;
  /** True for an event shown from memory (it has no audit entry, so no URL). */
  local?: boolean;
  onClose: () => void;
  /** Called after an action changed the record, for example a confirmed Operation. */
  onChanged?: () => void;
  /** GCP project ID, for console links in next steps. */
  projectId?: string | null;
  deployment?: DeploymentInspectContext;
  /** Rewrites activity links for the page, for example to keep the visitor's environment. */
  mapEvent?: (event: ActivityEvent) => ActivityEvent;
}

/** The one inspector side sheet. */
export function InspectorSheet({
  request, hint = {}, local = false, onClose, onChanged, projectId, deployment, mapEvent,
}: InspectorSheetProps) {
  const key = request ? `${request.kind ?? 'unknown'}:${request.id}` : 'closed';
  return (
    <Sheet open={request !== null} onOpenChange={open => { if (!open) onClose(); }}>
      <SheetContent
        data-testid="inspector"
        className="gap-0 overflow-y-auto data-[side=right]:w-full data-[side=right]:sm:max-w-xl"
      >
        {request && (
          request.kind === 'operation' ? (
            <OperationContent key={key} id={request.id} valid={request.valid} hint={hint} projectId={projectId} onChanged={onChanged} />
          ) : request.kind === 'deployment' ? (
            <DeploymentContent key={key} id={request.id} valid={request.valid} hint={hint} context={deployment} />
          ) : request.kind === 'activity' ? (
            <ActivityContent key={key} id={request.id} valid={request.valid} local={local} hint={hint} mapEvent={mapEvent} />
          ) : (
            <><Header view={null} fallbackTitle="Details" placeholder="Nothing to show" /><NotFound kind={null} /></>
          )
        )}
      </SheetContent>
    </Sheet>
  );
}
