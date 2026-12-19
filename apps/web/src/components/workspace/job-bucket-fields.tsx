'use client';

/**
 * Job and Bucket settings in the workspace resource form (create and edit): Job environment
 * variables, retries and task timeout; Bucket labels, versioning, public access prevention and
 * lifecycle rules; and the confirmations a risky edit needs. The server checks the same rules
 * (packages/core/src/managed-extras.ts and managed-edits.ts) and refuses an unconfirmed risky edit.
 */
import { useId, type ReactNode } from 'react';
import { Plus, X } from 'lucide-react';
import { cn } from 'cn';
import { CHOICE_CARD_TITLE, CHOICE_CARDS_CONTAINER, CHOICE_CARDS_GRID_2 } from '@/components/choice-cards';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import {
  BUCKET_LIMITS, JOB_LIMITS, isReservedLabelKey, type BucketPublicAccessPrevention,
} from '../../../../../packages/core/src/managed-extras';
import { EDIT_RISK_STATEMENTS, type EditRisk } from '../../../../../packages/core/src/managed-edits';
import { Field } from './primitives';

const MONO_INPUT = 'font-mono text-[13px] placeholder:text-muted-foreground/55 md:text-[13px]';

export interface KeyValueRow {
  key: string;
  value: string;
}

export interface JobBucketValues {
  env: KeyValueRow[];
  maxRetries: string;
  taskTimeoutSeconds: string;
  labels: KeyValueRow[];
  versioning: boolean;
  publicAccessPrevention: BucketPublicAccessPrevention;
  deleteAfterDays: string;
  noncurrentVersionsToKeep: string;
}

export type SetField = <K extends keyof JobBucketValues>(field: K, value: JobBucketValues[K]) => void;

/** Soldeck's own labels on every Managed Bucket. Shown read-only; the server never lets a user set them. */
export const SYSTEM_BUCKET_LABELS = ['managed-by', 'soldeck-org', 'soldeck-env', 'soldeck-install'] as const;

function Toggle({ label, description, checked, disabled, onChange }: {
  label: string; description: string; checked: boolean; disabled?: boolean; onChange: (checked: boolean) => void;
}) {
  return (
    <label className={cn(
      'flex items-start gap-2.5 rounded-md border border-border/80 bg-muted/20 px-3 py-2.5 text-sm transition-colors sm:col-span-2',
      disabled ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-muted/40',
    )}>
      <input
        type="checkbox"
        className="mt-0.5 size-4 shrink-0 accent-primary"
        checked={checked}
        disabled={disabled}
        onChange={event => onChange(event.target.checked)}
      />
      <span className="grid gap-0.5">
        <span className="font-medium leading-snug text-foreground">{label}</span>
        <span className="text-xs leading-relaxed text-muted-foreground">{description}</span>
      </span>
    </label>
  );
}

/** Name/value rows with Add and Remove. */
export function KeyValueRows({ legend, hint, rows, onChange, keyLabel, valueLabel, keyPlaceholder, valuePlaceholder, addLabel, max, disabled }: {
  legend: string;
  hint: ReactNode;
  rows: KeyValueRow[];
  onChange: (rows: KeyValueRow[]) => void;
  keyLabel: string;
  valueLabel: string;
  keyPlaceholder: string;
  valuePlaceholder: string;
  addLabel: string;
  max: number;
  disabled: boolean;
}) {
  const legendId = useId();
  const hintId = useId();
  const update = (index: number, patch: Partial<KeyValueRow>) =>
    onChange(rows.map((row, position) => (position === index ? { ...row, ...patch } : row)));
  return (
    // col-span-full, not span 2: in a one-column form a span of 2 adds a second column beside every field.
    <div role="group" aria-labelledby={legendId} aria-describedby={hintId} className="grid min-w-0 gap-2 col-span-full">
      <span id={legendId} className="text-[13px] font-medium text-foreground">
        {legend}{' '}
        <span className="font-normal text-muted-foreground">(optional)</span>
      </span>
      {rows.map((row, index) => (
        <div key={index} className="grid grid-cols-[minmax(0,2fr)_minmax(0,3fr)_auto] items-center gap-2">
          <Input
            aria-label={`${keyLabel} ${index + 1}`}
            value={row.key}
            onChange={event => update(index, { key: event.target.value })}
            placeholder={keyPlaceholder}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            disabled={disabled}
            className={MONO_INPUT}
          />
          <Input
            aria-label={`${valueLabel} ${index + 1}`}
            value={row.value}
            onChange={event => update(index, { value: event.target.value })}
            placeholder={valuePlaceholder}
            autoComplete="off"
            autoCapitalize="none"
            spellCheck={false}
            disabled={disabled}
            className={MONO_INPUT}
          />
          <Button
            type="button"
            variant="ghost"
            size="icon-sm"
            aria-label={`Remove ${keyLabel.toLowerCase()} ${row.key || index + 1}`}
            disabled={disabled}
            onClick={() => onChange(rows.filter((_, position) => position !== index))}
          >
            <X aria-hidden="true" />
          </Button>
        </div>
      ))}
      <div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={disabled || rows.length >= max}
          onClick={() => onChange([...rows, { key: '', value: '' }])}
        >
          <Plus aria-hidden="true" />
          {addLabel}
        </Button>
      </div>
      <span id={hintId} className="text-xs leading-relaxed text-muted-foreground">{hint}</span>
    </div>
  );
}

