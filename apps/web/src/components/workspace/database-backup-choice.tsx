'use client';

/**
 * "What happens to the data" when Soldeck deletes a Cloud SQL database: keep a final backup for
 * N days (optionally keeping the existing backups too), or delete without a final backup. Used by
 * the database delete dialog and by Environment teardown. The server refuses a deletion without
 * one of these choices; this form only starts on the safe option.
 */
import { useId } from 'react';
import { Input } from '@/components/ui/input';
import {
  FINAL_BACKUP_DEFAULT_DAYS, FINAL_BACKUP_MAX_DAYS, FINAL_BACKUP_MIN_DAYS, type DatabaseDeletionBackup,
} from '../../../../../packages/core/src/database-deletion';

export interface BackupChoiceState {
  mode: 'final_backup' | 'none';
  days: string;
  keepExisting: boolean;
}

export const INITIAL_BACKUP_CHOICE: BackupChoiceState = {
  mode: 'final_backup', days: String(FINAL_BACKUP_DEFAULT_DAYS), keepExisting: false,
};

/** The request body value, or null while the number of days is not valid. */
export function backupFromChoice(state: BackupChoiceState): DatabaseDeletionBackup | null {
  if (state.mode === 'none') return { mode: 'none' };
  if (!/^\d{1,3}$/.test(state.days.trim())) return null;
  const days = Number(state.days.trim());
  if (days < FINAL_BACKUP_MIN_DAYS || days > FINAL_BACKUP_MAX_DAYS) return null;
  return { mode: 'final_backup', retentionDays: days, keepExistingBackups: state.keepExisting };
}

export function DatabaseBackupChoice({ value, onChange, disabled, databaseCount = 1 }: {
  value: BackupChoiceState;
  onChange: (next: BackupChoiceState) => void;
  disabled?: boolean;
  /** Teardown applies one choice to every database of the environment. */
  databaseCount?: number;
}) {
  const name = useId();
  const daysId = useId();
  const daysHintId = useId();
  const plural = databaseCount > 1;
  const daysValid = value.mode === 'none' || backupFromChoice(value) !== null;

  return (
    <fieldset className="grid min-w-0 gap-2.5" disabled={disabled}>
      <legend className="mb-1.5 text-[13px] font-medium text-foreground">What happens to the data</legend>

      <label className="flex min-w-0 items-start gap-2.5 rounded-xl border border-border px-3 py-2.5 text-[13px] has-[:checked]:border-primary/40 has-[:checked]:bg-primary/[0.04]">
        <input
          type="radio" name={name} className="mt-1 shrink-0"
          checked={value.mode === 'final_backup'}
          onChange={() => onChange({ ...value, mode: 'final_backup' })}
        />
        <span className="grid min-w-0 gap-1.5">
          <span className="font-medium text-foreground">
            Keep a final backup{plural ? ' of each database' : ''} (recommended)
          </span>
          <span className="text-muted-foreground">
            Cloud SQL takes one last backup while deleting, and keeps it after the database is gone. You can restore it
            into a new database until it expires.
          </span>
        </span>
      </label>

      {value.mode === 'final_backup' && (
        <div className="grid min-w-0 gap-2.5 pl-3 sm:pl-8">
          <div className="flex flex-wrap items-center gap-2 text-[13px]">
            <label htmlFor={daysId} className="block text-foreground">Keep it for</label>
            <Input
              id={daysId}
              inputMode="numeric"
              value={value.days}
              onChange={event => onChange({ ...value, days: event.target.value })}
              aria-invalid={!daysValid || undefined}
              aria-describedby={daysHintId}
              className="h-8 w-20 font-mono text-[13px] md:text-[13px]"
            />
            <span className="text-foreground">days</span>
          </div>
          <p id={daysHintId} className={daysValid ? 'text-xs leading-relaxed text-muted-foreground' : 'text-xs leading-relaxed text-destructive'}>
            {daysValid
              ? `Between ${FINAL_BACKUP_MIN_DAYS} and ${FINAL_BACKUP_MAX_DAYS} days. A kept backup is billed as Cloud SQL backup storage, ` +
                'roughly $0.08 per GB of data per month, until it expires or you delete it.'
              : `Enter a whole number of days between ${FINAL_BACKUP_MIN_DAYS} and ${FINAL_BACKUP_MAX_DAYS}.`}
          </p>
          <label className="flex min-w-0 items-start gap-2 text-[13px]">
            <input
              type="checkbox" className="mt-1 shrink-0"
              checked={value.keepExisting}
              onChange={event => onChange({ ...value, keepExisting: event.target.checked })}
            />
            <span className="grid gap-0.5">
              <span className="text-foreground">Also keep the existing automated and on-demand backups</span>
              <span className="text-xs leading-relaxed text-muted-foreground">
                Only works while the database is running. Automated backups are then kept for their usual retention, and
                on-demand backups until you delete them. They are billed the same way.
              </span>
            </span>
          </label>
        </div>
      )}

      <label className="flex min-w-0 items-start gap-2.5 rounded-xl border border-border px-3 py-2.5 text-[13px] has-[:checked]:border-destructive/40 has-[:checked]:bg-destructive/[0.04]">
        <input
          type="radio" name={name} className="mt-1 shrink-0"
          checked={value.mode === 'none'}
          onChange={() => onChange({ ...value, mode: 'none' })}
        />
        <span className="grid min-w-0 gap-1.5">
          <span className="font-medium text-foreground">Delete without a final backup</span>
          <span className="text-muted-foreground">
            The data and every backup are deleted for good. Choose this only if nothing in {plural ? 'these databases' : 'this database'} is needed.
          </span>
        </span>
      </label>
    </fieldset>
  );
}
