'use client';

/**
 * Workspace-wide surfaces for everything that progresses over time.
 *
 * `LiveActivityBar` sits above the tabs and shows in-flight work, approvals, and
 * recent failures no matter which tab is open. Its "View all activity" and row
 * links switch to the Activity tab, which holds the full history. It reads the
 * shared poll loop in `WorkspaceProvider`; nothing here fetches on its own.
 *
 * The stepper, confirmation form, and list row are exported so the Activity and
 * Deployments tabs, the Danger Zone, and the Inspector render progress the same way.
 */
import {
  useEffect, useId, useRef, useState, type ComponentType, type FormEvent, type ReactNode,
} from 'react';
import {
  ArrowRight, Check, ChevronDown, Layers, LoaderCircle, RefreshCw, Rocket,
  ScanSearch, ShieldAlert, SquareTerminal, Timer, Trash2, TriangleAlert, X, type LucideProps,
} from 'lucide-react';
import Link from 'next/link';
import { cn } from 'cn';
import { ElapsedTime, RelativeTime, useNow } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { errorMessage, isOverrideCancelled } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { parseTimestamp } from '@/lib/time';
import { workspaceHref } from '@/lib/workspace-urls';
import { isLiveActive, type LiveItem, type LiveSource, type ProgressStep, type StepState } from './model';
import { CodeBlock, DiffChips, InlineAlert, StatusDot, StatusPill, TEXT_TONE } from './primitives';
import { StructuralRecoveryControls } from './structural-recovery-controls';
import { useWorkspace } from './workspace-context';

/** A failure stays in the bar this long, unless the operator dismisses it first. */
const FAILURE_WINDOW_MS = 15 * 60 * 1000;
const COMPACT_ROW_LIMIT = 3;
const FAILURE_CARD_LIMIT = 2;

const FOCUS_RING = 'focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring';

/* ------------------------------------------------------------------ */
/* Stepper                                                             */
/* ------------------------------------------------------------------ */

const STEP_STATE_TEXT: Record<StepState, string> = {
  done: 'done', current: 'in progress', failed: 'failed', upcoming: 'not started',
};

function StepMarker({ state, attention }: { state: StepState; attention: boolean }) {
  if (state === 'done') {
    return (
      <span className="grid size-4 shrink-0 place-items-center rounded-full bg-success/15 text-success">
        <Check size={10} strokeWidth={3} aria-hidden="true" />
      </span>
    );
  }
  if (state === 'failed') {
    return (
      <span className="grid size-4 shrink-0 place-items-center rounded-full bg-destructive/15 text-destructive">
        <X size={10} strokeWidth={3} aria-hidden="true" />
      </span>
    );
  }
  if (state === 'current') {
    return attention ? (
      <span className="relative grid size-4 shrink-0 place-items-center rounded-full bg-warning/15 ring-1 ring-inset ring-warning/50">
        <span className="size-1.5 rounded-full bg-warning" />
      </span>
    ) : (
      <LoaderCircle size={16} strokeWidth={2.2} className="shrink-0 animate-spin text-primary" aria-hidden="true" />
    );
  }
  return <span className="size-4 shrink-0 rounded-full border border-dashed border-muted-foreground/40" />;
}

const SEGMENT_TONE: Record<StepState, string> = {
  done: 'bg-success/70',
  current: 'bg-primary animate-pulse',
  failed: 'bg-destructive',
  upcoming: 'bg-muted-foreground/25',
};

/**
 * Step progress for a `LiveItem`: done steps are checked, the current step spins
 * (or waits, when `attention` is set), a failed step is crossed, upcoming steps are muted.
 *
 * `variant="full"` shows labels and collapses to markers plus the current label when
 * its container is narrow. `variant="segments"` is a tiny bar for one-line rows.
 */
