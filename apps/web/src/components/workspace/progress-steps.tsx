'use client';

/**
 * The stepper of anything that progresses over time: a structural change, a Deployment, an
 * Operation. Shared by the live activity bar, the Activity and Deployments tabs, the Danger Zone
 * and the Inspector, so progress reads the same everywhere.
 */
import { Check, LoaderCircle, X } from 'lucide-react';
import { cn } from 'cn';
import type { ProgressStep, StepState } from './model';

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

