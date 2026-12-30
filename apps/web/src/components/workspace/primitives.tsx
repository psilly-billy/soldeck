'use client';

/**
 * Shared visual vocabulary for the Project Workspace. Every tab, sheet, and banner
 * composes these so status, origin, spacing, and empty/error states look identical.
 */
import type { ComponentProps, ComponentType, ReactNode } from 'react';
import {
  ArrowUpRight, Bell, Boxes, CalendarClock, Cloud, Database, HardDrive, KeyRound, Play, RadioTower, Sun, TriangleAlert, CircleCheck, Info,
  type LucideProps,
} from 'lucide-react';
import { cn } from 'cn';
import type { StructuralChangeDiff } from '@soldeck/core';
import type { ResourceStatus } from '@/lib/status';
import { ORIGIN_DESCRIPTIONS, ORIGIN_LABELS, ORIGIN_SHORT_LABELS } from '@/lib/ui-labels';
import { diffParts, type ResourceKind, type ResourceOrigin, type Tone } from './model';
import { useConsoleHref } from '@/components/google-account';

const DOT_TONE: Record<Tone, string> = {
  success: 'bg-success',
  progress: 'bg-primary',
  warning: 'bg-warning',
  danger: 'bg-destructive',
  neutral: 'bg-muted-foreground/50',
  info: 'bg-info',
};

const PILL_TONE: Record<Tone, string> = {
  success: 'border-success/25 bg-success/10 text-success',
  progress: 'border-primary/25 bg-primary/10 text-primary',
  warning: 'border-warning/30 bg-warning/10 text-warning',
  danger: 'border-destructive/25 bg-destructive/10 text-destructive',
  neutral: 'border-border bg-muted text-muted-foreground',
  info: 'border-info/30 bg-info/10 text-info',
};

export const TEXT_TONE: Record<Tone, string> = {
  success: 'text-success',
  progress: 'text-primary',
  warning: 'text-warning',
  danger: 'text-destructive',
  neutral: 'text-muted-foreground',
  info: 'text-info',
};

/** Status dot. `progress` pulses so in-flight work is visible at a glance. */
export function StatusDot({ tone, className }: { tone: Tone; className?: string }) {
  return (
    <span className={cn('relative inline-flex size-2 shrink-0', className)} aria-hidden="true">
      {tone === 'progress' && <span className="absolute inset-0 animate-ping rounded-full bg-primary/60" />}
      <span className={cn('relative size-2 rounded-full', DOT_TONE[tone])} />
    </span>
  );
}

/** Compact status pill: dot + label, tinted by tone. */
export function StatusPill({ tone, children, className, title, 'data-status-state': statusState }: {
  tone: Tone; children: ReactNode; className?: string; title?: string; 'data-status-state'?: string;
}) {
  return (
    <span
      title={title}
      data-status-state={statusState}
      className={cn(
        'inline-flex h-[22px] w-fit shrink-0 items-center gap-1.5 whitespace-nowrap rounded-full border px-2 text-[11px] font-medium leading-none',
        PILL_TONE[tone], className,
      )}
    >
      <StatusDot tone={tone} className="size-1.5 [&>span]:size-1.5" />
      {children}
    </span>
  );
}

/**
 * The one shared status badge for every resource and deployment state across Soldeck.
 * Renders the canonical label, tone, and tooltip explanation from `lib/status.ts`.
 */
export function StatusBadge({
  status,
  className,
  truncate = false,
}: {
  status: ResourceStatus;
  className?: string;
  truncate?: boolean;
}) {
  return (
    <StatusPill
      tone={status.tone}
      title={status.explanation}
      data-status-state={status.state}
      className={className}
    >
      {truncate ? <span className="truncate">{status.label}</span> : status.label}
    </StatusPill>
  );
}

const ORIGIN = {
  managed: {
    label: ORIGIN_SHORT_LABELS.managed, srLabel: ORIGIN_LABELS.managed, icon: Sun,
    title: ORIGIN_DESCRIPTIONS.managed,
    className: 'border-primary/25 bg-primary/[0.07] text-primary',
  },
  adopted: {
    label: 'Adopted', srLabel: 'Adopted', icon: Sun,
    title: 'Adopted · configuration remains external. Soldeck tracks ownership and day-2 operations without modifying external configuration.',
    className: 'border-info/30 bg-info/10 text-info',
  },
  external: {
    label: ORIGIN_SHORT_LABELS.external, srLabel: ORIGIN_LABELS.external, icon: Cloud,
    title: ORIGIN_DESCRIPTIONS.external,
    className: 'border-border bg-muted/70 text-muted-foreground',
  },
} as const;

