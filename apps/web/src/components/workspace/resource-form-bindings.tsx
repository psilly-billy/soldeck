'use client';

import { useId, type ReactNode } from 'react';
import { Check } from 'lucide-react';
import { cn } from 'cn';
import { RESOURCE_KINDS } from './model';
import { KindIcon } from './primitives';

/* ------------------------------------------------------------------ */
/* Bound workloads                                                     */
/* ------------------------------------------------------------------ */

export interface WorkloadOption {
  name: string;
  /** Null when a bound name no longer matches any Managed Service or Job. */
  kind: 'service' | 'job' | null;
}

/** Checkbox chips for the Services and Jobs a data resource is bound to. */
export function BoundWorkloads({ options, selected, onChange, hint, disabled, label = 'Bound workloads', empty }: {
  options: WorkloadOption[];
  selected: string[];
  onChange: (names: string[]) => void;
  hint: ReactNode;
  disabled: boolean;
  label?: string;
  /** Shown instead of the hint when there is nothing to choose. */
  empty?: string;
}) {
  const labelId = useId();
  const hintId = useId();

  function toggle(name: string, checked: boolean) {
    onChange(checked ? [...selected, name] : selected.filter(item => item !== name));
  }

  return (
    <div role="group" aria-labelledby={labelId} aria-describedby={hintId} className="grid min-w-0 gap-2 sm:col-span-2">
      <span id={labelId} className="text-[13px] font-medium text-foreground">
        {label}
        <span className="ml-1 font-normal text-muted-foreground">(optional)</span>
      </span>
      {options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {options.map(option => {
            const checked = selected.includes(option.name);
            return (
              <label
                key={option.name}
                title={option.kind
                  ? `${RESOURCE_KINDS[option.kind].label} ${option.name}`
                  : `No Service or Job named ${option.name} exists in this Environment. Clear it to remove the binding.`}
                className={cn(
                  'relative inline-flex h-7 min-w-0 max-w-full cursor-pointer select-none items-center gap-1.5 rounded-lg border px-2 font-mono text-xs font-medium transition-colors',
                  'has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/30',
                  checked
                    ? 'border-primary/40 bg-primary/[0.08] text-foreground'
                    : 'border-border text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                  !option.kind && 'border-dashed',
                  disabled && 'cursor-not-allowed opacity-60',
                )}
              >
                {/* The real checkbox covers the chip, so pointer, touch, and keyboard all reach it. */}
                <input
                  type="checkbox"
                  className="absolute inset-0 size-full cursor-pointer appearance-none rounded-lg opacity-0 disabled:cursor-not-allowed"
                  checked={checked}
                  disabled={disabled}
                  onChange={event => toggle(option.name, event.target.checked)}
                />
                <span
                  aria-hidden="true"
                  className={cn(
                    'grid size-3.5 shrink-0 place-items-center rounded-[4px] border transition-colors',
                    checked ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/40',
                  )}
                >
                  {checked && <Check size={10} strokeWidth={3} />}
                </span>
                <span className="truncate">{option.name}</span>
                {option.kind
                  ? <KindIcon kind={option.kind} size={12} className="shrink-0 text-muted-foreground" />
                  : <span className="shrink-0 font-sans text-[10px] font-medium text-warning">removed</span>}
              </label>
            );
          })}
        </div>
      )}
      <span id={hintId} className="text-xs leading-relaxed text-muted-foreground">
        {options.length > 0
          ? hint
          : empty ?? 'There are no Managed Services or Jobs in this Environment yet. Create one first, then edit this resource to bind it.'}
      </span>
    </div>
  );
}

export interface ExternalDatabaseOption {
  id: string;
  name: string;
  region?: string;
  version?: string;
  resolved: boolean;
}

/** Checkbox chips for External Cloud SQL Databases bound to a Cloud Run Service or Job. */
export function ExternalDatabaseBindings({
  options,
  selected,
  onChange,
  disabled,
}: {
  options: ExternalDatabaseOption[];
  selected: string[];
  onChange: (ids: string[]) => void;
  disabled: boolean;
}) {
  const labelId = useId();
  const hintId = useId();

  function toggle(id: string, checked: boolean) {
    onChange(checked ? [...selected, id] : selected.filter(item => item !== id));
  }

  return (
    <div role="group" aria-labelledby={labelId} aria-describedby={hintId} className="grid min-w-0 gap-2 sm:col-span-2">
      <span id={labelId} className="text-[13px] font-medium text-foreground">
        External databases
        <span className="ml-1 font-normal text-muted-foreground">(optional)</span>
      </span>
      {options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {options.map(option => {
            const checked = selected.includes(option.id);
            return (
              <label
                key={option.id}
                title={option.resolved
                  ? `Existing GCP database ${option.name}${option.version || option.region ? ` (${[option.version, option.region].filter(Boolean).join(', ')})` : ''}`
                  : `Existing GCP database ${option.id} is no longer synced in this project. Clear it before saving.`}
                className={cn(
                  'relative inline-flex h-7 min-w-0 max-w-full cursor-pointer select-none items-center gap-1.5 rounded-lg border px-2 font-mono text-xs font-medium transition-colors',
                  'has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/30',
                  checked
                    ? option.resolved
                      ? 'border-primary/40 bg-primary/[0.08] text-foreground'
                      : 'border-destructive/50 bg-destructive/[0.08] text-destructive'
                    : 'border-border text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                  !option.resolved && 'border-dashed',
                  disabled && 'cursor-not-allowed opacity-60',
                )}
              >
                <input
                  type="checkbox"
                  className="absolute inset-0 size-full cursor-pointer appearance-none rounded-lg opacity-0 disabled:cursor-not-allowed"
                  checked={checked}
                  disabled={disabled}
                  onChange={event => toggle(option.id, event.target.checked)}
                />
                <span
                  aria-hidden="true"
                  className={cn(
                    'grid size-3.5 shrink-0 place-items-center rounded-[4px] border transition-colors',
                    checked ? 'border-primary bg-primary text-primary-foreground' : 'border-muted-foreground/40',
                  )}
                >
                  {checked && <Check size={10} strokeWidth={3} />}
                </span>
                <span className="truncate">{option.name}</span>
                {option.resolved
                  ? <KindIcon kind="database" size={12} className="shrink-0 text-muted-foreground" />
                  : <span className="shrink-0 font-sans text-[10px] font-medium text-destructive">unresolved</span>}
              </label>
            );
          })}
        </div>
      )}
      <span id={hintId} className="text-xs leading-relaxed text-muted-foreground">
        {options.length > 0
          ? 'Grants runtime Cloud SQL IAM access and mounts non-secret connection metadata (SOLDECK_EXTERNAL_DATABASES). Binding does not choose a logical database, create external SQL users, grant SQL privileges, or use static JSON keys.'
          : 'No existing Cloud SQL databases have been synced in this project yet.'}
      </span>
    </div>
  );
}
