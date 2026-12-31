'use client';

/**
 * Workspace-wide surfaces for everything that progresses over time.
 *
 * `LiveActivityBar` sits above the tabs and shows in-flight work, approvals, and
 * recent failures no matter which tab is open. Its "View all activity" and row
 * links switch to the Activity tab, which holds the full history. It reads the
 * shared poll loop in `WorkspaceProvider`; nothing here fetches on its own.
 *
 * The list row and the small controls are exported so the Activity and Deployments tabs, the
 * Danger Zone, and the Inspector render progress the same way. The stepper is in
 * `progress-steps.tsx` and the typed approval in `live-confirmation-form.tsx`.
 */
import {
  useEffect, useId, useRef, useState, type ComponentType, type ReactNode,
} from 'react';
import {
  ArrowRight, ChevronDown, Layers, RefreshCw, Rocket,
  ScanSearch, SquareTerminal, Timer, Trash2, TriangleAlert, X, type LucideProps,
} from 'lucide-react';
import Link from 'next/link';
import { cn } from 'cn';
import { serviceExposure, type ManagedResource } from '@soldeck/core';
import { ElapsedTime, RelativeTime, useNow } from '@/components/relative-time';
import { useProjectAccess } from '@/components/project-access';
import { useWaitingForWorker, waitingLabel, WorkerWaitNote } from '@/components/worker-status';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { plainMessage } from '@/lib/plain-messages';
import { parseTimestamp } from '@/lib/time';
import { workspaceHref } from '@/lib/workspace-urls';
import {
  isLiveActive, isManageableKind, planResourceLines, RESOURCE_KINDS,
  type LiveItem, type LiveSource, type WorkspaceResource,
} from './model';
import { CodeBlock, DiffChips, InlineAlert, StatusDot, StatusPill, TEXT_TONE } from './primitives';
import { UPDATE_PERMISSION, gateOptional } from './resource-permissions';
import { StructuralRecoveryControls } from './structural-recovery-controls';
import { ConfirmationForm } from './live-confirmation-form';
import { ProgressSteps } from './progress-steps';
import { useWorkspace } from './workspace-context';
import { useShownInFull } from './shown-in-full';

/** A failure stays in the bar this long, unless the operator dismisses it first. */
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const COMPACT_ROW_LIMIT = 3;
const FAILURE_CARD_LIMIT = 2;

const FOCUS_RING = 'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring';

/* ------------------------------------------------------------------ */
/* Small shared controls                                               */
/* ------------------------------------------------------------------ */

/** Text button with a chevron for showing and hiding a region. */
export function DisclosureButton({ open, onToggle, controls, children, className }: {
  open: boolean; onToggle: () => void; controls?: string; children: ReactNode; className?: string;
}) {
  return (
    <button
      type="button"
      aria-expanded={open}
      aria-controls={open ? controls : undefined}
      onClick={onToggle}
      className={cn(
        'inline-flex h-6 shrink-0 items-center gap-1 rounded-lg px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
        FOCUS_RING, className,
      )}
    >
      {children}
      <ChevronDown size={13} className={cn('transition-transform duration-150', open && 'rotate-180')} aria-hidden="true" />
    </button>
  );
}

export interface FilterOption<T extends string> {
  value: T;
  label: string;
  count?: number;
}

/** Segmented filter chips with optional counts. Matches the resource list toolbar. */
export function FilterChips<T extends string>({ label, options, value, onChange, className }: {
  label: string; options: readonly FilterOption<T>[]; value: T; onChange: (value: T) => void; className?: string;
}) {
  return (
    <div
      role="group"
      aria-label={label}
      className={cn('inline-flex max-w-full items-center gap-0.5 overflow-x-auto rounded-xl border border-border bg-muted/60 p-0.5', className)}
    >
      {options.map(option => {
        const selected = option.value === value;
        return (
          <button
            key={option.value}
            type="button"
            aria-pressed={selected}
            onClick={() => onChange(option.value)}
            className={cn(
              'inline-flex h-6 shrink-0 items-center gap-1.5 whitespace-nowrap rounded-lg px-2.5 text-xs font-medium transition-colors',
              FOCUS_RING,
              selected ? 'bg-card text-foreground shadow-sm ring-1 ring-border' : 'text-muted-foreground hover:text-foreground',
            )}
          >
            {option.label}
            {typeof option.count === 'number' && (
              <span className={cn('font-mono text-[11px] tabular-nums', selected ? 'text-muted-foreground' : 'text-muted-foreground/70')}>
                {option.count}
              </span>
            )}
          </button>
        );
      })}
    </div>
  );
}

