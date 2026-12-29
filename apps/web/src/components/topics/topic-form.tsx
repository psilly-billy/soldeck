'use client';

/**
 * Create and edit form for a Pub/Sub topic inside the workspace resource form sheet.
 * Kept in its own file so resource-form.tsx stays well below the 1,000-line ceiling.
 */
import { useRef, useState, type FormEvent, type ReactNode } from 'react';
import { LoaderCircle, ShieldCheck, Workflow } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { useProjectAccess } from '@/components/project-access';
import { errorMessage, isOverrideCancelled } from '@/lib/api';
import { sameManagedSpec } from '../../../../../packages/core/src/managed-edits';
import { TOPIC_LIMITS } from '../../../../../packages/core/src/topics';
import { Field, InlineAlert, KindIcon } from '@/components/workspace/primitives';
import { SheetHeading } from '@/components/workspace/sheet-heading';
import { MONO_INPUT } from '@/components/workspace/resource-form-controls';
import { NAME_PATTERN_ATTRIBUTE } from '@/components/workspace/resource-form-model';
import type { WorkloadOption } from '@/components/workspace/resource-form-bindings';
import { useWorkspace, type ResourceFormState } from '@/components/workspace/workspace-context';
import {
  TOPIC_CREATE_DESCRIPTION,
  countEnvironmentTopics,
  initialTopicValues,
  parseTopicFormValues,
  type TopicFormValues,
} from './topic-form-model';
import { TopicFormFields, topicGate } from './topic-form-fields';

export function TopicForm({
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

  const [values, setValues] = useState<TopicFormValues>(() => initialTopicValues(resource, state.initialSpec));
  const [error, setError] = useState('');
  const scroller = useRef<HTMLDivElement>(null);

  // Names already chosen when the sheet opened stay listed even if that workload was removed.
  const [initialPublishers] = useState(values.publishers);
  const [initialPushServices] = useState(() => values.push.map(row => row.service));
  const [initialPullers] = useState(values.pullers);

  const workloads = new Map<string, WorkloadOption>();
  const services = new Map<string, WorkloadOption>();
  for (const item of managed) {
    if (item.releasedAt || item.adoption) continue;
    if (item.resourceType === 'service' || item.resourceType === 'job') {
      if (!workloads.has(item.name)) workloads.set(item.name, { name: item.name, kind: item.resourceType });
    }
    if (item.resourceType === 'service' && !services.has(item.name)) {
      services.set(item.name, { name: item.name, kind: 'service' });
    }
  }
  for (const name of [...initialPublishers, ...initialPullers]) {
    if (!workloads.has(name)) workloads.set(name, { name, kind: null });
  }
  for (const name of initialPushServices) {
    if (!services.has(name)) services.set(name, { name, kind: null });
  }
  const workloadOptions = [...workloads.values()].sort((a, b) => a.name.localeCompare(b.name));
  const serviceOptions = [...services.values()].sort((a, b) => a.name.localeCompare(b.name));

  const deniedReason = topicGate(gate);
  const topicCount = countEnvironmentTopics(managed);
  const atTopicLimit = !editing && topicCount >= TOPIC_LIMITS.maxTopicsPerEnvironment;
  const topicLimitMessage =
    `An environment can have at most ${TOPIC_LIMITS.maxTopicsPerEnvironment} topics. Delete a topic first, or use another environment.`;

  const name = values.name;
  const managedTwin = !editing && managed.some(item => item.resourceType === 'topic' && !item.releasedAt && item.name === name);
  const storedSpec = resource?.managed?.spec;
  const parsed = parseTopicFormValues(values);
  const parsedSpec = 'spec' in parsed ? parsed.spec : null;
  const unchanged = editing && parsedSpec !== null && resource.managed?.status === 'healthy' && sameManagedSpec(parsedSpec, storedSpec);

  const controlsDisabled = submitting || deniedReason !== null || atTopicLimit;
  const submitBlockedReason = deniedReason ?? (atTopicLimit ? topicLimitMessage : null) ?? (locked ? lockReason : null);

  function update(patch: Partial<TopicFormValues>) {
    setValues(current => ({ ...current, ...patch }));
  }

  function fail(message: string) {
    setError(message);
    scroller.current?.scrollTo({ top: 0 });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || locked || deniedReason !== null) return;
    if (atTopicLimit) {
      fail(topicLimitMessage);
      return;
    }
    if (managedTwin) {
      fail(`The name "${name}" is already in use for a topic.`);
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
      const saved = await saveResource('topic', parsed.spec as unknown as Record<string, unknown>);
      const changeId = typeof saved?.change?.id === 'string' ? saved.change.id : null;
      if (changeId && state.onSaved) {
        await state.onSaved(changeId);
      }
      closeForm();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      fail(errorMessage(failure, 'Could not save this Topic. Try again.'));
    } finally {
      setSubmitting(false);
    }
  }

  const nameHint = editing
    ? 'The name cannot be changed after creation.'
    : managedTwin
      ? <span className="text-destructive">The name &quot;{name}&quot; is already in use for a topic.</span>
      : '3 to 48 lowercase letters, numbers or hyphens, starting with a letter. Cannot start with "goog".';

  return (
    <form onSubmit={event => void submit(event)} className="flex min-h-0 flex-1 flex-col">
      <SheetHeading
        className="border-b border-border px-6 py-5 pr-16"
        icon={<KindIcon kind="topic" size={17} />}
        title={editing ? <>Edit <span className="font-mono">{resource.name}</span></> : 'New Topic'}
        description={editing
          ? `Change who may publish to this Topic and where its messages go in ${environment.name}.`
          : TOPIC_CREATE_DESCRIPTION}
      />

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="grid gap-5">
          {intro}
          {error && <InlineAlert title={editing ? `Could not save ${resource.name}` : 'Could not create this Topic'}>{error}</InlineAlert>}
          {deniedReason && (
            <InlineAlert tone="warning" title="Permission required">
              <span data-testid="topic-denied">{deniedReason}</span>
            </InlineAlert>
          )}
          {atTopicLimit && (
            <InlineAlert tone="warning" title="Topic limit reached">
              <span data-testid="topic-env-limit">{topicLimitMessage}</span>
            </InlineAlert>
          )}
          {locked && (
            <InlineAlert tone="warning" title="Changes are paused">
              {lockReason} You can save this Topic once that finishes.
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
                minLength={3}
                maxLength={48}
                pattern={NAME_PATTERN_ATTRIBUTE}
                title="3 to 48 lowercase letters, numbers or hyphens. Start with a letter and end with a letter or number."
                placeholder="orders"
                aria-invalid={managedTwin || undefined}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                className={cn(MONO_INPUT, editing && 'cursor-default text-muted-foreground focus-visible:ring-0')}
              />
            </Field>

            <TopicFormFields
              values={values}
              workloadOptions={workloadOptions}
              serviceOptions={serviceOptions}
              disabled={controlsDisabled}
              onChange={update}
            />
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
              disabled={submitting || locked || deniedReason !== null || atTopicLimit}
              aria-busy={submitting || undefined}
            >
              {submitting && <LoaderCircle className="animate-spin" aria-hidden="true" />}
              {submitting ? 'Preparing preview…' : editing ? 'Save changes' : 'Create Topic'}
            </Button>
          </span>
        </div>
      </div>
    </form>
  );
}