/**
 * Origin badge shared by every resource row: `Soldeck` (Managed by Soldeck), `Adopted`,
 * or `GCP` (Existing in GCP). The full wording is in the tooltip and for screen readers.
 */
export function OriginBadge({ origin, adopted = false, className }: { origin: ResourceOrigin; adopted?: boolean; className?: string }) {
  const key = origin === 'managed' && adopted ? 'adopted' : origin;
  const { label, srLabel, icon: Icon, title, className: tone } = ORIGIN[key];
  return (
    <span
      title={title}
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-md border px-1.5 text-[10px] font-semibold uppercase leading-none tracking-wide',
        tone, className,
      )}
    >
      <Icon size={10} strokeWidth={2.2} aria-hidden="true" />
      {srLabel === label ? label : <><span aria-hidden="true">{label}</span><span className="sr-only">{srLabel}</span></>}
    </span>
  );
}

const KIND_ICON: Record<ResourceKind, ComponentType<LucideProps>> = {
  service: Boxes, job: Play, database: Database, secret: KeyRound, bucket: HardDrive, topic: RadioTower, alert: Bell, schedule: CalendarClock,
};

export function KindIcon({ kind, ...props }: { kind: ResourceKind } & LucideProps) {
  const Icon = KIND_ICON[kind];
  return <Icon size={15} strokeWidth={1.8} aria-hidden="true" {...props} />;
}

/** Bordered surface used for lists and grouped content. */
export function Panel({ className, children, ...props }: ComponentProps<'div'>) {
  return (
    <div className={cn('min-w-0 rounded-2xl border border-border bg-card', className)} {...props}>
      {children}
    </div>
  );
}

/** Section title with optional count, helper text, and right-aligned actions. */
export function SectionHeader({ title, count, description, icon, actions, className, tag }: {
  title: string; count?: number; description?: ReactNode; icon?: ReactNode; actions?: ReactNode; className?: string;
  /** A small scope chip after the title, for example `<ScopeTag>Project</ScopeTag>`. */
  tag?: ReactNode;
}) {
  return (
    <div className={cn('flex flex-wrap items-end justify-between gap-x-4 gap-y-2', className)}>
      <div className="min-w-0">
        <h2 className="flex items-center gap-2 text-sm font-semibold tracking-tight text-foreground">
          {icon}
          {title}
          {typeof count === 'number' && (
            <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">{count}</span>
          )}
          {tag}
        </h2>
        {description && <p className="mt-1 max-w-2xl text-[13px] leading-relaxed text-muted-foreground">{description}</p>}
      </div>
      {actions && <div className="flex flex-wrap items-center gap-2">{actions}</div>}
    </div>
  );
}

/** The small "Project" / environment chip that says what a row or card covers. */
export function ScopeTag({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <span className={cn('rounded-md border border-border bg-muted/60 px-1.5 py-0.5 text-[10.5px] font-medium text-muted-foreground', className)}>
      {children}
    </span>
  );
}

/** Calm, inviting empty state with a single clear call to action. */
export function EmptyState({ icon, title, description, action, className }: {
  icon?: ReactNode; title: string; description?: ReactNode; action?: ReactNode; className?: string;
}) {
  return (
    <div className={cn(
      'flex flex-col items-center rounded-2xl border border-dashed border-border bg-card/60 px-6 py-10 text-center',
      className,
    )}>
      {icon && (
        <span className="mb-3 grid size-10 place-items-center rounded-xl border border-border bg-muted/60 text-muted-foreground">
          {icon}
        </span>
      )}
      <p className="text-sm font-medium text-foreground">{title}</p>
      {description && <p className="mt-1 max-w-md text-[13px] leading-relaxed text-muted-foreground">{description}</p>}
      {action && <div className="mt-4 flex flex-wrap items-center justify-center gap-2">{action}</div>}
    </div>
  );
}

const ALERT_TONE = {
  danger: { className: 'border-destructive/25 bg-destructive/[0.06] text-destructive', icon: TriangleAlert },
  warning: { className: 'border-warning/30 bg-warning/[0.08] text-warning', icon: TriangleAlert },
  success: { className: 'border-success/25 bg-success/[0.07] text-success', icon: CircleCheck },
  info: { className: 'border-border bg-muted/60 text-muted-foreground', icon: Info },
} as const;

