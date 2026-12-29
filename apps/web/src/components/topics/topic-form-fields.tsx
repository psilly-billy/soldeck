'use client';

/**
 * Fields for creating and editing a Pub/Sub topic:
 * - Services and jobs that may publish
 * - Services that get each message (push, with optional path)
 * - Services and jobs that fetch messages themselves (pull)
 * - Variable assignments, fixed delivery settings, and cost summary
 */
import { useId, type ReactNode } from 'react';
import { Check } from 'lucide-react';
import { cn } from 'cn';
import { Input } from '@/components/ui/input';
import { RESOURCE_KINDS } from '@/components/workspace/model';
import { KindIcon } from '@/components/workspace/primitives';
import type { WorkloadOption } from '@/components/workspace/resource-form-bindings';
import { MONO_INPUT } from '@/components/workspace/resource-form-controls';
import {
  TOPIC_LIMITS,
  subscriptionEnvVarName,
  topicEnvVarName,
  topicPushPathProblem,
} from '../../../../../packages/core/src/topics';
import { PUBSUB_TOPIC_PERMISSION } from '../../../../../packages/core/src/gcp-permissions';
import {
  TOPIC_COST_LINE,
  TOPIC_DELIVERY_SETTINGS_LINE,
  topicWorkloadVariables,
  type TopicFormValues,
  type TopicPushFormRow,
} from './topic-form-model';

/** Why the signed-in Google account cannot create or change topics, or null. `gate` is `useProjectAccess().gate`. */
export function topicGate(gate: (permission: string) => string | null): string | null {
  return gate(PUBSUB_TOPIC_PERMISSION);
}