/** Monospace error text that clamps long diagnostics behind an expand control. */
export function ErrorText({ text: raw, lines = 3, className }: { text: string; lines?: 2 | 3 | 4; className?: string }) {
  const [expanded, setExpanded] = useState(false);
  // Stored messages may still use engine words; show them in plain language (see plain-messages).
  const text = plainMessage(raw);
  const long = text.length > lines * 90 || text.split('\n').length > lines;
  const clamp = lines === 2 ? 'line-clamp-2' : lines === 3 ? 'line-clamp-3' : 'line-clamp-4';
  return (
    <div className={cn('min-w-0', className)}>
      <p className={cn('whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground/85', long && !expanded && clamp)}>
        {text}
      </p>
      {long && (
        <DisclosureButton open={expanded} onToggle={() => setExpanded(value => !value)} className="-ml-1.5 mt-1">
          {expanded ? 'Show less' : 'Show full error'}
        </DisclosureButton>
      )}
    </div>
  );
}

/**
 * What broke when a change stopped and needs a decision, in plain words. The provider's own
 * error stays one click away ("Show full error"); nothing engine-specific is in the default view.
 */
export function RecoveryExplanation({ item, className }: { item: LiveItem; className?: string }) {
  const [expanded, setExpanded] = useState(false);
  const errorId = useId();
  const recovery = item.recovery;
  if (!recovery) {
    return item.errorMessage ? (
      <InlineAlert tone="warning" className={className}>
        <ErrorText text={item.errorMessage} lines={4} />
      </InlineAlert>
    ) : null;
  }
  return (
    <InlineAlert tone="warning" title="This change stopped and needs your decision" className={className}>
      <p>{recovery.headline}</p>
      <p className="mt-1">{recovery.changed}</p>
      {recovery.fullError && (
        <>
          <DisclosureButton open={expanded} onToggle={() => setExpanded(value => !value)} controls={errorId} className="-ml-1.5 mt-1">
            {expanded ? 'Hide full error' : 'Show full error'}
          </DisclosureButton>
          {expanded && (
            <p id={errorId} className="mt-1 whitespace-pre-wrap break-words font-mono text-xs leading-relaxed text-foreground/85">
              {recovery.fullError}
            </p>
          )}
        </>
      )}
    </InlineAlert>
  );
}

const GROUPS = [['Create', 'Creates'], ['Update', 'Changes'], ['Replace', 'Replaces'], ['Delete', 'Deletes']] as const;
const REACH = { public: 'anyone, no sign-in needed', authenticated: 'sign-in required' } as const;
const COST_HEADING = 'Approximate monthly cost:';
const COST_TOTAL = 'Fixed charges of all resources in this environment:';

export interface ChangeSummary {
  groups: { label: string; destroys: boolean; names: string[] }[];
  /** Services the change creates or changes that the internet can reach, and who may call them. */
  reachable: { name: string; who: string }[];
  /** The preview's own cost lines, word for word: the total first, then each resource. */
  cost: { total: string | null; lines: string[] } | null;
}

/**
 * What a waiting change does, from its preview and the services' settings: what it creates,
 * changes and deletes, which services the internet can reach, and its monthly cost. The cost lines
 * are the preview's own sentences, moved up so they are never below the fold.
 */
export function summarizeChange(plan: string, managed: readonly ManagedResource[]): ChangeSummary | null {
  const lines = planResourceLines(plan);
  const groups = GROUPS.map(([verb, label]) => ({
    label, destroys: verb === 'Delete', names: lines.filter(line => line.verb === verb).map(line => line.label),
  })).filter(group => group.names.length > 0);
  const services = new Set(lines.filter(line => line.verb !== 'Delete').flatMap(line =>
    /^(?:Service|Public access \(.*\) for Service) (\S+)$/.exec(line.label)?.[1] ?? []));
  const reachable = [...services].flatMap(name => {
    const spec = managed.find(resource => resource.resourceType === 'service' && resource.name === name)?.spec;
    const exposure = serviceExposure(spec);
    return exposure === 'public' || exposure === 'authenticated' ? [{ name, who: REACH[exposure] }] : [];
  });
  const text = plan.split('\n');
  const start = text.findIndex(line => line.trim() === COST_HEADING);
  let cost: ChangeSummary['cost'] = null;
  if (start >= 0) {
    const section: string[] = [];
    for (const line of text.slice(start + 1)) {
      if (!/^\s+\S/.test(line)) break;
      section.push(line.trim());
    }
    const total = section.find(line => line.startsWith(COST_TOTAL)) ?? null;
    // The price source note stays in the full preview below.
    cost = { total, lines: section.filter(line => line !== total && !line.startsWith('Approximate, from')) };
  }
  if (groups.length === 0 && !cost) return null;
  return { groups, reachable, cost };
}

/** The caption style of the summary heading and of the preview label below it. */
const DETAIL_CAPTION = 'text-[11px] font-medium uppercase tracking-wide text-muted-foreground';