export function ProgressSteps({ steps, attention = false, variant = 'full', className }: {
  steps: readonly ProgressStep[];
  /** The current step is waiting on the operator rather than running. */
  attention?: boolean;
  variant?: 'full' | 'segments';
  className?: string;
}) {
  if (steps.length === 0) return null;

  if (variant === 'segments') {
    const activeIndex = steps.findIndex(step => step.state === 'current' || step.state === 'failed');
    const position = activeIndex === -1
      ? (steps.every(step => step.state === 'done') ? steps.length : 0)
      : activeIndex + 1;
    const label = activeIndex === -1 ? steps[steps.length - 1].label : steps[activeIndex].label;
    return (
      <span
        role="img"
        aria-label={`Step ${position} of ${steps.length}: ${label}`}
        className={cn('inline-flex shrink-0 items-center gap-0.5', className)}
      >
        {steps.map(step => (
          <span
            key={step.key}
            className={cn(
              'h-1 w-3.5 rounded-full',
              step.state === 'current' && attention ? 'bg-warning' : SEGMENT_TONE[step.state],
            )}
          />
        ))}
      </span>
    );
  }

  return (
    <ol
      aria-label="Progress"
      // Few steps should not stretch into long empty connectors on wide screens.
      style={{ maxWidth: `${steps.length * 11}rem` }}
      className={cn('@container flex w-full min-w-0 items-center', className)}
    >
      {steps.map((step, index) => {
        const reached = step.state !== 'upcoming';
        const emphasized = step.state === 'current' || step.state === 'failed';
        return (
          <li
            key={step.key}
            aria-current={step.state === 'current' ? 'step' : undefined}
            className={cn('flex min-w-0 items-center', index > 0 && 'flex-1')}
          >
            {index > 0 && (
              <span
                aria-hidden="true"
                className={cn('mx-2 h-px min-w-2 flex-1 @lg:mx-3', reached ? 'bg-success/45' : 'bg-border')}
              />
            )}
            <StepMarker state={step.state} attention={attention} />
            <span
              className={cn(
                'ml-1.5 whitespace-nowrap text-xs leading-4',
                step.state === 'done' && 'text-foreground/75',
                step.state === 'current' && (attention ? 'font-medium text-warning' : 'font-medium text-foreground'),
                step.state === 'failed' && 'font-medium text-destructive',
                step.state === 'upcoming' && 'text-muted-foreground',
                // Narrow containers keep only the label that matters right now.
                !emphasized && 'sr-only @md:not-sr-only @md:ml-1.5',
              )}
            >
              {step.label}
            </span>
            <span className="sr-only">, {STEP_STATE_TEXT[step.state]}</span>
          </li>
        );
      })}
    </ol>
  );
}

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

/** Caption plus the plan, destroy preview, or logs attached to an item. */
export function LiveItemDetail({ item, id, className }: { item: LiveItem; id?: string; className?: string }) {
  if (!item.detail) return null;
  const label = item.detailLabel ?? 'Details';
  return (
    <div id={id} className={cn('grid min-w-0 gap-1.5', className)}>
      <p className="text-[11px] font-medium uppercase tracking-wide text-muted-foreground">{label}</p>
      <CodeBlock
        text={item.detail}
        label={`${label} for ${item.title}`}
        diff={item.source === 'change' || item.source === 'teardown'}
        className="max-h-60"
      />
    </div>
  );
}

/* ------------------------------------------------------------------ */
/* Protected confirmation                                              */
/* ------------------------------------------------------------------ */

/**
 * Typed-phrase approval for an item whose `confirmation` is set. The action
 * stays disabled until the phrase matches exactly.
 */