/** Retries, task timeout and environment variables of a Job. */
export function JobRunSettingsFields({ values, set, disabled }: { values: JobBucketValues; set: SetField; disabled: boolean }) {
  return (
    <>
      <Field label="Maximum retries" optional hint={`Retries per failed task, ${JOB_LIMITS.maxRetries.min} to ${JOB_LIMITS.maxRetries.max}. Leave blank for the Cloud Run default (3).`}>
        <Input
          type="number" inputMode="numeric" min={JOB_LIMITS.maxRetries.min} max={JOB_LIMITS.maxRetries.max} step={1}
          value={values.maxRetries}
          onChange={event => set('maxRetries', event.target.value)}
          disabled={disabled}
          className={MONO_INPUT}
        />
      </Field>
      <Field label="Task timeout" optional hint={`Seconds, up to ${JOB_LIMITS.taskTimeoutSeconds.max} (24 hours). Leave blank for the Cloud Run default (10 minutes).`}>
        <Input
          type="number" inputMode="numeric" min={JOB_LIMITS.taskTimeoutSeconds.min} max={JOB_LIMITS.taskTimeoutSeconds.max} step={1}
          value={values.taskTimeoutSeconds}
          onChange={event => set('taskTimeoutSeconds', event.target.value)}
          disabled={disabled}
          className={MONO_INPUT}
        />
      </Field>
      <KeyValueRows
        legend="Environment variables"
        hint="Plain values, visible to anyone who can read this Job's configuration. For passwords and keys, bind a Secret instead: it is injected under its own name."
        rows={values.env}
        onChange={rows => set('env', rows)}
        keyLabel="Variable name"
        valueLabel="Variable value"
        keyPlaceholder="LOG_LEVEL"
        valuePlaceholder="info"
        addLabel="Add variable"
        max={JOB_LIMITS.maxEnvVars}
        disabled={disabled}
      />
    </>
  );
}

