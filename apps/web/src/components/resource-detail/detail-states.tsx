'use client';

/**
 * The one empty state, error state and loading line every tab of every resource detail page uses.
 *
 * - Empty: what is missing, why (when known), and at most one action.
 * - Error: what could not be read, the cause when known, and one action (usually "Try again").
 * - Loading: one status line.
 *
 * Retrying is not a second Refresh: it re-reads only what failed. The header Refresh stays the
 * one control that re-reads the whole page.
 */
import type { ReactNode } from 'react';
import { LoaderCircle, RotateCw } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';

export interface DetailStateAction {
  label: string;
  onSelect?: () => void;
  /** Navigates instead of running an action. */
  href?: string;
  disabled?: boolean;
  busy?: boolean;
}

function ActionControl({ action, variant }: { action: DetailStateAction; variant: 'outline' | 'default' }) {
  if (action.href && !action.disabled) {
    return (
      <a
        href={action.href}
        className="inline-flex h-8 items-center gap-1.5 rounded-lg border border-border bg-card px-3 text-xs font-medium text-foreground hover:bg-muted"
      >
        {action.label}
      </a>
    );
  }
  return (
    <Button
      type="button"
      size="sm"
      variant={variant}
      disabled={action.disabled || action.busy}
      aria-busy={action.busy || undefined}
      onClick={action.onSelect}
    >
      {action.busy && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
      {action.label}
    </Button>
  );
}

/** Nothing to show: message, optional cause, optional single action. */
export function DetailEmptyState({ icon, title, cause, action, className }: {
  icon?: ReactNode;
  title: string;
  cause?: ReactNode;
  action?: DetailStateAction | ReactNode;
  className?: string;
}) {
  const control = isAction(action) ? <ActionControl action={action} variant="outline" /> : action;
  return (
    <div
      data-detail-state="empty"
      className={cn(
        'flex flex-col items-center rounded-2xl border border-dashed border-border bg-card/60 px-6 py-10 text-center',
        className,
      )}
    >
      {icon && (
        <span className="mb-3 grid size-10 place-items-center rounded-xl border border-border bg-muted/60 text-muted-foreground">
          {icon}
        </span>
      )}
      <p className="text-sm font-medium text-foreground">{title}</p>
      {cause && <div className="mt-1 max-w-md text-[13px] leading-relaxed text-muted-foreground">{cause}</div>}
      {control && <div className="mt-4 flex flex-wrap items-center justify-center gap-2">{control}</div>}
    </div>
  );
}

/** A read failed: message, cause when known, and one action. */
export function DetailErrorState({ title, cause, onRetry, retrying = false, action, className }: {
  title: string;
  /** What GCP or Soldeck said, in plain words where possible. */
  cause?: ReactNode;
  /** Shortcut for the usual action: "Try again". */
  onRetry?: () => void;
  retrying?: boolean;
  /** Any other single action. Ignored when `onRetry` is given. */
  action?: DetailStateAction;
  className?: string;
}) {
  const resolved: DetailStateAction | undefined = onRetry
    ? { label: retrying ? 'Trying again…' : 'Try again', onSelect: onRetry, busy: retrying }
    : action;
  return (
    <div
      role="alert"
      data-detail-state="error"
      className={cn(
        'grid gap-3 rounded-2xl border border-destructive/25 bg-destructive/[0.04] px-4 py-3.5 sm:px-5',
        className,
      )}
    >
      <div className="grid gap-0.5">
        <p className="text-[13px] font-medium text-destructive">{title}</p>
        {cause && <div className="whitespace-pre-wrap break-words text-[13px] leading-relaxed text-foreground/85">{cause}</div>}
      </div>
      {resolved && (
        <div>
          {onRetry ? (
            <Button type="button" size="sm" variant="outline" disabled={retrying} aria-busy={retrying || undefined} onClick={onRetry}>
              <RotateCw className={cn('size-3.5', retrying && 'animate-spin')} aria-hidden="true" />
              {resolved.label}
            </Button>
          ) : (
            <ActionControl action={resolved} variant="outline" />
          )}
        </div>
      )}
    </div>
  );
}

/** One loading line for a tab or section. */
export function DetailLoadingState({ children, className }: { children: ReactNode; className?: string }) {
  return (
    <p role="status" data-detail-state="loading" className={cn('flex items-center gap-2 text-sm text-muted-foreground', className)}>
      <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
      {children}
    </p>
  );
}

function isAction(value: unknown): value is DetailStateAction {
  return Boolean(value && typeof value === 'object' && 'label' in value && typeof (value as DetailStateAction).label === 'string'
    && !('$$typeof' in (value as object)));
}
