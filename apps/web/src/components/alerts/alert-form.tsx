'use client';

/**
 * Create and edit form for a Cloud Monitoring alert inside the workspace resource form sheet.
 * Kept in its own file so resource-form.tsx stays well below the 1,000-line ceiling.
 */
import { useId, useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { LoaderCircle, ShieldCheck, Workflow } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOptGroup, NativeSelectOption } from '@/components/ui/native-select';
import { Textarea } from '@/components/ui/textarea';
import { useProjectAccess } from '@/components/project-access';
import { errorMessage, isOverrideCancelled } from '@/lib/api';
import { sameManagedSpec } from '../../../../../packages/core/src/managed-edits';
import {
  ALERT_CONDITIONS,
  MAX_ALERT_EMAILS,
  alertConditionsFor,
  type AlertConditionId,
  type AlertTargetType,
} from '../../../../../packages/core/src/alerts';
import { Field, InlineAlert, KindIcon } from '@/components/workspace/primitives';
import { SheetHeading } from '@/components/workspace/sheet-heading';
import { MONO_INPUT } from '@/components/workspace/resource-form-controls';
import { NAME_PATTERN_ATTRIBUTE } from '@/components/workspace/resource-form-model';
import { useWorkspace, type ResourceFormState } from '@/components/workspace/workspace-context';
import {
  ALERT_COST_NOTE,
  ALERT_CREATE_DESCRIPTION,
  ALERT_LIMITS,
  alertGate,
  countEnvironmentAlerts,
  decodeAlertTarget,
  defaultConditionForTarget,
  encodeAlertTarget,
  initialAlertValues,
  parseAlertEmails,
  parseAlertFormValues,
  uptimeProblemForService,
  type AlertFormValues,
  type AlertTargetOption,
} from './alert-form-model';

const TARGET_GROUPS: readonly { type: AlertTargetType; label: string }[] = [
  { type: 'service', label: 'Services' },
  { type: 'job', label: 'Jobs' },
  { type: 'database', label: 'Databases' },
];