function ChangeSummaryBlock({ summary }: { summary: ChangeSummary }) {
  const headingId = useId();
  return (
    <section aria-labelledby={headingId} className="grid min-w-0 gap-1.5">
      <h3 id={headingId} className={DETAIL_CAPTION}>What this change does</h3>
      <div className="grid gap-1.5 rounded-xl border border-border bg-card p-3 text-[13px] leading-relaxed">
        {summary.groups.map(group => (
          <p key={group.label} className="min-w-0 break-words text-foreground/85">
            <span className={cn('font-medium', group.destroys ? 'text-destructive' : 'text-foreground')}>
              {group.label} {group.names.length}:
            </span>{' '}
            {group.names.join(', ')}
          </p>
        ))}
        {summary.reachable.length > 0 && (
          <p className="min-w-0 break-words text-foreground/85">
            <span className="font-medium text-foreground">Reachable from the internet:</span>{' '}
            {summary.reachable.map(service => `${service.name} (${service.who})`).join(', ')}
          </p>
        )}
        {summary.cost && (
          <div className="min-w-0 break-words text-foreground/85">
            <p className="font-medium text-foreground">Approximate monthly cost</p>
            {summary.cost.total && <p className="font-medium text-foreground">{summary.cost.total}</p>}
            {summary.cost.lines.length > 0 && (
              <ul className="mt-0.5 grid gap-0.5 text-xs text-muted-foreground">
                {summary.cost.lines.map(line => <li key={line}>{line}</li>)}
              </ul>
            )}
          </div>
        )}
      </div>
    </section>
  );
}

/**
 * Caption plus the plan, destroy preview, or logs attached to an item. While a change waits for
 * approval, a plain summary leads and the preview is shown in full: nothing is below a scroll edge.
 */
