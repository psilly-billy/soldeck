'use client';

/**
 * The one way to show a control the current user may not use: it stays visible, disabled, and says why.
 *
 * Pass `reason` when the action is blocked: the signed-in Google account lacks the GCP permission
 * (`useProjectAccess().gate('run.services.update')`, or `gateReason({ access, permission, project })`),
 * the project is disconnected, or a precondition is not met (for example "Stop the database
 * first"). Soldeck has no roles: never block on anything else. A safety concern that is not a
 * GCP permission is an "Are you sure?" warning (`sendWithOverrides`), not a disabled button.
 *
 * The reason is the hover text and is also announced to assistive technology. The button stays
 * focusable so keyboard users can reach the reason. With no reason it is a plain `Button`.
 *
 * Do not `return null` or `canMutate && <Button>` for a blocked control: use this instead. Google
 * still decides when the action runs; this only explains it beforehand.
 */
import { useId, type ComponentProps, type ReactNode } from 'react';
import { cn } from 'cn';
import { Button } from './button';
import { gateReason, type GateInput } from '@/lib/gates';

type ButtonProps = ComponentProps<typeof Button>;

export function GatedButton({ reason, disabled, children, wrapperClassName, onClick, ...props }: ButtonProps & {
  /** Why the action is blocked. `null`, `undefined` or '' means it is allowed. */
  reason?: string | null;
  wrapperClassName?: string;
}) {
  const reasonId = useId();
  if (!reason) return <Button disabled={disabled} onClick={onClick} {...props}>{children}</Button>;
  return (
    <span title={reason} data-gated="true" className={cn('inline-flex cursor-not-allowed', wrapperClassName)}>
      {/* Focusable-when-disabled uses aria-disabled, so the `disabled:` styles are applied here by hand. */}
      <Button {...props} type="button" disabled focusableWhenDisabled aria-describedby={reasonId}
        className={cn(props.className, 'pointer-events-none opacity-50')}>
        {children}
      </Button>
      <span id={reasonId} className="sr-only">{reason}</span>
    </span>
  );
}

/**
 * A blocked control that is not a button (a menu item, a link, a switch): renders the fallback
 * label as disabled text with the same hover and accessible reason.
 */
export function GatedNote({ reason, children, className }: { reason: string; children: ReactNode; className?: string }) {
  const reasonId = useId();
  return (
    <span title={reason} data-gated="true" aria-disabled="true" aria-describedby={reasonId} tabIndex={0}
      className={cn('inline-flex cursor-not-allowed items-center gap-1 text-muted-foreground opacity-60', className)}>
      {children}
      <span id={reasonId} className="sr-only">{reason}</span>
    </span>
  );
}

export { gateReason, type GateInput };