export function AlertForm({
  state,
  submitting,
  setSubmitting,
  intro,
  onClose,
}: {
  state: ResourceFormState;
  submitting: boolean;
  setSubmitting: (submitting: boolean) => void;
  intro?: ReactNode;
  onClose?: () => void;
}) {
  const {
    managed, environment, protectedEnvironment, locked, lockReason, saveResource, closeForm: closeWorkspaceForm,
  } = useWorkspace();
  const closeForm = onClose ?? closeWorkspaceForm;
  const { gate } = useProjectAccess();
  const { resource } = state;
  const editing = resource !== undefined;

  const targetOptions = useMemo<AlertTargetOption[]>(() => {
    const byKey = new Map<string, AlertTargetOption>();
    for (const item of managed) {
      if (item.releasedAt || item.adoption) continue;
      if (item.resourceType === 'service' || item.resourceType === 'job' || item.resourceType === 'database') {
        const key = encodeAlertTarget(item.resourceType, item.name);
        if (!byKey.has(key)) {
          byKey.set(key, {
            type: item.resourceType,
            name: item.name,
            ...(item.resourceType === 'service' ? { serviceSpec: item.spec } : {}),
          });
        }
      }
    }
    const savedSpec = resource?.managed?.spec ?? state.initialSpec;
    const savedTarget = savedSpec?.target && typeof savedSpec.target === 'object'
      ? (savedSpec.target as { type?: unknown; name?: unknown })
      : null;
    if (
      savedTarget
      && (savedTarget.type === 'service' || savedTarget.type === 'job' || savedTarget.type === 'database')
      && typeof savedTarget.name === 'string'
      && savedTarget.name
    ) {
      const key = encodeAlertTarget(savedTarget.type, savedTarget.name);
      if (!byKey.has(key)) {
        byKey.set(key, { type: savedTarget.type, name: savedTarget.name, removed: true });
      }
    }
    return [...byKey.values()].sort((a, b) => a.name.localeCompare(b.name));
  }, [managed, resource?.managed?.spec, state.initialSpec]);

  const [values, setValues] = useState<AlertFormValues>(() =>
    initialAlertValues(resource, state.initialSpec, targetOptions),
  );
  const [error, setError] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  const emailsId = useId();

  const selectedTarget = decodeAlertTarget(values.targetKey);
  const selectedOption = selectedTarget
    ? targetOptions.find(option => option.type === selectedTarget.type && option.name === selectedTarget.name)
    : undefined;
  const availableConditions = selectedTarget ? alertConditionsFor(selectedTarget.type) : [];
  const uptimeDisabledReason = selectedTarget?.type === 'service'
    ? uptimeProblemForService(selectedOption?.serviceSpec)
    : null;
  const conditionMeta = values.condition ? ALERT_CONDITIONS[values.condition] : undefined;

  const deniedReason = alertGate(gate);
  const alertCount = countEnvironmentAlerts(managed);
  const atAlertLimit = !editing && alertCount >= ALERT_LIMITS.maxAlertsPerEnvironment;
  const alertLimitMessage =
    `An environment can have at most ${ALERT_LIMITS.maxAlertsPerEnvironment} alerts. Delete an alert first, or use another environment.`;
  const name = values.name;
  const managedTwin = !editing && managed.some(item => item.resourceType === 'alert' && !item.releasedAt && item.name === name);
  const storedSpec = resource?.managed?.spec;
  const parsed = parseAlertFormValues(values, { targetServiceSpec: selectedOption?.serviceSpec });
  const parsedSpec = 'spec' in parsed ? parsed.spec : null;
  const unchanged = editing && parsedSpec !== null && resource.managed?.status === 'healthy' && sameManagedSpec(parsedSpec, storedSpec);

  const noTargets = !editing && targetOptions.length === 0;
  const controlsDisabled = submitting || deniedReason !== null || atAlertLimit;
  const submitBlockedReason = deniedReason ?? (atAlertLimit ? alertLimitMessage : null) ?? (locked ? lockReason : null);
  const emailList = parseAlertEmails(values.emails);

  function update(patch: Partial<AlertFormValues>) {
    setValues(current => ({ ...current, ...patch }));
  }

  function handleTargetChange(nextKey: string) {
    const nextTarget = decodeAlertTarget(nextKey);
    const nextOption = nextTarget
      ? targetOptions.find(option => option.type === nextTarget.type && option.name === nextTarget.name)
      : undefined;
    const nextCondition = nextTarget
      ? defaultConditionForTarget(nextTarget.type, nextOption?.serviceSpec)
      : '';
    update({
      targetKey: nextKey,
      condition: nextCondition,
      threshold: '',
      path: '',
    });
  }

  function handleConditionChange(nextCondition: AlertConditionId) {
    update({
      condition: nextCondition,
      threshold: '',
      path: ALERT_CONDITIONS[nextCondition].takesPath ? values.path : '',
    });
  }

  function fail(message: string) {
    setError(message);
    scroller.current?.scrollTo({ top: 0 });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || locked || deniedReason !== null) return;
    if (atAlertLimit) {
      fail(alertLimitMessage);
      return;
    }
    if (managedTwin) {
      fail(`The name "${name}" is already in use for an alert.`);
      return;
    }
    if ('problem' in parsed) {
      fail(parsed.problem);
      return;
    }
    if (unchanged) {
      fail('Nothing changed. Edit a setting before saving, or close this sheet.');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const saved = await saveResource('alert', parsed.spec as unknown as Record<string, unknown>);
      const changeId = typeof saved?.change?.id === 'string' ? saved.change.id : null;
      if (changeId && state.onSaved) {
        await state.onSaved(changeId);
      }
      closeForm();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      fail(errorMessage(failure, 'Could not save this Alert. Try again.'));
    } finally {
      setSubmitting(false);
    }
  }

  const nameHint = editing
    ? 'The name cannot be changed after creation.'
    : managedTwin
      ? <span className="text-destructive">The name &quot;{name}&quot; is already in use for an alert.</span>
      : 'Up to 48 lowercase letters, numbers or hyphens, starting with a letter.';

  const targetHint = editing
    ? 'The watched resource cannot be changed after creation.'
    : noTargets
      ? 'There are no services, jobs or databases in this environment yet. Create one first, then add an alert for it.'
      : 'Choose a service, job or database Soldeck created in this environment.';

  return (
    <form onSubmit={event => void submit(event)} className="flex min-h-0 flex-1 flex-col">
      <SheetHeading
        className="border-b border-border px-6 py-5 pr-16"
        icon={<KindIcon kind="alert" size={17} />}
        title={editing ? <>Edit <span className="font-mono">{resource.name}</span></> : 'New Alert'}
        description={editing
          ? `Change the condition, threshold or recipients for this Alert in ${environment.name}.`
          : ALERT_CREATE_DESCRIPTION}
      />

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="grid gap-5">
          {intro}
          {error && <InlineAlert title={editing ? `Could not save ${resource.name}` : 'Could not create this Alert'}>{error}</InlineAlert>}
          {deniedReason && (
            <InlineAlert tone="warning" title="Permission required">
              <span data-testid="alert-denied">{deniedReason}</span>
            </InlineAlert>
          )}
          {atAlertLimit && (
            <InlineAlert tone="warning" title="Alert limit reached">
              <span data-testid="alert-env-limit">{alertLimitMessage}</span>
            </InlineAlert>
          )}
          {locked && (
            <InlineAlert tone="warning" title="Changes are paused">
              {lockReason} You can save this Alert once that finishes.
            </InlineAlert>
          )}

          <div className="grid items-start gap-x-4 gap-y-5 sm:grid-cols-2">
            <Field label="Name" hint={nameHint} className="sm:col-span-2">
              <Input
                value={name}
                onChange={event => update({ name: event.target.value })}
                readOnly={editing}
                disabled={!editing && controlsDisabled}
                tabIndex={editing ? -1 : undefined}
                required
                maxLength={48}
                pattern={NAME_PATTERN_ATTRIBUTE}
                title="Lowercase letters, numbers and hyphens. Start with a letter and end with a letter or number."
                placeholder="api-errors"
                aria-invalid={managedTwin || undefined}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                className={cn(MONO_INPUT, editing && 'cursor-default text-muted-foreground focus-visible:ring-0')}
              />
            </Field>

            <Field label="What to watch" hint={targetHint} className="sm:col-span-2">
              <NativeSelect
                value={values.targetKey}
                disabled={controlsDisabled || editing || noTargets}
                required
                onChange={event => handleTargetChange(event.target.value)}
              >
                <NativeSelectOption value="" disabled>
                  {noTargets ? 'No services, jobs or databases yet' : 'Choose a service, job or database'}
                </NativeSelectOption>
                {TARGET_GROUPS.map(group => {
                  const items = targetOptions.filter(option => option.type === group.type);
                  if (items.length === 0) return null;
                  return (
                    <NativeSelectOptGroup key={group.type} label={group.label}>
                      {items.map(option => (
                        <NativeSelectOption key={encodeAlertTarget(option.type, option.name)} value={encodeAlertTarget(option.type, option.name)}>
                          {option.removed ? `${option.name} (removed)` : option.name}
                        </NativeSelectOption>
                      ))}
                    </NativeSelectOptGroup>
                  );
                })}
              </NativeSelect>
            </Field>

            <Field
              label="Condition"
              hint={
                <span className="grid gap-1">
                  {conditionMeta && <span data-testid="alert-condition-description">{conditionMeta.description}</span>}
                  {uptimeDisabledReason && (
                    <span data-testid="uptime-disabled-reason">{uptimeDisabledReason}</span>
                  )}
                </span>
              }
              className="sm:col-span-2"
            >
              <NativeSelect
                value={values.condition}
                disabled={controlsDisabled || !selectedTarget}
                required
                onChange={event => handleConditionChange(event.target.value as AlertConditionId)}
              >
                {!selectedTarget && <NativeSelectOption value="" disabled>Choose what to watch first</NativeSelectOption>}
                {availableConditions.map(id => {
                  const disabledOption = id === 'uptime' && uptimeDisabledReason !== null;
                  return (
                    <NativeSelectOption key={id} value={id} disabled={disabledOption}>
                      {ALERT_CONDITIONS[id].label}
                    </NativeSelectOption>
                  );
                })}
              </NativeSelect>
            </Field>

            {conditionMeta?.threshold && (
              <Field
                label={`Threshold (${conditionMeta.threshold.unit})`}
                optional
                hint={`Default: ${conditionMeta.threshold.defaultValue} ${conditionMeta.threshold.unit} (between ${conditionMeta.threshold.min} and ${conditionMeta.threshold.max}). Leave blank to use the default.`}
                className="sm:col-span-2"
              >
                <Input
                  type="number"
                  inputMode="numeric"
                  min={conditionMeta.threshold.min}
                  max={conditionMeta.threshold.max}
                  step={1}
                  value={values.threshold}
                  placeholder={String(conditionMeta.threshold.defaultValue)}
                  disabled={controlsDisabled}
                  onChange={event => update({ threshold: event.target.value })}
                  className={MONO_INPUT}
                />
              </Field>
            )}

            {conditionMeta?.takesPath && (
              <Field
                label="Path"
                optional
                hint="Path on the service to check. Leave blank to check /."
                className="sm:col-span-2"
              >
                <Input
                  value={values.path}
                  placeholder="/"
                  disabled={controlsDisabled}
                  autoComplete="off"
                  autoCapitalize="none"
                  spellCheck={false}
                  onChange={event => update({ path: event.target.value })}
                  className={MONO_INPUT}
                />
              </Field>
            )}

            <div className="grid min-w-0 gap-1.5 sm:col-span-2">
              <div className="flex flex-wrap items-baseline justify-between gap-2">
                <label htmlFor={emailsId} className="text-[13px] font-medium text-foreground">
                  Email addresses
                </label>
                <span className="font-mono text-[11px] tabular-nums text-muted-foreground">
                  {emailList.length}/{MAX_ALERT_EMAILS}
                </span>
              </div>
              <Textarea
                id={emailsId}
                rows={3}
                value={values.emails}
                disabled={controlsDisabled}
                required
                placeholder={'ops@example.com\nme@example.com'}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                onChange={event => update({ emails: event.target.value })}
                className={cn(MONO_INPUT, 'min-h-[4.5rem] leading-relaxed')}
              />
              <span className="text-xs leading-relaxed text-muted-foreground">
                1 to {MAX_ALERT_EMAILS} email addresses, one per line. Google Cloud Monitoring sends the alert emails directly.
              </span>
            </div>
          </div>

          <div className="grid gap-1.5 rounded-xl border border-border bg-card/50 p-3 text-xs leading-relaxed text-muted-foreground">
            <p data-testid="alert-cost-line">
              <span className="font-medium text-foreground">Cost:</span>{' '}
              {ALERT_COST_NOTE}
            </p>
          </div>
        </div>
      </div>

      <div className="grid gap-3.5 border-t border-border px-6 py-4">
        <p className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
          {protectedEnvironment
            ? <ShieldCheck size={14} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            : <Workflow size={14} className="mt-0.5 shrink-0 text-muted-foreground" aria-hidden="true" />}
          <span>
            {protectedEnvironment
              ? <><span className="font-medium text-foreground">{environment.name}</span> is a Protected Environment. Soldeck prepares a preview of changes, then waits for your typed approval on the Activity tab before anything is applied.</>
              : environment.reviewChanges === true
                ? 'Soldeck prepares a preview of changes, then waits for you to apply it on the Activity tab. Nothing changes in Google Cloud before that.'
                : 'Soldeck prepares a preview of changes and applies it as soon as it is ready, unless it would undo something changed outside Soldeck: then it waits for you. Follow its progress on the Activity tab.'}
          </span>
        </p>
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="ghost" disabled={submitting} onClick={closeForm}>Cancel</Button>
          <span title={submitBlockedReason ?? undefined} className={cn('inline-flex', submitBlockedReason && 'cursor-not-allowed')}>
            <Button
              type="submit"
              disabled={submitting || locked || deniedReason !== null || atAlertLimit}
              aria-busy={submitting || undefined}
            >
              {submitting && <LoaderCircle className="animate-spin" aria-hidden="true" />}
              {submitting ? 'Preparing preview…' : editing ? 'Save changes' : 'Create Alert'}
            </Button>
          </span>
        </div>
      </div>
    </form>
  );
}
