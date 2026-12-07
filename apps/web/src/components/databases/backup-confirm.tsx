'use client';

/**
 * One confirmation for every "Back up" button (Resources row, Database header, Backups tab).
 * An on-demand Cloud SQL backup is a real, billed operation, so a single click never starts it.
 */
import { ConfirmDialog } from '@/components/confirm-dialog';

export const BACKUP_STOPPED_REASON = 'This Database is stopped. Start it before backing it up.';

/** Live Cloud SQL states in which an on-demand backup cannot run. */
const NOT_BACKUP_READY = new Set(['STOPPED', 'SUSPENDED']);

/**
 * Why a backup cannot start because the instance is stopped, or null. An unknown state (not
 * read from Cloud SQL yet) returns null; the confirmation still guards the click.
 */
export function backupStoppedReason(live: { state?: string | null; activationPolicy?: string | null } | null | undefined): string | null {
  if (!live?.state) return null;
  if (live.state === 'RUNNABLE' && live.activationPolicy === 'NEVER') return BACKUP_STOPPED_REASON;
  return NOT_BACKUP_READY.has(live.state) ? BACKUP_STOPPED_REASON : null;
}

export function BackupConfirmDialog({ open, onOpenChange, databaseName, onConfirm }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  databaseName: string;
  /** Starts the backup. The dialog closes once it resolves or rejects; callers report errors. */
  onConfirm: () => Promise<unknown> | void;
}) {
  return (
    <ConfirmDialog
      open={open}
      onOpenChange={onOpenChange}
      title={`Back up ${databaseName} now?`}
      description="This creates an on-demand Cloud SQL backup. Backups are billed for the storage they use until you delete them."
      confirmLabel="Back up now"
      pendingLabel="Starting backup…"
      onConfirm={async () => {
        try {
          await onConfirm();
        } finally {
          onOpenChange(false);
        }
      }}
    />
  );
}
