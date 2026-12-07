/**
 * Bridge between `sendWithOverrides` (lib/api.ts) and the one "Are you sure?" dialog mounted in
 * the root layout (`OverrideDialogHost`). No React here.
 */
import type { OverridableWarning } from '../../../../packages/core/src/overrides';

/** Resolves true on Confirm, false on Cancel. */
export type OverrideConfirmHandler = (warnings: readonly OverridableWarning[]) => Promise<boolean>;

let handler: OverrideConfirmHandler | null = null;

/** Registers the dialog. Returns the function that unregisters it. */
export function setOverrideConfirmHandler(next: OverrideConfirmHandler): () => void {
  handler = next;
  return () => {
    if (handler === next) handler = null;
  };
}

/** Asks the user. `null` when no dialog is mounted (the caller then shows the server's message). */
export function requestOverrideConfirmation(warnings: readonly OverridableWarning[]): Promise<boolean> | null {
  return handler ? handler(warnings) : null;
}