function WorkloadChips({
  label,
  options,
  selected,
  max,
  limitMessage,
  hint,
  empty,
  disabled,
  testId,
  onChange,
}: {
  label: string;
  options: readonly WorkloadOption[];
  selected: readonly string[];
  max: number;
  limitMessage: string;
  hint: ReactNode;
  empty: string;
  disabled: boolean;
  testId: string;
  onChange: (names: string[]) => void;
}) {
  const labelId = useId();
  const hintId = useId();
  const atLimit = selected.length >= max;

  function toggle(name: string, checked: boolean) {
    if (checked) {
      if (selected.includes(name) || selected.length >= max) return;
      onChange([...selected, name]);
    } else {
      onChange(selected.filter(item => item !== name));
    }
  }

  return (
    <div
      role="group"
      aria-labelledby={labelId}
      aria-describedby={hintId}
      data-testid={testId}
      className="grid min-w-0 gap-2 sm:col-span-2"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span id={labelId} className="text-[13px] font-medium text-foreground">
          {label}
          <span className="ml-1 font-normal text-muted-foreground">(optional)</span>
        </span>
        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
          {selected.length}/{max}
        </span>
      </div>
      {options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {options.map(option => {
            const checked = selected.includes(option.name);
            const chipDisabled = disabled || (!checked && atLimit);
            return (
              <label
                key={option.name}
                title={
                  !checked && atLimit
                    ? limitMessage
                    : option.kind
                      ? `${RESOURCE_KINDS[option.kind].label} ${option.name}`
                      : `No Service or Job named ${option.name} exists in this Environment. Clear it to remove it.`
                }
                className={cn(
                  'relative inline-flex h-7 min-w-0 max-w-full cursor-pointer select-none items-center gap-1.5 rounded-lg border px-2 font-mono text-xs font-medium transition-colors',
                  'has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/30',
                  checked
                    ? 'border-primary/40 bg-primary/[0.08] text-foreground'
                    : 'border-border text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                  !option.kind && 'border-dashed',
                  chipDisabled && 'cursor-not-allowed opacity-60',
                )}
              >
                <input
                  type="checkbox"
                  className="absolute inset-0 size-full cursor-pointer appearance-none rounded-lg opacity-0 disabled:cursor-not-allowed"
                  checked={checked}
                  disabled={chipDisabled}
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
      {atLimit && options.length > max && (
        <p className="text-xs leading-relaxed text-muted-foreground" role="status" data-testid={`${testId}-limit`}>
          {limitMessage}
        </p>
      )}
      <span id={hintId} className="text-xs leading-relaxed text-muted-foreground">
        {options.length > 0 ? hint : empty}
      </span>
    </div>
  );
}

function PushTargetPicker({
  options,
  selected,
  disabled,
  onChange,
}: {
  options: readonly WorkloadOption[];
  selected: readonly TopicPushFormRow[];
  disabled: boolean;
  onChange: (rows: TopicPushFormRow[]) => void;
}) {
  const labelId = useId();
  const hintId = useId();
  const selectedNames = selected.map(row => row.service);
  const atLimit = selected.length >= TOPIC_LIMITS.maxPush;
  const limitMessage = `Choose up to ${TOPIC_LIMITS.maxPush} services, by name, that get each message.`;

  function toggle(service: string, checked: boolean) {
    if (checked) {
      if (selectedNames.includes(service) || selected.length >= TOPIC_LIMITS.maxPush) return;
      onChange([...selected, { service, path: '' }]);
    } else {
      onChange(selected.filter(row => row.service !== service));
    }
  }

  function updatePath(service: string, path: string) {
    onChange(selected.map(row => (row.service === service ? { ...row, path } : row)));
  }

  return (
    <div
      role="group"
      aria-labelledby={labelId}
      aria-describedby={hintId}
      data-testid="topic-push"
      className="grid min-w-0 gap-2 sm:col-span-2"
    >
      <div className="flex flex-wrap items-baseline justify-between gap-2">
        <span id={labelId} className="text-[13px] font-medium text-foreground">
          Services that get each message
          <span className="ml-1 font-normal text-muted-foreground">(optional)</span>
        </span>
        <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
          {selected.length}/{TOPIC_LIMITS.maxPush}
        </span>
      </div>
      {options.length > 0 && (
        <div className="flex flex-wrap gap-1.5">
          {options.map(option => {
            const checked = selectedNames.includes(option.name);
            const chipDisabled = disabled || (!checked && atLimit);
            return (
              <label
                key={option.name}
                title={
                  !checked && atLimit
                    ? limitMessage
                    : option.kind
                      ? `Service ${option.name}`
                      : `No Service named ${option.name} exists in this Environment. Clear it to remove it.`
                }
                className={cn(
                  'relative inline-flex h-7 min-w-0 max-w-full cursor-pointer select-none items-center gap-1.5 rounded-lg border px-2 font-mono text-xs font-medium transition-colors',
                  'has-focus-visible:border-ring has-focus-visible:ring-3 has-focus-visible:ring-ring/30',
                  checked
                    ? 'border-primary/40 bg-primary/[0.08] text-foreground'
                    : 'border-border text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                  !option.kind && 'border-dashed',
                  chipDisabled && 'cursor-not-allowed opacity-60',
                )}
              >
                <input
                  type="checkbox"
                  className="absolute inset-0 size-full cursor-pointer appearance-none rounded-lg opacity-0 disabled:cursor-not-allowed"
                  checked={checked}
                  disabled={chipDisabled}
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
                  ? <KindIcon kind="service" size={12} className="shrink-0 text-muted-foreground" />
                  : <span className="shrink-0 font-sans text-[10px] font-medium text-warning">removed</span>}
              </label>
            );
          })}
        </div>
      )}
      {selected.length > 0 && (
        <div className="grid gap-2 rounded-xl border border-border bg-muted/20 p-3">
          {selected.map(row => {
            const trimmed = row.path.trim();
            const pathProblem = trimmed !== '' && trimmed !== '/' ? topicPushPathProblem(trimmed) : null;
            return (
              <div key={row.service} className="grid gap-1">
                <label className="grid gap-1 text-xs font-medium text-foreground sm:grid-cols-[minmax(0,1fr)_minmax(0,1.5fr)] sm:items-center sm:gap-2">
                  <span className="truncate font-mono">{row.service} path</span>
                  <Input
                    aria-label={`Path for ${row.service}`}
                    value={row.path}
                    placeholder="/"
                    disabled={disabled}
                    autoComplete="off"
                    autoCapitalize="none"
                    spellCheck={false}
                    aria-invalid={pathProblem !== null || undefined}
                    className={MONO_INPUT}
                    onChange={event => updatePath(row.service, event.target.value)}
                  />
                </label>
                {pathProblem && (
                  <p className="text-xs text-destructive" role="alert" data-testid={`push-path-error-${row.service}`}>
                    {pathProblem}
                  </p>
                )}
              </div>
            );
          })}
        </div>
      )}
      {atLimit && options.length > TOPIC_LIMITS.maxPush && (
        <p className="text-xs leading-relaxed text-muted-foreground" role="status" data-testid="topic-push-limit">
          {limitMessage}
        </p>
      )}
      <span id={hintId} className="text-xs leading-relaxed text-muted-foreground">
        {options.length > 0
          ? 'Pub/Sub sends each message to the service as an HTTPS POST, signed in with an account Soldeck creates for deliveries. This works for Internal services too. Leave the path blank to use /.'
          : 'There are no Soldeck-created services in this environment yet. Create a service first, then edit this topic to send it messages.'}
      </span>
    </div>
  );
}

export function TopicFormFields({
  values,
  workloadOptions,
  serviceOptions,
  disabled,
  onChange,
}: {
  values: TopicFormValues;
  workloadOptions: readonly WorkloadOption[];
  serviceOptions: readonly WorkloadOption[];
  disabled: boolean;
  onChange: (patch: Partial<TopicFormValues>) => void;
}) {
  const safeName = values.name.trim() || 'name';
  const topicVar = topicEnvVarName(safeName);
  const subVar = subscriptionEnvVarName(safeName);
  const assignedVariables = topicWorkloadVariables(values);

  return (
    <>
      <WorkloadChips
        label="Services and jobs that may publish"
        options={workloadOptions}
        selected={values.publishers}
        max={TOPIC_LIMITS.maxPublishers}
        limitMessage={`Choose up to ${TOPIC_LIMITS.maxPublishers} services or jobs, by name, that may publish to this topic.`}
        hint={<>
          Each chosen service or job may publish to this topic and gets its path in{' '}
          <span className="font-mono text-foreground">{topicVar}</span>. That workload is updated by the same change.
        </>}
        empty="There are no Soldeck-created services or jobs in this environment yet. Create one first, then edit this topic to let it publish."
        disabled={disabled}
        testId="topic-publishers"
        onChange={publishers => onChange({ publishers })}
      />

      <PushTargetPicker
        options={serviceOptions}
        selected={values.push}
        disabled={disabled}
        onChange={push => onChange({ push })}
      />

      <WorkloadChips
        label="Services and jobs that fetch messages themselves"
        options={workloadOptions}
        selected={values.pullers}
        max={TOPIC_LIMITS.maxPullers}
        limitMessage={`Choose up to ${TOPIC_LIMITS.maxPullers} services or jobs, by name, that fetch messages from this topic.`}
        hint={<>
          Each chosen service or job gets its own subscription and its path in{' '}
          <span className="font-mono text-foreground">{subVar}</span>. That workload is updated by the same change.
        </>}
        empty="There are no Soldeck-created services or jobs in this environment yet. Create one first, then edit this topic to let it fetch messages."
        disabled={disabled}
        testId="topic-pullers"
        onChange={pullers => onChange({ pullers })}
      />

      {assignedVariables.length > 0 && (
        <div
          className="grid gap-1.5 rounded-xl border border-border bg-muted/30 p-3 text-xs sm:col-span-2"
          data-testid="topic-variables-summary"
        >
          <p className="font-medium text-foreground">Variables Soldeck sets on these workloads</p>
          <ul className="grid gap-1 text-muted-foreground">
            {assignedVariables.map(entry => (
              <li key={entry.workload}>
                <span className="font-mono text-foreground">{entry.workload}</span>:{' '}
                <span className="break-all font-mono text-foreground">{entry.variables.join(', ')}</span>
              </li>
            ))}
          </ul>
          <p className="text-muted-foreground">
            Each chosen service or job is updated by the same change to receive its variables.
          </p>
        </div>
      )}

      <div className="grid gap-1.5 rounded-xl border border-border bg-card/50 p-3 text-xs leading-relaxed text-muted-foreground sm:col-span-2">
        <p data-testid="topic-delivery-settings">
          <span className="font-medium text-foreground">Delivery settings:</span>{' '}
          {TOPIC_DELIVERY_SETTINGS_LINE}
        </p>
        <p data-testid="topic-cost-line">
          <span className="font-medium text-foreground">Cost:</span>{' '}
          {TOPIC_COST_LINE}
        </p>
      </div>
    </>
  );
}