export function ConfirmationForm({ item, className }: { item: LiveItem; className?: string }) {
  const { confirmLiveItem, discardLiveItem } = useWorkspace();
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [error, setError] = useState('');
  const inputId = useId();
  const promptId = useId();
  const confirmation = item.confirmation;
  if (!confirmation) return null;

  // No phrase: one click approves (a Standard environment that reviews its changes).
  const matches = confirmation.phrase === null || text === confirmation.phrase;
  const Icon = confirmation.destructive ? TriangleAlert : ShieldAlert;

  // A waiting structural change or teardown can also be discarded: nothing reaches Google Cloud.
  const isTeardown = item.source === 'teardown';
  const canDiscard = discardLiveItem !== undefined && (isTeardown
    ? Boolean(confirmation.planDigest)
    : item.source === 'change' && Boolean(confirmation.approval?.previewToken));

  async function discard() {
    if (pending || discarding || !discardLiveItem) return;
    setDiscarding(true);
    setError('');
    try {
      await discardLiveItem(item);
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, isTeardown ? 'Could not discard the teardown. Try again.' : 'Could not discard the change. Try again.'));
    } finally {
      setDiscarding(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!matches || pending || discarding) return;
    setPending(true);
    setError('');
    try {
      await confirmLiveItem(item, text);
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not confirm. Try again.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      onSubmit={submit}
      className={cn(
        'grid min-w-0 content-start gap-3 rounded-xl border p-3.5',
        confirmation.destructive
          ? 'border-destructive/25 bg-destructive/[0.05]'
          : 'border-warning/30 bg-warning/[0.07]',
        className,
      )}
    >
      <div className="flex items-start gap-2.5">
        <Icon
          size={15}
          className={cn('mt-0.5 shrink-0', confirmation.destructive ? 'text-destructive' : 'text-warning')}
          aria-hidden="true"
        />
        <p id={promptId} className="min-w-0 text-[13px] leading-relaxed text-foreground">{confirmation.prompt}</p>
      </div>
      <div className="grid gap-1.5">
        {confirmation.phrase !== null && (
          <label htmlFor={inputId} className="block text-xs font-medium text-muted-foreground">
            Type{' '}
            <code className="rounded-md border border-border bg-card px-1 py-0.5 font-mono text-[11.5px] text-foreground">
              {confirmation.phrase}
            </code>
            {' '}to confirm
          </label>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {confirmation.phrase !== null && <Input
            id={inputId}
            data-confirm-phrase=""
            name={`confirm-${item.recordId}`}
            value={text}
            onChange={event => setText(event.target.value)}
            disabled={pending}
            aria-describedby={promptId}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            data-1p-ignore=""
            data-lpignore="true"
            data-form-type="other"
            className="min-w-0 flex-1 basis-40 border-border bg-card font-mono md:text-[13px]"
          />}
          <Button
            type="submit"
            variant={confirmation.destructive ? 'destructive' : 'default'}
            disabled={!matches || pending || discarding}
            aria-busy={pending || undefined}
            className={cn(confirmation.destructive && 'border-destructive/30')}
          >
            {pending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
            {pending ? 'Confirming…' : confirmation.actionLabel}
          </Button>
          {canDiscard && (
            <Button
              type="button"
              variant="outline"
              onClick={() => void discard()}
              disabled={pending || discarding}
              aria-busy={discarding || undefined}
            >
              {discarding && <LoaderCircle className="animate-spin" aria-hidden="true" />}
              {discarding ? 'Discarding…' : isTeardown ? 'Discard this teardown' : 'Discard this change'}
            </Button>
          )}
        </div>
        {canDiscard && (
          <p className="text-xs text-muted-foreground">
            {isTeardown
              ? 'Discarding drops this destroy preview. Nothing is destroyed, and the environment is free for other changes.'
              : 'Discarding drops this preview. Nothing changes in Google Cloud, and the environment is free for other changes.'}
          </p>
        )}
      </div>
      {error && <InlineAlert>{error}</InlineAlert>}
    </form>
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
  const { changes, environment, refresh } = useWorkspace();
  const panelId = useId();
  const row = useRef<HTMLLIElement>(null);
  const active = isLiveActive(item);
  const needsAttention = item.phase === 'needs_confirmation' || item.phase === 'recovery_required';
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
            <StatusPill tone={item.tone}>{item.statusLabel}</StatusPill>
          </span>
          <span className="mt-1 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-xs text-muted-foreground">
            <span>{SOURCE[item.source].label}</span>
            <span aria-hidden="true" className="text-muted-foreground/50">·</span>
            <RelativeTime value={item.startedAt} prefix="Started" />
            <span aria-hidden="true" className="text-muted-foreground/50">·</span>
            <span>
              {needsAttention ? 'Waiting ' : active ? 'Running ' : 'Took '}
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
          {item.phase === 'recovery_required' ? <RecoveryExplanation item={item} /> : item.errorMessage && (
            <InlineAlert title={item.phase === 'failed' ? 'What went wrong' : undefined}>
              <ErrorText text={item.errorMessage} lines={4} />
            </InlineAlert>
          )}
          <LiveItemDetail item={item} />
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

function PrimaryCard({ item, onViewAll }: { item: LiveItem; onViewAll: () => void }) {
  const { changes, environment, refresh } = useWorkspace();
  const [toggled, setToggled] = useState<boolean | null>(null);
  const detailId = useId();
  const confirmation = item.confirmation;
  const recoveryChange = item.source === 'change' && item.phase === 'recovery_required'
    ? changes.find(change => change.id === item.recordId && change.status === 'recovery_required')
    : undefined;
  const needsAction = confirmation !== null || recoveryChange !== undefined;
  // Approvals and recovery items show details up front; routine progress keeps them one click away.
  const open = toggled ?? needsAction;
  const showDetail = open && !!item.detail;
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
          <StatusPill tone={item.tone}>{item.statusLabel}</StatusPill>
          <DiffChips diff={item.diff} />
        </div>
        <div className="flex flex-wrap items-center gap-x-1 gap-y-1">
          <Elapsed item={item} className="mr-1.5" />
          {item.detail && (
            <DisclosureButton open={open} onToggle={() => setToggled(!open)} controls={detailId}>
              Details
            </DisclosureButton>
          )}
          <ViewAllButton onClick={onViewAll} />
        </div>
      </div>

      {/* Indented to line up with the title on wider screens. */}
      <div className="px-4 pb-3.5 pt-3 sm:pl-[3.75rem] sm:pr-5">
        <ProgressSteps steps={item.steps} attention={needsAction} />
      </div>

      {(showDetail || confirmation || recoveryChange) && (
        <div
          className={cn(
            'grid gap-4 border-t border-border px-4 py-4 sm:px-5',
            showDetail && confirmation && !recoveryChange && 'lg:grid-cols-[minmax(0,1fr)_minmax(0,24rem)]',
          )}
        >
          {recoveryChange && <RecoveryExplanation item={item} />}
          {showDetail && <LiveItemDetail item={item} id={detailId} />}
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
  return (
    <li>
      <button
        type="button"
        onClick={onOpen}
        aria-label={`${item.title}, ${item.statusLabel}. Open in Activity.`}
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
          attention={item.phase === 'needs_confirmation' || item.phase === 'recovery_required'}
          className="hidden sm:inline-flex"
        />
        <span className={cn('shrink-0 text-xs font-medium', TEXT_TONE[item.tone])}>{item.statusLabel}</span>
        <Elapsed item={item} className="ml-auto" />
      </button>
    </li>
  );
}

function FailureCard({ item, onDismiss }: { item: LiveItem; onDismiss: () => void }) {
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
            <div className="-ml-1.5 flex shrink-0 items-center gap-1 sm:-mr-1.5 sm:ml-0">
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
          aria-label={`${subject.title}, ${item ? subject.statusLabel : 'failed'}. Scroll to live activity.`}
          className={cn('flex h-7 min-w-0 flex-1 items-center gap-2.5 rounded-lg text-left', FOCUS_RING)}
        >
          <StatusDot tone={subject.tone} />
          <span className="min-w-0 truncate text-[13px] font-medium text-foreground">
            {subject.title}{!item && ' failed'}
          </span>
          {item ? (
            <>
              <ProgressSteps steps={item.steps} variant="segments" attention={needsReview} className="hidden sm:inline-flex" />
              <span className={cn('shrink-0 text-xs font-medium', TEXT_TONE[item.tone])}>{item.statusLabel}</span>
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
  const { liveItems, activeItems: allActiveItems, auditing, openActivity, scope, changes, target, environment } = useWorkspace();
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

  // An item waiting for approval or recovery always wins; otherwise the newest work leads.
  const primary = activeItems.find(item => item.phase === 'needs_confirmation' || item.phase === 'recovery_required') ?? activeItems[0];
  const others = activeItems.filter(item => item !== primary);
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
    ? `${primary.title}: ${primary.statusLabel}.${others.length > 0 ? ` ${others.length} more in progress.` : ''}`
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

        {primary && (
          <div className={cn('overflow-hidden rounded-2xl border bg-card', FRAME[frameTone(primary)].frame)}>
            <PrimaryCard key={primary.id} item={primary} onViewAll={() => showInActivity()} />
            {shownOthers.length > 0 && (
              <ul className="divide-y divide-border border-t border-border" aria-label="Also in progress">
                {shownOthers.map(item => (
                  <CompactRow key={item.id} item={item} onOpen={() => showInActivity(item.id)} />
                ))}
              </ul>
            )}
            {others.length > shownOthers.length && (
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
        )}

        {shownFailures.map(item => (
          <FailureCard key={item.id} item={item} onDismiss={() => dismiss(item.id)} />
        ))}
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
          moreCount={primary ? others.length : failures.length - 1}
          onJump={jumpToBar}
          onViewAll={() => showInActivity()}
        />
      )}
    </>
  );
}