export function LiveItemDetail({ item, id, className, managed = [] }: {
  item: LiveItem; id?: string; className?: string;
  /** The environment's resources, to say who can reach a service the change creates or changes. */
  managed?: readonly ManagedResource[];
}) {
  if (!item.detail) return null;
  const label = item.detailLabel ?? 'Details';
  const approving = item.confirmation !== null;
  const summary = item.source === 'change' && item.confirmation?.approval?.step === 'change'
    ? summarizeChange(item.detail, managed) : null;
  return (
    <div id={id} className={cn('grid min-w-0 gap-1.5', className)}>
      {summary && <ChangeSummaryBlock summary={summary} />}
      <p className={cn(DETAIL_CAPTION, summary && 'mt-1.5')}>{label}</p>
      <CodeBlock
        text={item.detail}
        label={`${label} for ${item.title}`}
        diff={item.source === 'change' || item.source === 'teardown'}
        className={approving ? 'max-h-none' : 'max-h-60'}
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Item identity                                                       */
/* ------------------------------------------------------------------ */

const SOURCE: Record<LiveSource, { label: string; icon: ComponentType<LucideProps> }> = {
  change: { label: 'Structural change', icon: Layers },
  ownership: { label: 'Ownership', icon: Layers },
  deployment: { label: 'Deployment', icon: Rocket },
  operation: { label: 'Operation', icon: SquareTerminal },
  teardown: { label: 'Teardown', icon: Trash2 },
  audit: { label: 'Audit', icon: ScanSearch },
  sync: { label: 'Sync', icon: RefreshCw },
};

function settledAt(item: LiveItem): string {
  return item.completedAt ?? item.startedAt;
}

function Elapsed({ item, className }: { item: LiveItem; className?: string }) {
  return (
    <span className={cn('inline-flex shrink-0 items-center gap-1 text-xs text-muted-foreground', className)}>
      <Timer size={12} aria-hidden="true" />
      <span className="sr-only">{isLiveActive(item) ? 'Elapsed' : 'Took'}</span>
      <ElapsedTime since={item.startedAt} until={isLiveActive(item) ? undefined : settledAt(item)} />
    </span>
  );
}

/* ------------------------------------------------------------------ */
/* List row                                                            */
/* ------------------------------------------------------------------ */

/**
 * One `LiveItem` as an expandable row: tone dot, title, status, when it started,
 * and how long it took. Expands to the stepper, diff, error, detail, and the
 * confirmation form when the item is waiting for approval.
 */
export function LiveItemCard({ item, open, onToggle, focused = false }: {
  item: LiveItem; open: boolean; onToggle: () => void; focused?: boolean;
}) {
  const { changes, environment, refresh, managed } = useWorkspace();
  const panelId = useId();
  const row = useRef<HTMLLIElement>(null);
  const active = isLiveActive(item);
  const needsAttention = item.phase === 'needs_confirmation' || item.phase === 'recovery_required';
  const waiting = useWaitingForWorker(item.phase === 'active');
  const recoveryChange = item.source === 'change' && item.phase === 'recovery_required'
    ? changes.find(change => change.id === item.recordId && change.status === 'recovery_required')
    : undefined;

  useEffect(() => {
    if (focused) row.current?.scrollIntoView({ block: 'nearest' });
  }, [focused]);

  return (
    <li ref={row} className={cn(open && 'bg-muted/25')}>
      <button
        type="button"
        aria-expanded={open}
        aria-controls={open ? panelId : undefined}
        onClick={onToggle}
        className={cn(
          'flex w-full items-start gap-3 px-5 py-3 text-left transition-colors hover:bg-muted/40',
          'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
        )}
      >
        <StatusDot tone={item.tone} className="mt-1.5" />
        <span className="min-w-0 flex-1">
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 break-words text-[13px] font-medium leading-5 text-foreground">{item.title}</span>
            <StatusPill tone={waiting ? 'warning' : item.tone}>{waitingLabel(item.statusLabel, waiting)}</StatusPill>
          </span>
          <span className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            <span>{SOURCE[item.source].label}</span>
            <span aria-hidden="true" className="text-muted-foreground/50">·</span>
            <RelativeTime value={item.startedAt} prefix="Started" />
            <span aria-hidden="true" className="text-muted-foreground/50">·</span>
            <span>
              {needsAttention || waiting ? 'Waiting ' : active ? 'Running ' : 'Took '}
              <ElapsedTime since={item.startedAt} until={active ? undefined : settledAt(item)} />
            </span>
          </span>
        </span>
        <ChevronDown
          size={15}
          className={cn('mt-1 shrink-0 text-muted-foreground transition-transform duration-150', open && 'rotate-180')}
          aria-hidden="true"
        />
      </button>
      {open && (
        <div id={panelId} className="grid gap-3 px-5 pb-4 pl-10">
          <ProgressSteps steps={item.steps} attention={needsAttention} />
          <DiffChips diff={item.diff} />
          {item.note && <InlineAlert tone="info">{item.note}</InlineAlert>}
          {item.phase === 'recovery_required' ? <RecoveryExplanation item={item} /> : item.errorMessage && (
            <InlineAlert title={item.phase === 'failed' ? 'What went wrong' : undefined}>
              <ErrorText text={item.errorMessage} lines={4} />
            </InlineAlert>
          )}
          <LiveItemDetail item={item} managed={managed} />
          {item.confirmation && <ConfirmationForm item={item} />}
          {recoveryChange && (
            <StructuralRecoveryControls
              change={recoveryChange}
              environmentName={environment.name}
              protectionTier={environment.protectionTier}
              onRecovered={refresh}
            />
          )}
          {!item.detail && !item.errorMessage && !item.confirmation && !recoveryChange && !item.diff && (
            <p className="text-xs text-muted-foreground">
              {active ? 'No output yet. This updates as the work progresses.' : 'No further detail was recorded.'}
            </p>
          )}
        </div>
      )}
    </li>
  );
}

/* ------------------------------------------------------------------ */
/* Live activity bar                                                   */
/* ------------------------------------------------------------------ */

type FrameTone = 'progress' | 'attention' | 'destructive';

const FRAME: Record<FrameTone, { frame: string; tile: string }> = {
  progress: { frame: 'border-border', tile: 'border-primary/20 bg-primary/10 text-primary' },
  attention: { frame: 'border-warning/45 ring-3 ring-warning/10', tile: 'border-warning/30 bg-warning/10 text-warning' },
  destructive: { frame: 'border-destructive/40 ring-3 ring-destructive/10', tile: 'border-destructive/25 bg-destructive/10 text-destructive' },
};

function frameTone(item: LiveItem): FrameTone {
  if (item.phase === 'recovery_required') return 'attention';
  if (!item.confirmation) return 'progress';
  return item.confirmation.destructive ? 'destructive' : 'attention';
}

function ViewAllButton({ onClick, className }: { onClick: () => void; className?: string }) {
  return (
    <button
      type="button"
      onClick={onClick}
      className={cn(
        'inline-flex h-6 shrink-0 items-center gap-1 rounded-lg px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
        FOCUS_RING, className,
      )}
    >
      View all activity
      <ArrowRight size={12} aria-hidden="true" />
    </button>
  );
}

/** An item that waits for the person: an approval or a stopped change's recovery decision. */
function waitsForPerson(item: LiveItem): boolean {
  return item.phase === 'needs_confirmation' || item.phase === 'recovery_required';
}

/** The live item id an `openActivity` request points at, if any. */
export function activityFocusItemId(focus: { itemId?: string; operationId?: string } | null | undefined): string | null {
  return focus?.itemId ?? (focus?.operationId ? `operation:${focus.operationId}` : null);
}

function PrimaryCard({ item, onViewAll, summaryOnly = false, onReviewBelow }: {
  item: LiveItem;
  onViewAll: () => void;
  /** The page shows this item in full below; show its title and progress only. */
  summaryOnly?: boolean;
  onReviewBelow?: () => void;
}) {
  const { changes, environment, refresh, managed } = useWorkspace();
  const [toggled, setToggled] = useState<boolean | null>(null);
  const detailId = useId();
  const confirmation = summaryOnly ? null : item.confirmation;
  const recoveryChange = !summaryOnly && item.source === 'change' && item.phase === 'recovery_required'
    ? changes.find(change => change.id === item.recordId && change.status === 'recovery_required')
    : undefined;
  const needsAction = confirmation !== null || recoveryChange !== undefined;
  const waitsForYou = waitsForPerson(item);
  const waiting = useWaitingForWorker(item.phase === 'active');
  // Approvals and recovery items show details up front; routine progress keeps them one click away.
  const open = toggled ?? needsAction;
  const showDetail = !summaryOnly && open && !!item.detail;
  const Icon = SOURCE[item.source].icon;
  const tone = frameTone(item);

  return (
    <div>
      <div className="flex flex-wrap items-center gap-x-3 gap-y-2 px-4 pt-3 sm:px-5">
        <span className={cn('grid size-7 shrink-0 place-items-center rounded-lg border', FRAME[tone].tile)}>
          <Icon size={14} strokeWidth={1.9} aria-hidden="true" />
        </span>
        <div className="flex min-w-0 flex-1 basis-52 flex-wrap items-center gap-x-2.5 gap-y-1.5">
          <h2 className="min-w-0 break-words text-[13px] font-semibold leading-5 tracking-normal text-foreground">
            {item.title}
          </h2>
          <StatusPill tone={waiting ? 'warning' : item.tone}>{waitingLabel(item.statusLabel, waiting)}</StatusPill>
          <DiffChips diff={item.diff} />
        </div>
        <div className="flex flex-wrap items-center gap-x-1 gap-y-1">
          <Elapsed item={item} className="mr-1.5" />
          {summaryOnly && waitsForYou && onReviewBelow && (
            <Button type="button" size="sm" variant="outline" onClick={onReviewBelow}>Review below</Button>
          )}
          {!summaryOnly && item.detail && (
            <DisclosureButton open={open} onToggle={() => setToggled(!open)} controls={detailId}>
              Details
            </DisclosureButton>
          )}
          <ViewAllButton onClick={onViewAll} />
        </div>
      </div>

      {/* Indented to line up with the title on wider screens. */}
      <div className="px-4 pb-3.5 pt-3 sm:pl-[3.75rem] sm:pr-5">
        <ProgressSteps steps={item.steps} attention={needsAction || (summaryOnly && waitsForYou) || waiting} />
        {waiting && <WorkerWaitNote className="mt-2 text-xs text-muted-foreground" />}
        {item.note && <InlineAlert tone="info" className="mt-2.5">{item.note}</InlineAlert>}
      </div>

      {(showDetail || confirmation || recoveryChange) && (
        <div
          className={cn(
            'grid gap-4 border-t border-border px-4 py-4 sm:px-5',
            showDetail && confirmation && !recoveryChange && 'lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]',
          )}
        >
          {recoveryChange && <RecoveryExplanation item={item} />}
          {showDetail && <LiveItemDetail item={item} id={detailId} managed={managed} />}
          {confirmation && <ConfirmationForm item={item} />}
          {recoveryChange && (
            <StructuralRecoveryControls
              change={recoveryChange}
              environmentName={environment.name}
              protectionTier={environment.protectionTier}
              onRecovered={refresh}
            />
          )}
        </div>
      )}
    </div>
  );
}

function CompactRow({ item, onOpen }: { item: LiveItem; onOpen: () => void }) {
  const waiting = useWaitingForWorker(item.phase === 'active');
  const label = waitingLabel(item.statusLabel, waiting);
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${item.title}, ${label}. Open in Activity.`}
        className={cn(
          'flex w-full items-center gap-2.5 px-4 py-2 text-left transition-colors hover:bg-muted/40 sm:px-5',
          'focus-visible:outline-2 focus-visible:-outline-offset-2 focus-visible:outline-ring',
        )}
      >
        <StatusDot tone={item.tone} />
        <span className="min-w-0 truncate text-[13px] font-medium text-foreground">{item.title}</span>
        <ProgressSteps
          steps={item.steps}
          variant="segments"
          attention={item.phase === 'needs_confirmation' || item.phase === 'recovery_required' || waiting}
          className="hidden sm:inline-flex"
        />
        <span className={cn('shrink-0 text-xs font-medium', TEXT_TONE[waiting ? 'warning' : item.tone])}>{label}</span>
        <Elapsed item={item} className="ml-auto" />
      </button>
    </li>
  );
}

function FailureCard({ item, onDismiss, onEdit, editDisabledReason }: {
  item: LiveItem;
  onDismiss: () => void;
  onEdit?: () => void;
  editDisabledReason?: string | null;
}) {
  const [open, setOpen] = useState(false);
  const detailId = useId();
  const hasDetails = !!item.detail || item.steps.length > 0 || !!item.diff;

  return (
    <div className="overflow-hidden rounded-2xl border border-destructive/30 bg-[color-mix(in_oklch,var(--destructive)_5%,var(--card))]">
      <div className="flex items-start gap-3 px-4 py-3 sm:px-5">
        <span className="mt-px grid size-7 shrink-0 place-items-center rounded-lg border border-destructive/25 bg-destructive/10 text-destructive">
          <TriangleAlert size={14} aria-hidden="true" />
        </span>
        <div className="min-w-0 flex-1">
          <div className="flex flex-wrap items-center gap-x-3 gap-y-1">
            <h2 className="min-w-0 flex-1 basis-48 break-words text-[13px] font-semibold leading-5 tracking-normal text-foreground">
              {item.title} failed
              <span className="ml-2 font-normal text-muted-foreground">
                <RelativeTime value={settledAt(item)} className="text-xs" />
              </span>
            </h2>
            <div className="-ml-1.5 flex shrink-0 flex-wrap items-center gap-1 sm:-mr-1.5 sm:ml-0">
              {onEdit && (
                <GatedButton
                  type="button"
                  size="xs"
                  variant="outline"
                  reason={editDisabledReason}
                  onClick={onEdit}
                >
                  Edit and try again
                </GatedButton>
              )}
              {hasDetails && (
                <DisclosureButton open={open} onToggle={() => setOpen(value => !value)} controls={detailId}>
                  Details
                </DisclosureButton>
              )}
              <button
                type="button"
                onClick={onDismiss}
                className={cn(
                  'inline-flex h-6 shrink-0 items-center gap-1 rounded-lg px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
                  FOCUS_RING,
                )}
              >
                Dismiss
                <X size={12} aria-hidden="true" />
              </button>
            </div>
          </div>
          <ErrorText
            text={item.errorMessage || 'No error message was recorded. Check the details for the last step that ran.'}
            lines={2}
            className="mt-1"
          />
        </div>
      </div>
      {open && (
        <div id={detailId} className="grid gap-3 border-t border-destructive/20 px-4 py-3.5 sm:px-5">
          <ProgressSteps steps={item.steps} />
          <DiffChips diff={item.diff} />
          <LiveItemDetail item={item} />
        </div>
      )}
    </div>
  );
}

/** Condensed strip that takes over once the full bar has scrolled out of view. */
function StickyStrip({ item, failure, moreCount, onJump, onViewAll }: {
  item: LiveItem | undefined; failure: LiveItem | undefined; moreCount: number; onJump: () => void; onViewAll: () => void;
}) {
  const waiting = useWaitingForWorker(item?.phase === 'active');
  const subject = item ?? failure;
  if (!subject) return null;
  const tone = item ? frameTone(item) : 'destructive';
  const needsReview = Boolean(item?.confirmation || item?.phase === 'recovery_required');

  return (
    <div className="sticky top-2 z-20 h-0">
      <div
        className={cn(
          'absolute inset-x-0 top-0 flex items-center gap-2 rounded-2xl border bg-popover/95 py-1.5 pl-3.5 pr-2 shadow-lg backdrop-blur-sm duration-200 animate-in fade-in slide-in-from-top-2',
          tone === 'progress' ? 'border-border' : tone === 'attention' ? 'border-warning/45' : 'border-destructive/40',
        )}
      >
        <button
          type="button"
          onClick={onJump}
          aria-label={`${subject.title}, ${item ? waitingLabel(subject.statusLabel, waiting) : 'failed'}. Scroll to live activity.`}
          className={cn('flex h-7 min-w-0 flex-1 items-center gap-2.5 rounded-lg text-left', FOCUS_RING)}
        >
          <StatusDot tone={subject.tone} />
          <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
            {subject.title}{!item && ' failed'}
          </span>
          {item ? (
            <>
              <ProgressSteps steps={item.steps} variant="segments" attention={needsReview || waiting} className="hidden sm:inline-flex" />
              <span className={cn('shrink-0 text-xs font-medium', TEXT_TONE[waiting ? 'warning' : item.tone])}>{waitingLabel(item.statusLabel, waiting)}</span>
              <Elapsed item={item} className="hidden min-[420px]:inline-flex" />
            </>
          ) : (
            <RelativeTime value={settledAt(subject)} className="shrink-0 text-xs text-muted-foreground" />
          )}
          {moreCount > 0 && (
            <span className="hidden shrink-0 text-xs text-muted-foreground sm:inline">+{moreCount} more</span>
          )}
        </button>
        {needsReview ? (
          <Button type="button" size="sm" variant={tone === 'destructive' ? 'destructive' : 'default'} onClick={onJump}>
            Review
          </Button>
        ) : (
          <ViewAllButton onClick={onViewAll} className="hidden sm:inline-flex" />
        )}
      </div>
    </div>
  );
}

/**
 * Recent failed live items that have not been dismissed or superseded by a newer
 * run of the same work (either in flight or succeeded). For cost scans (`source: 'audit'`),
 * only the latest scan's outcome may drive the failure banner.
 */
export function recentLiveFailures(
  liveItems: readonly LiveItem[],
  now: number,
  dismissed: ReadonlySet<string> = new Set(),
  options: { auditing?: boolean } = {},
): LiveItem[] {
  if (!now || now <= 0) return [];
  const workKey = (item: LiveItem) => (item.source === 'audit' ? 'audit' : `${item.source}|${item.title}|${item.subject ?? ''}`);
  const startedAtMs = (item: LiveItem) => parseTimestamp(item.startedAt)?.getTime() ?? 0;
  const settledAtMs = (item: LiveItem) => parseTimestamp(settledAt(item))?.getTime();

  const newestByKey = new Map<string, { startedAt: number; latestNonFailureAt: number; newestId: string }>();
  for (const item of liveItems) {
    const key = workKey(item);
    const start = startedAtMs(item);
    const settle = settledAtMs(item) ?? start;
    const at = Math.max(start, settle);
    const existing = newestByKey.get(key);
    const isNonFailure = item.phase !== 'failed';
    if (!existing) {
      newestByKey.set(key, {
        startedAt: start,
        latestNonFailureAt: isNonFailure ? at : -Infinity,
        newestId: item.id,
      });
    } else {
      if (start > existing.startedAt) {
        existing.startedAt = start;
        existing.newestId = item.id;
      }
      if (isNonFailure && at > existing.latestNonFailureAt) {
        existing.latestNonFailureAt = at;
      }
    }
  }

  return liveItems.filter(item => {
    if (item.phase !== 'failed' || dismissed.has(item.id)) return false;
    if (item.source === 'audit' && options.auditing) return false;
    const failedAt = settledAtMs(item);
    if (failedAt === undefined || now - failedAt >= FAILURE_WINDOW_MS) return false;
    const summary = newestByKey.get(workKey(item));
    if (!summary) return true;
    // Superseded by a newer non-failed run (succeeded, running, or waiting for confirmation).
    if (summary.latestNonFailureAt >= failedAt) return false;
    // Only the latest run for a given work item may drive a failure banner.
    if (summary.newestId !== item.id) return false;
    return true;
  });
}

/** One line pointing to the environment where a stopped change waits for a decision. */
function RecoveryNotice({ item, environmentName, href }: { item: LiveItem; environmentName: string; href: string }) {
  return (
    <div
      role="status"
      className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 rounded-xl border border-warning/40 bg-warning/5 px-3 py-2 text-[13px] leading-5"
    >
      <TriangleAlert size={14} className="shrink-0 text-warning" aria-hidden="true" />
      <p className="min-w-0 flex-1 break-words text-foreground/85">
        <span className="font-medium text-foreground">{item.title}</span> in {environmentName} stopped and needs your decision.
      </p>
      <Link href={href} className={cn('inline-flex shrink-0 items-center gap-1 rounded-lg text-xs font-medium text-primary hover:underline', FOCUS_RING)}>
        Open {environmentName}
        <ArrowRight size={12} aria-hidden="true" />
      </Link>
    </div>
  );
}

/**
 * Makes in-flight work, pending approvals, and recent failures visible from every
 * tab. Renders nothing when the workspace is quiet.
 */
export function LiveActivityBar({ resourceId }: {
  /** On a resource's own page: a stopped change to another resource shows as a one-line notice. */
  resourceId?: string;
} = {}) {
  const {
    liveItems, activeItems: allActiveItems, auditing, openActivity, scope, changes, resources, openForm, locked, lockReason,
    target, environment,
  } = useWorkspace();
  const { gate } = useProjectAccess();
  const shownInFull = useShownInFull();
  const now = useNow(15000);
  const [dismissed, setDismissed] = useState<ReadonlySet<string>>(() => new Set());
  const [node, setNode] = useState<HTMLElement | null>(null);
  const [stuck, setStuck] = useState(false);

  // The recovery panel belongs where the decision is made: the affected environment and the
  // affected resource's page. Project pages and other resources' pages show one line with a link.
  const recoveryElsewhere = (item: LiveItem) => {
    if (item.phase !== 'recovery_required') return false;
    if (scope === 'project') return true;
    if (!resourceId) return false;
    const change = item.source === 'change' ? changes.find(candidate => candidate.id === item.recordId) : undefined;
    return change?.resourceId !== resourceId;
  };
  const notices = allActiveItems.filter(recoveryElsewhere);
  const activeItems = allActiveItems.filter(item => !notices.includes(item));

  // One rule: an item waiting for the person is shown in full exactly once on the page. The parts
  // of the page that show an item in full report it (`useReportShownInFull`); the bar shows every
  // other waiting item in full, and only a summary of the ones shown below.
  const waitingItems = activeItems.filter(waitsForPerson);
  const fullCards = waitingItems.filter(item => !shownInFull.has(item.id));
  // With no waiting item to show in full, one summary card leads: the first waiting item shown
  // below, or else the newest work.
  const lead = fullCards.length > 0 ? undefined : (waitingItems[0] ?? activeItems[0]);
  const cards = lead ? [lead] : fullCards;
  const primary = cards[0];
  const others = activeItems.filter(item => !cards.includes(item));
  const primaryShownBelow = primary !== undefined && shownInFull.has(primary.id);
  const failures = recentLiveFailures(liveItems, now, dismissed, { auditing: Boolean(auditing) });
  const visible = primary !== undefined || failures.length > 0 || notices.length > 0;

  useEffect(() => {
    if (!node) return;
    const observer = new IntersectionObserver(([entry]) => {
      setStuck(!entry.isIntersecting && entry.boundingClientRect.top < 0);
    });
    observer.observe(node);
    return () => {
      observer.disconnect();
      setStuck(false);
    };
  }, [node]);

  if (!visible) return null;

  /* Every "view all" and row click switches to the Activity tab, expanding the row's item. */
  const showInActivity = (focusId?: string) => openActivity(focusId ? { itemId: focusId } : undefined);

  const jumpToBar = () => {
    if (!node) return;
    const reduced = window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    node.scrollIntoView({ behavior: reduced ? 'auto' : 'smooth', block: 'start' });
    node.querySelector<HTMLInputElement>('input[data-confirm-phrase]')?.focus({ preventScroll: true });
  };

  const dismiss = (id: string) => setDismissed(current => new Set(current).add(id));
  const shownOthers = others.slice(0, COMPACT_ROW_LIMIT);
  const shownFailures = failures.slice(0, FAILURE_CARD_LIMIT);
  const hiddenFailures = failures.length - shownFailures.length;
  const announcement = primary
    ? `${primary.title}: ${primary.statusLabel}.${activeItems.length > 1 ? ` ${activeItems.length - 1} more in progress.` : ''}`
    : '';

  return (
    <>
      <section ref={setNode} aria-label="Live activity" className="mt-4 grid scroll-mt-4 gap-2">
        {/* Announces step changes only; the ticking timers stay out of the live region. */}
        <p className="sr-only" role="status" aria-live="polite">{announcement}</p>

        {notices.map(item => (
          <RecoveryNotice
            key={item.id}
            item={item}
            environmentName={environment.name}
            href={workspaceHref(target.id, environment.id)}
          />
        ))}

        {cards.map((item, index) => (
          <div key={item.id} className={cn('overflow-hidden rounded-2xl border bg-card', FRAME[frameTone(item)].frame)}>
            <PrimaryCard
              item={item}
              onViewAll={() => showInActivity()}
              summaryOnly={shownInFull.has(item.id)}
              onReviewBelow={() => showInActivity(item.id)}
            />
            {index === cards.length - 1 && shownOthers.length > 0 && (
              <ul className="divide-y divide-border border-t border-border" aria-label="Also in progress">
                {shownOthers.map(other => (
                  <CompactRow key={other.id} item={other} onOpen={() => showInActivity(other.id)} />
                ))}
              </ul>
            )}
            {index === cards.length - 1 && others.length > shownOthers.length && (
              <div className="border-t border-border px-4 py-1.5 sm:px-5">
                <button
                  type="button"
                  onClick={() => showInActivity()}
                  className={cn('rounded-lg text-xs font-medium text-muted-foreground transition-colors hover:text-foreground', FOCUS_RING)}
                >
                  {others.length - shownOthers.length} more in progress
                </button>
              </div>
            )}
          </div>
        ))}

        {shownFailures.map(item => {
          let editableResource: WorkspaceResource | undefined;
          if (scope !== 'project' && item.source === 'change' && typeof openForm === 'function') {
            const change = changes.find(candidate => candidate.id === item.recordId);
            if (change && change.action !== 'destroy') {
              editableResource = (resources ?? []).find(candidate =>
                candidate.origin === 'managed' && !candidate.adopted
                && candidate.id === change.resourceId && isManageableKind(candidate.kind));
            }
          }
          const editReason = editableResource
            ? gateOptional(gate, UPDATE_PERMISSION[editableResource.kind])
              ?? (editableResource.busy
                ? `A change to this ${RESOURCE_KINDS[editableResource.kind].label} is in progress.`
                : locked ? (lockReason ?? 'Changes are paused.') : null)
            : null;
          return (
            <FailureCard
              key={item.id}
              item={item}
              onDismiss={() => dismiss(item.id)}
              onEdit={editableResource ? () => openForm(editableResource.kind, editableResource) : undefined}
              editDisabledReason={editReason}
            />
          );
        })}
        {hiddenFailures > 0 && (
          <button
            type="button"
            onClick={() => showInActivity()}
            className={cn('justify-self-start rounded-lg px-1 text-xs font-medium text-muted-foreground transition-colors hover:text-foreground', FOCUS_RING)}
          >
            {hiddenFailures} more recent failure{hiddenFailures === 1 ? '' : 's'}
          </button>
        )}
      </section>

      {stuck && (primary || failures.length > 0) && (
        <StickyStrip
          item={primary}
          failure={failures[0]}
          moreCount={primary ? activeItems.length - 1 : failures.length - 1}
          onJump={primary && primaryShownBelow ? () => showInActivity(primary.id) : jumpToBar}
          onViewAll={() => showInActivity()}
        />
      )}
    </>
  );
}