/** Labels, versioning, public access prevention and lifecycle rules of a Bucket. */
export function BucketSettingsFields({ values, set, disabled }: {
  values: JobBucketValues;
  set: SetField;
  disabled: boolean;
}) {
  const reserved = values.labels.filter(row => row.key && isReservedLabelKey(row.key.trim()));
  const papName = useId();
  return (
    <>
      <KeyValueRows
        legend="Labels"
        hint={`Up to ${BUCKET_LIMITS.maxLabels} labels of lowercase letters, numbers, hyphens and underscores. Soldeck's own labels (${SYSTEM_BUCKET_LABELS.join(', ')}) are always set and can't be changed; keys starting with soldeck or goog are reserved.`}
        rows={values.labels}
        onChange={rows => set('labels', rows)}
        keyLabel="Label key"
        valueLabel="Label value"
        keyPlaceholder="team"
        valuePlaceholder="web"
        addLabel="Add label"
        max={BUCKET_LIMITS.maxLabels}
        disabled={disabled}
      />
      {reserved.length > 0 && (
        <p className="text-xs text-destructive sm:col-span-2">
          {reserved.map(row => row.key.trim()).join(', ')} {reserved.length === 1 ? 'is' : 'are'} reserved for Soldeck and Google. Choose another key.
        </p>
      )}
      <Toggle
        label="Object versioning"
        description="Keep noncurrent versions of objects when they are overwritten or deleted, so they can be restored. Stored versions are billed."
        checked={values.versioning}
        disabled={disabled}
        onChange={checked => set('versioning', checked)}
      />
      <fieldset className={cn(CHOICE_CARDS_CONTAINER, 'grid min-w-0 gap-2 text-sm sm:col-span-2')} disabled={disabled}>
        <legend className="mb-1 text-[13px] font-medium text-foreground">Public access prevention</legend>
        <div className={cn(CHOICE_CARDS_GRID_2, 'gap-2')} data-testid="public-access-prevention-options">
          {([
            ['enforced', 'Enforced (recommended)', 'No object in this bucket can be made public.'],
            ['inherited', 'Inherited', 'Objects can be made public if the project allows it. Soldeck asks you to confirm this choice.'],
          ] as const).map(([value, label, description]) => {
            return (
              <label
                key={value}
                className={cn(
                  'flex items-start gap-2.5 rounded-xl border px-3 py-2.5 has-[:focus-visible]:ring-2 has-[:focus-visible]:ring-ring',
                  values.publicAccessPrevention === value ? 'cursor-pointer border-primary ring-1 ring-primary' : 'cursor-pointer border-border hover:border-foreground/30',
                )}
              >
                <input
                  type="radio"
                  name={papName}
                  value={value}
                  checked={values.publicAccessPrevention === value}
                  onChange={() => set('publicAccessPrevention', value)}
                  className="mt-0.5 size-4 accent-primary"
                />
                <span className="min-w-0">
                  <span className={CHOICE_CARD_TITLE}>{label}</span>
                  <span className="mt-0.5 block text-xs text-muted-foreground">
                    {description}
                  </span>
                </span>
              </label>
            );
          })}
        </div>
      </fieldset>
      <Field
        label="Delete objects after (days)"
        optional
        hint={`From ${BUCKET_LIMITS.deleteAfterDays.min} to ${BUCKET_LIMITS.deleteAfterDays.max}. Cloud Storage deletes objects older than this. Leave blank to keep objects.`}
      >
        <Input
          type="number" inputMode="numeric" min={BUCKET_LIMITS.deleteAfterDays.min} max={BUCKET_LIMITS.deleteAfterDays.max} step={1}
          value={values.deleteAfterDays}
          onChange={event => set('deleteAfterDays', event.target.value)}
          disabled={disabled}
          className={MONO_INPUT}
        />
      </Field>
      <Field
        label="Noncurrent versions to keep"
        optional
        hint={values.versioning
          ? `From ${BUCKET_LIMITS.noncurrentVersionsToKeep.min} to ${BUCKET_LIMITS.noncurrentVersionsToKeep.max} per object. Older noncurrent versions are deleted. Leave blank to keep all.`
          : 'Needs object versioning.'}
      >
        <Input
          type="number" inputMode="numeric" min={BUCKET_LIMITS.noncurrentVersionsToKeep.min} max={BUCKET_LIMITS.noncurrentVersionsToKeep.max} step={1}
          value={values.noncurrentVersionsToKeep}
          onChange={event => set('noncurrentVersionsToKeep', event.target.value)}
          disabled={disabled || !values.versioning}
          className={MONO_INPUT}
        />
      </Field>
    </>
  );
}

/** One checkbox per risky change. Saving is refused (here and on the server) until all are ticked. */
export function EditRiskConfirmations({ risks, confirmed, onChange, disabled }: {
  risks: readonly EditRisk[];
  confirmed: readonly EditRisk[];
  onChange: (confirmed: EditRisk[]) => void;
  disabled: boolean;
}) {
  if (!risks.length) return null;
  return (
    <fieldset
      className="grid gap-2 rounded-xl border border-warning/40 bg-warning/5 px-3 py-3 text-sm"
      disabled={disabled}
      data-testid="edit-risk-confirmations"
    >
      <legend className="px-1 font-medium text-foreground">Confirm these changes</legend>
      <p className="text-xs text-muted-foreground">They can delete data or loosen access, so Soldeck applies them only after you confirm each one.</p>
      {risks.map(risk => (
        <label key={risk} className="flex items-start gap-2">
          <input
            type="checkbox"
            className="mt-0.5 size-4 shrink-0 accent-primary"
            checked={confirmed.includes(risk)}
            onChange={event => onChange(event.target.checked
              ? [...confirmed.filter(item => item !== risk), risk]
              : confirmed.filter(item => item !== risk))}
          />
          <span>{EDIT_RISK_STATEMENTS[risk]}</span>
        </label>
      ))}
    </fieldset>
  );
}