/** Inline message for errors and notices. Long diagnostics wrap instead of overflowing. */
export function InlineAlert({ tone = 'danger', title, children, className }: {
  tone?: keyof typeof ALERT_TONE; title?: string; children?: ReactNode; className?: string;
}) {
  const { className: toneClass, icon: Icon } = ALERT_TONE[tone];
  return (
    <div
      role={tone === 'danger' ? 'alert' : 'status'}
      className={cn('flex min-w-0 items-start gap-2.5 rounded-xl border px-3 py-2.5 text-[13px] leading-relaxed', toneClass, className)}
    >
      <Icon size={15} className="mt-0.5 shrink-0" aria-hidden="true" />
      <div className="min-w-0 flex-1 whitespace-pre-wrap break-words">
        {title && <p className="font-medium">{title}</p>}
        {children && <div className={cn(title && 'mt-0.5', tone !== 'info' && 'text-foreground/85')}>{children}</div>}
      </div>
    </div>
  );
}

/** External link to the resource in the Google Cloud console. */
export function ConsoleLink({ href, label = 'Console', className }: { href: string; label?: string; className?: string }) {
  const consoleHref = useConsoleHref();
  return (
    <a
      href={consoleHref(href)}
      target="_blank"
      rel="noreferrer"
      className={cn(
        'inline-flex h-7 shrink-0 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground',
        className,
      )}
    >
      {label}
      <ArrowUpRight size={12} aria-hidden="true" />
      <span className="sr-only"> (opens the GCP console in a new tab)</span>
    </a>
  );
}

/** Form field: label, control, optional hint. Use inside sheets and dialogs. */
export function Field({ label, hint, optional, className, children }: {
  label: string; hint?: ReactNode; optional?: boolean; className?: string; children: ReactNode;
}) {
  return (
    <label className={cn('grid min-w-0 gap-1.5 text-[13px] font-medium text-foreground', className)}>
      <span>
        {label}
        {/* A real space, so a narrow column wraps before "(optional)" instead of inside it. */}
        {optional && <>{' '}<span className="font-normal text-muted-foreground">(optional)</span></>}
      </span>
      {children}
      {hint && <span className="text-xs font-normal leading-relaxed text-muted-foreground">{hint}</span>}
    </label>
  );
}

const DIFF_TONE = {
  add: 'border-success/25 bg-success/10 text-success',
  change: 'border-warning/30 bg-warning/10 text-warning',
  destroy: 'border-destructive/25 bg-destructive/10 text-destructive',
} as const;

/** Structural diff summary: `+1 to add` `~1 to change` `-1 to destroy`. */
export function DiffChips({ diff, className }: { diff: StructuralChangeDiff | null; className?: string }) {
  const parts = diffParts(diff);
  if (!diff) return null;
  if (parts.length === 0) {
    return <span className={cn('text-xs text-muted-foreground', className)}>No infrastructure changes</span>;
  }
  return (
    <span className={cn('inline-flex flex-wrap items-center gap-1.5', className)}>
      {parts.map(part => (
        <span key={part.key} className={cn('inline-flex h-5 items-center rounded-md border px-1.5 font-mono text-[11px] font-medium', DIFF_TONE[part.key])}>
          {part.text}
        </span>
      ))}
    </span>
  );
}

/**
 * Monospace block for plans, previews, and logs. Lines starting with `+`, `~`, `-`
 * are tinted like a diff when `diff` is set.
 */
export function CodeBlock({ text, diff = false, label, className }: {
  text: string; diff?: boolean; label?: string; className?: string;
}) {
  const lines = text.replace(/\s+$/, '').split('\n');
  return (
    <pre
      tabIndex={0}
      aria-label={label}
      className={cn(
        'm-0 max-h-72 overflow-auto whitespace-pre-wrap break-words rounded-xl border border-border bg-muted/60 p-3 font-mono text-[11.5px] leading-relaxed text-foreground',
        className,
      )}
    >
      {diff
        ? lines.map((line, index) => (
          <span
            key={index}
            className={cn(
              'block',
              /^\s*\+/.test(line) && 'text-success',
              /^\s*-/.test(line) && 'text-destructive',
              /^\s*~/.test(line) && 'text-warning',
            )}
          >
            {line || ' '}
          </span>
        ))
        : lines.join('\n')}
    </pre>
  );
}
