'use client';

import { useMemo, useRef, useState, type FormEvent, type ReactNode } from 'react';
import { LoaderCircle, ShieldCheck, Workflow } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import {
  DATABASE_ENGINES,
  DATABASE_ENGINE_CHANGE_MESSAGE,
  DATABASE_VERSION_OPTIONS,
  DEFAULT_DATABASE_VERSIONS,
  databaseEngine,
  databaseEngineLabel,
  databaseVersionLabel,
  mysqlMajorVersion,
} from '../../../../../packages/core/src/database-engines';
import {
  postgresMajorVersion,
  secretNameProblem,
  secretVariableName,
  type BucketSpec,
  type JobSpec,
} from '../../../../../packages/core/src/managed-extras';
import {
  bucketEditRisks, jobEditRisks, sameManagedSpec, type EditRisk,
} from '../../../../../packages/core/src/managed-edits';
import { PROJECT_IAM_PERMISSION, savePermissions } from '../../../../../packages/core/src/engine-permissions';
import { PRIVATE_DNS_ZONE_PERMISSION, PRIVATE_NETWORK_PERMISSIONS } from '../../../../../packages/core/src/gcp-permissions';
import { serviceUrlEnvVarName } from '../../../../../packages/core/src/managed-resources';
import {
  PRIVATE_CALLS_NOTE, environmentHasPrivateServiceCalls, serviceCallsArePrivate,
} from '../../../../../packages/core/src/private-service-calls';
import { DEFAULT_SCHEDULE_TIME_ZONE, scheduleTimeZones } from '../../../../../packages/core/src/schedule-time-zones';
import { databaseTiersIn } from '../../../../../packages/core/src/cloud-sql-tiers';
import { useProjectAccess } from '@/components/project-access';
import { BucketSettingsFields, EditRiskConfirmations, JobRunSettingsFields, type SetField } from './job-bucket-fields';
import { Textarea } from '@/components/ui/textarea';
import { errorMessage, isOverrideCancelled } from '@/lib/api';
import {
  RESOURCE_KINDS,
  bucketStorageClasses,
  cpuPresets,
  databaseTiers,
  memoryPresets,
  memoryPresetsFor,
} from './model';
import { Field, InlineAlert, KindIcon } from './primitives';
import { CostEstimatePanel } from './cost-estimate-panel';
import { ServiceEnvFields } from './service-env-fields';
import { ExposureChoice } from '@/components/services/exposure-choice';
import { ServiceDomainFields, domainsGate } from '@/components/services/service-domain-fields';
import { FirewallRulesSection } from '@/components/services/firewall-rules-section';
import { firewallGate, hasFirewallSettings, reconcileFirewallWithDomains } from '@/components/services/firewall-rules-model';
import { CdnSection } from '@/components/services/cdn-section';
import { firewallCdnRefusal, reconcileCdn, type CdnClearedReason } from '@/components/services/cdn-model';
import {
  PUBLIC_ACCESS_STATEMENT, PUBLIC_EXPOSURE_PERMISSION, exposureFromSpec, publicExposureGate, turnsPublicOn,
} from '@/components/services/service-exposure';
import { specList, specNumber, specText, storageClassLabel } from './resource-list';
import { resolveBoundWorkloads } from './bound-workloads-model';
import { useWorkspace, type ResourceFormState } from './workspace-context';
import {
  initialValues, parseJobOrBucket, type FormValues, formDomains, wholeNumber, validate, buildSpec, pick, CREATE_DESCRIPTION,
  NAME_PATTERN_ATTRIBUTE, PLACEHOLDER, CRON_PATTERN_ATTRIBUTE, TIER_DETAIL, BINDING_HINT,
  nearestMemoryPreset, memoryHintForCpu, formatOptionList,
} from './resource-form-model';
import {
  type WorkloadOption, type ExternalDatabaseOption, ExternalDatabaseBindings, BoundWorkloads,
} from './resource-form-bindings';
import { SheetHeading } from './sheet-heading';
import { MONO_INPUT, ToggleRow } from './resource-form-controls';
import { DatabaseSettingsFields } from './database-settings-fields';
import { SecretVariableFields } from '@/components/secrets/secret-variable-fields';
import { secretVariablesProblem } from '@/components/secrets/secret-variables-model';
import { TopicForm } from '@/components/topics/topic-form';
import { AlertForm } from '@/components/alerts/alert-form';
import { topicEnvFor, topicVariableWords } from '../../../../../packages/core/src/topics';

export function ResourceForm(props: {
  state: ResourceFormState;
  submitting: boolean;
  setSubmitting: (submitting: boolean) => void;
  /** Shown above the fields, for example where the values come from (an AI agent's proposal). */
  intro?: ReactNode;
  /** Closes the sheet this form is in, when that is not the workspace's own form sheet. */
  onClose?: () => void;
}) {
  if (props.state.kind === 'topic') {
    return <TopicForm {...props} />;
  }
  if (props.state.kind === 'alert') {
    return <AlertForm {...props} />;
  }
  return <NonTopicResourceForm {...props} state={props.state as ResourceFormState & { kind: Exclude<ResourceFormState['kind'], 'topic' | 'alert'> }} />;
}

function NonTopicResourceForm({ state, submitting, setSubmitting, intro, onClose }: {
  state: ResourceFormState & { kind: Exclude<ResourceFormState['kind'], 'topic' | 'alert'> };
  submitting: boolean;
  setSubmitting: (submitting: boolean) => void;
  intro?: ReactNode;
  onClose?: () => void;
}) {
  const {
    managed, external, environment, target, protectedEnvironment, locked, lockReason, saveResource, closeForm: closeWorkspaceForm, liveDatabaseStates,
  } = useWorkspace();
  const closeForm = onClose ?? closeWorkspaceForm;
  const { gate, access, loading: accessLoading } = useProjectAccess();
  const checkingAccess = accessLoading && !access;
  const { kind, resource } = state;
  const { label } = RESOURCE_KINDS[kind];
  const editing = resource !== undefined;
  const isData = kind === 'database' || kind === 'secret' || kind === 'bucket';

  const [values, setValues] = useState(() => {
    const initial = initialValues(resource, state.initialSpec);
    // A new database where Cloud SQL offers no micro tier starts on the smallest tier it offers there.
    if (kind === 'database' && !resource && !databaseTiersIn(target.defaultRegion).includes(initial.tierPreset)) {
      initial.tierPreset = databaseTiersIn(target.defaultRegion)[0]!;
    }
    // "Remove binding": the removed workloads start unticked; saving is the normal reviewed edit.
    return state.unbind?.length
      ? { ...initial, boundWorkloads: initial.boundWorkloads.filter(name => !state.unbind?.includes(name)) }
      : initial;
  });
  const [error, setError] = useState('');
  const scroller = useRef<HTMLDivElement>(null);
  // Who can reach the service when the sheet opened: turning Public on needs the confirmation.
  const [initialExposure] = useState(() => (resource?.managed ? exposureFromSpec(resource.managed.spec) : null));
  const confirmsPublic = kind === 'service' && turnsPublicOn(values.exposure, initialExposure);

  // Job and Bucket: the risky changes in this edit (same rules as the server) and the user's confirmations.
  const [confirmedRisks, setConfirmedRisks] = useState<EditRisk[]>([]);
  const storedSpec = resource?.managed?.spec;
  const jobOrBucket = kind === 'job' || kind === 'bucket' ? parseJobOrBucket(kind, values, storedSpec) : null;
  const parsedSpec = jobOrBucket && 'spec' in jobOrBucket ? jobOrBucket.spec : null;
  const risks: EditRisk[] = !parsedSpec ? []
    : kind === 'bucket' ? bucketEditRisks(parsedSpec as BucketSpec, storedSpec ? [storedSpec as Partial<BucketSpec>] : [])
      : jobEditRisks(parsedSpec as JobSpec, storedSpec ? [storedSpec as Partial<JobSpec>] : []);
  const unconfirmed = risks.filter(risk => !confirmedRisks.includes(risk));
  // Saving the same configuration again would create an empty plan, so it is not offered.
  const unchanged = editing && parsedSpec !== null && resource.managed?.status === 'healthy' && sameManagedSpec(parsedSpec, storedSpec);

  function set<K extends keyof FormValues>(field: K, value: FormValues[K]) {
    setValues(current => ({ ...current, [field]: value }));
  }
  const setJobBucket: SetField = (field, value) => setValues(current => ({ ...current, [field]: value }));

  // Names bound when the sheet opened stay listed, even if that Service or Job is gone.
  const [initiallyBound] = useState(() => [...new Set([...values.boundWorkloads, ...(state.unbind ?? [])])]);
  // The same resolver as the Resources row and detail pages, so "removed" agrees everywhere.
  const workloads = new Map<string, WorkloadOption>();
  for (const item of managed) {
    if ((item.resourceType === 'service' || item.resourceType === 'job') && !item.releasedAt && !workloads.has(item.name)) {
      workloads.set(item.name, { name: item.name, kind: item.resourceType });
    }
  }
  for (const bound of resolveBoundWorkloads(initiallyBound, managed)) {
    if (!workloads.has(bound.name)) workloads.set(bound.name, { name: bound.name, kind: bound.kind });
  }
  const workloadOptions = [...workloads.values()].sort((a, b) => a.name.localeCompare(b.name));

  // Services that may call this one: the other services Soldeck created here, and any chosen before
  // (shown as removed when that service is gone).
  const [initialInvokers] = useState(values.invokers);
  const [hadDomains] = useState(values.domains.trim() !== '');
  const [hadFirewall] = useState(() => hasFirewallSettings(values.firewall));
  const [firewallClearedNotice, setFirewallClearedNotice] = useState(false);
  const [cdnClearedReason, setCdnClearedReason] = useState<CdnClearedReason | null>(null);
  const callers = new Map<string, WorkloadOption>();
  for (const item of managed) {
    if (item.resourceType === 'service' && !item.releasedAt && !item.adoption && item.name !== values.name) {
      callers.set(item.name, { name: item.name, kind: 'service' });
    }
  }
  for (const caller of initialInvokers) if (!callers.has(caller)) callers.set(caller, { name: caller, kind: null });
  const callerOptions = [...callers.values()].sort((a, b) => a.name.localeCompare(b.name));
  // Every applied resource of the environment Soldeck created (not released or adopted),
  // so savePermissions knows whether the private network and private DNS zone already exist.
  const appliedEnvironment = useMemo(
    () => managed
      .filter(item => !item.releasedAt && !item.adoption && item.appliedSpec != null)
      .map(item => ({ resourceType: item.resourceType, spec: { ...item.appliedSpec, name: item.name } })),
    [managed],
  );
  const envHasPrivateCalls = useMemo(() => environmentHasPrivateServiceCalls(appliedEnvironment), [appliedEnvironment]);
  const envHasNetwork = useMemo(
    () => envHasPrivateCalls || appliedEnvironment.some(item => item.resourceType === 'database'),
    [appliedEnvironment, envHasPrivateCalls],
  );
  const draftSpec = useMemo(() => buildSpec(kind, values), [kind, values]);
  const appliedSpec = resource?.managed?.appliedSpec;
  const neededPermissions = useMemo(() => savePermissions({
    kind,
    spec: draftSpec,
    applied: appliedSpec,
    environment: appliedEnvironment,
  }), [kind, draftSpec, appliedSpec, appliedEnvironment]);
  const saveDeniedReason = neededPermissions.length > 0 ? gate(neededPermissions) : null;
  const submitBlockedReason = (locked ? (lockReason ?? 'Changes are paused.') : null) ?? saveDeniedReason;
  // Allowing a service to call this one is an IAM grant on this service, as Public is.
  // Giving an Internal service the environment's first private caller also creates the private
  // DNS zone (and the private network if none exists yet). If callers are already selected (for
  // example after switching from Authenticated to Internal), keep the field usable so they can
  // be unchecked while Save stays gated by savePermissions.
  const privateCallerExtraPermissions = kind === 'service' && values.exposure === 'internal' && !envHasPrivateCalls && values.invokers.length === 0
    ? [PRIVATE_DNS_ZONE_PERMISSION, ...(envHasNetwork ? [] : [PRIVATE_NETWORK_PERMISSIONS[0]!])]
    : [];
  const callersReason = privateCallerExtraPermissions.length > 0
    ? gate([PUBLIC_EXPOSURE_PERMISSION, ...privateCallerExtraPermissions])
    : publicExposureGate(gate);
  // Attaching a service or job to a database updates the project IAM policy. Keep existing
  // bindings selectable so they can still be removed; Save stays gated by savePermissions when
  // a new workload is ticked.
  const databaseBindDeniedReason = kind === 'database' && !checkingAccess ? gate(PROJECT_IAM_PERMISSION) : null;
  // Services that call an Internal service reach it through the environment's private network.
  const privateCalls = kind === 'service' && serviceCallsArePrivate({
    ingress: values.exposure === 'internal' ? 'private' : 'public',
    invokers: values.invokers,
  });
  // Each newly chosen caller gets a new variable (and, for an Internal service, connects to the
  // private network), so it changes too (a new revision, which the preview describes).
  const addedCallers = values.invokers.filter(
    caller => !initialInvokers.includes(caller) && callers.get(caller)?.kind === 'service',
  );
  // Existing callers whose private network connection changes when this service switches to or from Internal.
  const networkChangedCallers = initialExposure !== null && (initialExposure === 'internal') !== (values.exposure === 'internal')
    ? values.invokers.filter(caller => initialInvokers.includes(caller) && callers.get(caller)?.kind === 'service')
    : [];

  // External databases on the active Cloud Target plus any retained unresolved selections.
  const [initiallyBoundExternal] = useState(values.externalDatabaseIds);
  const externalDatabasesMap = new Map<string, ExternalDatabaseOption>();
  const knownExternalDatabaseIds = new Set<string>();
  for (const item of external) {
    if (item.resourceType === 'database' && item.cloudTargetId === target.id && !externalDatabasesMap.has(item.id)) {
      const version = specText(item.metadata?.databaseVersion);
      externalDatabasesMap.set(item.id, {
        id: item.id,
        name: item.nativeName,
        region: item.region,
        ...(version ? { version: databaseVersionLabel(version) } : {}),
        resolved: true,
      });
      knownExternalDatabaseIds.add(item.id);
    }
  }
  for (const externalId of [...initiallyBoundExternal, ...values.externalDatabaseIds]) {
    if (!externalDatabasesMap.has(externalId)) {
      externalDatabasesMap.set(externalId, {
        id: externalId,
        name: externalId,
        resolved: false,
      });
    }
  }
  const externalDatabaseOptions = [...externalDatabasesMap.values()].sort((a, b) => a.name.localeCompare(b.name));

  const name = values.name;
  // Topic variables Soldeck sets on this Service or Job (read-only; managed on each topic).
  const topicSpecs = managed.flatMap(item =>
    item.resourceType === 'topic' && !item.releasedAt ? [{ ...item.spec, name: item.name }] : []);
  const workloadTopicVars = (kind === 'service' || kind === 'job') && name.trim()
    ? [...topicEnvFor(name.trim(), topicSpecs)].map(([variable, about]) => topicVariableWords(variable, about))
    : [];
  // Variable names this Service's bound Secrets are injected under (the chosen one or the default); a plain variable may not take one.
  const boundSecretEnvNames = new Map(managed.flatMap(item => item.resourceType === 'secret' && !item.releasedAt &&
    specList(item.spec.boundWorkloads).includes(name) ? [[secretVariableName({ ...item.spec, name: item.name }, name), item.name] as const] : []));
  const managedTwin = !editing && managed.some(item => item.resourceType === kind && item.name === name);
  const externalTwin = !editing && !managedTwin && external.some(item => item.resourceType === kind && item.nativeName === name);
  const minInstances = wholeNumber(values.minInstances);
  const maxInstances = wholeNumber(values.maxInstances);
  const scaleConflict = minInstances > maxInstances;
  const editingProvisionedDatabase = editing && resource.provisioned && kind === 'database';
  const appliedDatabase = resource?.managed?.appliedSpec ?? resource?.managed?.spec;
  const minStorageGb = editingProvisionedDatabase
    ? Math.max(specNumber(appliedDatabase?.storageGb) ?? 10, liveDatabaseStates[resource.id]?.diskSizeGb ?? 10) : undefined;
  const appliedEngine = editing && kind === 'database' ? databaseEngine(appliedDatabase) : undefined;
  const minVersionMajor = editingProvisionedDatabase
    ? (appliedEngine === 'mysql'
      ? mysqlMajorVersion(appliedDatabase?.mysqlVersion)
      : postgresMajorVersion(appliedDatabase?.postgresVersion)) ?? undefined
    : undefined;
  // Tiers Cloud SQL offers in the region (a stored database keeps its own tier).
  const appliedTier = editingProvisionedDatabase && typeof appliedDatabase?.tierPreset === 'string' ? appliedDatabase.tierPreset : undefined;
  const offeredTiers = databaseTiersIn(target.defaultRegion);

  function fail(message: string) {
    setError(message);
    scroller.current?.scrollTo({ top: 0 });
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || locked || (!checkingAccess && saveDeniedReason !== null)) return;
    if (managedTwin) {
      fail(`A ${label} named ${name} already exists in this Environment. Close this sheet and edit it instead.`);
      return;
    }
    const problem = validate(
      kind,
      values,
      kind === 'database'
        ? { region: target.defaultRegion, minStorageGb, minVersionMajor, appliedEngine, appliedTier }
        : kind === 'service' || kind === 'job'
          ? { region: target.defaultRegion, knownExternalDatabaseIds, secretEnvNames: kind === 'service' ? boundSecretEnvNames : undefined }
          : undefined,
    );
    if (problem) {
      fail(problem);
      return;
    }
    // A new Secret is injected under a variable named after it, which may not be a reserved name.
    const secretProblem = kind === 'secret' && !editing ? secretNameProblem(name) : null;
    if (secretProblem) {
      fail(secretProblem);
      return;
    }
    // The chosen variable names: the plain-variable rule, and no name the workload already has.
    const variablesProblem = kind === 'secret' ? secretVariablesProblem(name, values.boundWorkloads, values.variables,
      managed.flatMap(item => (item.resourceType === 'service' || item.resourceType === 'job') && !item.releasedAt
        ? [{ kind: item.resourceType === 'service' ? 'Service' as const : 'Job' as const, name: item.name,
          env: Array.isArray(item.spec.env) ? (item.spec.env as { name?: unknown }[]).flatMap(variable =>
            typeof variable?.name === 'string' ? [{ name: variable.name }] : []) : [] }]
        : []),
      managed.flatMap(item => item.resourceType === 'secret' && !item.releasedAt ? [{ ...item.spec, name: item.name }] : []),
      editing ? storedSpec : undefined) : null;
    if (variablesProblem) {
      fail(variablesProblem);
      return;
    }
    if (confirmsPublic && !values.publicConfirmed) {
      fail(`Confirm "${PUBLIC_ACCESS_STATEMENT}" to make this Service Public, or choose who can reach it again.`);
      return;
    }
    if (jobOrBucket && 'problem' in jobOrBucket) {
      fail(jobOrBucket.problem);
      return;
    }
    if (unchanged) {
      fail(`Nothing changed. Edit a setting before saving, or close this sheet.`);
      return;
    }
    if (unconfirmed.length > 0) {
      fail('Confirm each risky change below before saving, or undo it.');
      return;
    }
    setSubmitting(true);
    setError('');
    try {
      const saved = await saveResource(kind, {
        ...buildSpec(kind, values),
        // Sent only for the risks this edit has; the server checks them again.
        ...(risks.length > 0 ? { confirmedRisks: risks } : {}),
      });
      const changeId = typeof saved?.change?.id === 'string' ? saved.change.id : null;
      if (changeId && state.onSaved) {
        await state.onSaved(changeId);
      }
      closeForm();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      fail(errorMessage(failure, `Could not save this ${label}. Try again.`));
    } finally {
      setSubmitting(false);
    }
  }

  const nameHint = editing
    ? resource.provisioned
      ? 'The name cannot be changed after creation.'
      : `The name cannot be changed. To use another name, delete this ${label} and create a new one.`
    : managedTwin
      ? <span className="text-destructive">A {label} named {name} already exists in this Environment. Edit it instead.</span>
      : externalTwin
        ? <span className="text-warning">An External {label} named {name} already exists in this GCP project, so creating it may fail.</span>
        : kind === 'bucket'
          ? '3 to 48 lowercase letters, numbers or hyphens, starting with a letter. Bucket names are shared across all of Google Cloud, so pick a unique one.'
          : 'Up to 48 lowercase letters, numbers or hyphens, starting with a letter.';

  const allowedMemory = memoryPresetsFor(values.cpuPreset);
  const hasSchedule = values.schedule.trim() !== '';
  const timeZoneOptions = useMemo(() => {
    const zones = scheduleTimeZones().filter(zone => zone !== DEFAULT_SCHEDULE_TIME_ZONE);
    if (values.timeZone && values.timeZone !== DEFAULT_SCHEDULE_TIME_ZONE && !zones.includes(values.timeZone)) {
      return [values.timeZone, ...zones];
    }
    return zones;
  }, [values.timeZone]);

  const sizing = (
    <>
      <Field label="CPU">
        <NativeSelect
          value={values.cpuPreset}
          onChange={event => {
            const cpuPreset = pick(event.target.value, cpuPresets, '1');
            setValues(current => ({
              ...current,
              cpuPreset,
              memoryPreset: nearestMemoryPreset(cpuPreset, current.memoryPreset),
            }));
          }}
        >
          {cpuPresets.map(cpu => <NativeSelectOption key={cpu} value={cpu}>{cpu} vCPU</NativeSelectOption>)}
        </NativeSelect>
      </Field>
      <Field label="Memory" hint={memoryHintForCpu(values.cpuPreset)}>
        <NativeSelect
          value={values.memoryPreset}
          onChange={event => set('memoryPreset', pick(event.target.value, memoryPresets, '512Mi'))}
        >
          {memoryPresets.map(memory => (
            <NativeSelectOption key={memory} value={memory} disabled={!allowedMemory.includes(memory)}>
              {memory}
            </NativeSelectOption>
          ))}
        </NativeSelect>
      </Field>
    </>
  );

  return (
    <form onSubmit={event => void submit(event)} className="flex min-h-0 flex-1 flex-col">
      <SheetHeading
        className="border-b border-border px-6 py-5 pr-16"
        icon={<KindIcon kind={kind} size={17} />}
        title={editing ? <>Edit <span className="font-mono">{resource.name}</span></> : `New ${label}`}
        description={editing
          ? `Change how this ${label} is configured in ${environment.name}. Soldeck updates it in place where GCP allows.`
          : CREATE_DESCRIPTION[kind]}
      />

      <div ref={scroller} className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="grid gap-5">
          {intro}
          {error && <InlineAlert title={editing ? `Could not save ${resource.name}` : `Could not create this ${label}`}>{error}</InlineAlert>}
          {locked && (
            <InlineAlert tone="warning" title="Changes are paused">
              {lockReason} You can save this {label} once that finishes.
            </InlineAlert>
          )}

          <div className="grid items-start gap-x-4 gap-y-5 sm:grid-cols-2">
            <Field label="Name" hint={nameHint} className="sm:col-span-2">
              <Input
                value={name}
                onChange={event => set('name', event.target.value)}
                readOnly={editing}
                // Keeps initial focus on the first field that can actually be changed.
                tabIndex={editing ? -1 : undefined}
                required
                minLength={kind === 'bucket' ? 3 : undefined}
                maxLength={48}
                pattern={NAME_PATTERN_ATTRIBUTE}
                title="Lowercase letters, numbers and hyphens. Start with a letter and end with a letter or number."
                placeholder={kind === 'bucket' ? `${target.projectId}-uploads`.slice(0, 48) : PLACEHOLDER[kind]}
                aria-invalid={managedTwin || undefined}
                autoComplete="off"
                autoCapitalize="none"
                spellCheck={false}
                className={cn(MONO_INPUT, editing && 'cursor-default text-muted-foreground focus-visible:ring-0')}
              />
            </Field>

            {kind === 'service' && (
              <>
                <Field label="Port" hint="The port your container listens on.">
                  <Input
                    type="number" inputMode="numeric" min={1} max={65535} step={1} required
                    value={values.port}
                    onChange={event => set('port', event.target.value)}
                    className={MONO_INPUT}
                  />
                </Field>
                <div className="sm:col-span-2">
                  <ExposureChoice
                    value={values.exposure}
                    onChange={exposure => {
                      const nextHasDomains = exposure !== 'internal' && formDomains(values.domains).length > 0;
                      const nextIsPublic = exposure === 'public';
                      const { clearedReason } = reconcileCdn(values.cdn, { hasDomains: nextHasDomains, isPublic: nextIsPublic });
                      if (clearedReason) setCdnClearedReason(clearedReason);
                      else if (nextIsPublic && cdnClearedReason === 'not_public') setCdnClearedReason(null);
                      setValues(current => ({
                        ...current,
                        exposure,
                        publicConfirmed: false,
                        cdn: reconcileCdn(current.cdn, { hasDomains: nextHasDomains, isPublic: nextIsPublic }).cdn,
                      }));
                    }}
                    disabled={submitting}
                    publicReason={initialExposure === 'public' ? null : publicExposureGate(gate)}
                    confirmPublic={values.publicConfirmed}
                    onConfirmPublicChange={confirmsPublic ? confirmed => set('publicConfirmed', confirmed) : undefined}
                    help={editing
                      ? 'Saving a change here previews and applies it like any other setting.'
                      : 'Authenticated suits most services: the service gets a URL, and callers must sign in with Google Cloud permission to call it.'}
                  />
                </div>
                {sizing}
                <Field label="Maximum concurrency" optional hint="Requests per instance. Leave blank to use the Cloud Run setting.">
                  <Input type="number" inputMode="numeric" min={1} max={1000} step={1}
                    value={values.maxConcurrency} onChange={event => set('maxConcurrency', event.target.value)}
                    className={MONO_INPUT} />
                </Field>
                <Field label="Request timeout" optional hint="Seconds. Leave blank to use the Cloud Run setting.">
                  <Input type="number" inputMode="numeric" min={1} max={3600} step={1}
                    value={values.requestTimeoutSeconds} onChange={event => set('requestTimeoutSeconds', event.target.value)}
                    className={MONO_INPUT} />
                </Field>
                <div className="sm:col-span-2" data-testid="cpu-always-allocated">
                  <ToggleRow
                    label="CPU always allocated"
                    description={'Keeps CPU on between requests, for apps that work in the background (n8n needs it). '
                      + 'Each instance is then charged for all the time it runs, not only while it handles requests. '
                      + 'Off: CPU only while a request is handled.'}
                    checked={values.cpuAlwaysAllocated}
                    onChange={checked => set('cpuAlwaysAllocated', checked)}
                  />
                </div>
                <Field label="Minimum instances" hint="0 scales to zero when idle. Each instance above 0 is kept warm and charged all month.">
                  <Input
                    type="number" inputMode="numeric" min={0} max={1000} step={1} required
                    value={values.minInstances}
                    onChange={event => set('minInstances', event.target.value)}
                    aria-invalid={scaleConflict || undefined}
                    className={MONO_INPUT}
                  />
                </Field>
                <Field
                  label="Maximum instances"
                  hint={scaleConflict
                    ? <span className="text-destructive">Must be at least the minimum, {minInstances}.</span>
                    : 'From 1 to 1000.'}
                >
                  <Input
                    type="number" inputMode="numeric" min={Math.max(1, Number.isNaN(minInstances) ? 1 : minInstances)} max={1000} step={1} required
                    value={values.maxInstances}
                    onChange={event => set('maxInstances', event.target.value)}
                    aria-invalid={scaleConflict || undefined}
                    className={MONO_INPUT}
                  />
                </Field>
                <ServiceEnvFields
                  rows={values.env}
                  onChange={rows => set('env', rows)}
                  disabled={submitting}
                  ownUrlEnv={values.ownUrlEnv}
                  topicEnv={workloadTopicVars}
                />
                <ExternalDatabaseBindings
                  options={externalDatabaseOptions}
                  selected={values.externalDatabaseIds}
                  onChange={ids => set('externalDatabaseIds', ids)}
                  disabled={submitting}
                />
                <BoundWorkloads
                  label="Services that may call it"
                  options={callerOptions}
                  selected={values.invokers}
                  onChange={names => set('invokers', names)}
                  hint={callersReason
                    ? <span data-testid="invokers-denied">{callersReason}</span>
                    : <>Each one may call this service: its service account gets the Cloud Run invoker role on this service only. It finds the address in <span className="font-mono">{serviceUrlEnvVarName(values.name || 'name')}</span> and sends a Google ID token for that address.</>}
                  empty="There are no other services in this environment yet."
                  disabled={submitting || callersReason !== null}
                />
                {privateCalls && (
                  <p className="text-xs leading-relaxed text-muted-foreground sm:col-span-2" data-testid="invokers-private-note">
                    {PRIVATE_CALLS_NOTE}
                  </p>
                )}
                {(addedCallers.length > 0 || networkChangedCallers.length > 0) && (
                  <p className="text-xs leading-relaxed text-muted-foreground sm:col-span-2" role="status" data-testid="invokers-traffic-warning">
                    {addedCallers.map(caller => (
                      <span key={caller} className="block">
                        Service <span className="font-mono">{caller}</span> gets the variable{' '}
                        <span className="font-mono">{serviceUrlEnvVarName(values.name || 'name')}</span>
                        {values.exposure === 'internal' ? ' and connects to the private network' : ''}, so this change gives it a new
                        revision too. Once that revision is ready it gets the traffic, like a deploy of the same image; the preview
                        says when it stays where it is instead.
                      </span>
                    ))}
                    {networkChangedCallers.map(caller => (
                      <span key={caller} className="block">
                        Service <span className="font-mono">{caller}</span>&apos;s private network connection changes, so this change gives it a new
                        revision too. Once that revision is ready it gets the traffic, like a deploy of the same image; the preview
                        says when it stays where it is instead.
                      </span>
                    ))}
                  </p>
                )}
                <ServiceDomainFields
                  domains={values.domains}
                  domainsOnly={values.domainsOnly}
                  dnsZone={values.dnsZone}
                  internal={values.exposure === 'internal'}
                  hadDomains={hadDomains}
                  hasInvokers={values.invokers.length > 0}
                  hasOwnAddress={values.ownUrlEnv.length > 0}
                  deniedReason={domainsGate(gate)}
                  disabled={submitting}
                  onDomains={value => {
                    const nextHasDomains = formDomains(value).length > 0;
                    const { cleared } = reconcileFirewallWithDomains(values.firewall, nextHasDomains);
                    if (cleared) setFirewallClearedNotice(true);
                    else if (nextHasDomains) setFirewallClearedNotice(false);
                    const { clearedReason } = reconcileCdn(values.cdn, { hasDomains: nextHasDomains, isPublic: values.exposure === 'public' });
                    if (clearedReason) setCdnClearedReason(clearedReason);
                    else if (nextHasDomains && cdnClearedReason === 'no_domains') setCdnClearedReason(null);
                    setValues(current => ({
                      ...current,
                      domains: value,
                      // Clearing the last domain unticks "Only answer on these domains", clears firewall rules and turns caching off.
                      domainsOnly: nextHasDomains ? current.domainsOnly : false,
                      firewall: reconcileFirewallWithDomains(current.firewall, nextHasDomains).firewall,
                      cdn: reconcileCdn(current.cdn, { hasDomains: nextHasDomains, isPublic: current.exposure === 'public' }).cdn,
                    }));
                  }}
                  onDomainsOnly={checked => set('domainsOnly', checked)}
                  onDnsZone={value => set('dnsZone', value)}
                />
                <FirewallRulesSection
                  values={values.firewall}
                  hasDomains={formDomains(values.domains).length > 0}
                  domainsOnly={values.domainsOnly}
                  internal={values.exposure === 'internal'}
                  hadFirewall={hadFirewall}
                  clearedNotice={firewallClearedNotice}
                  deniedReason={firewallGate(gate)}
                  cdnConflictReason={firewallCdnRefusal(values.cdn.enabled)}
                  disabled={submitting}
                  onChange={next => {
                    setFirewallClearedNotice(false);
                    set('firewall', next);
                  }}
                />
                <CdnSection
                  values={values.cdn}
                  hasDomains={values.exposure !== 'internal' && formDomains(values.domains).length > 0}
                  isPublic={values.exposure === 'public'}
                  hasFirewall={values.exposure !== 'internal' && hasFirewallSettings(values.firewall)}
                  clearedReason={cdnClearedReason}
                  disabled={submitting}
                  onChange={next => {
                    setCdnClearedReason(null);
                    set('cdn', next);
                  }}
                />
              </>
            )}

            {kind === 'job' && (
              <>
                <Field label="Command" optional hint="One element per line. Leave empty to use the image entrypoint." className="sm:col-span-2">
                  <Textarea
                    rows={3}
                    value={values.command}
                    onChange={event => set('command', event.target.value)}
                    placeholder={'node\ndist/migrate.js'}
                    spellCheck={false}
                    autoCapitalize="none"
                    className={cn(MONO_INPUT, 'min-h-[4.5rem] leading-relaxed')}
                  />
                </Field>
                <Field label="Arguments" optional hint="One argument per line." className="sm:col-span-2">
                  <Textarea
                    rows={3}
                    value={values.args}
                    onChange={event => set('args', event.target.value)}
                    spellCheck={false}
                    autoCapitalize="none"
                    className={cn(MONO_INPUT, 'min-h-[4.5rem] leading-relaxed')}
                  />
                </Field>
                <Field
                  label="Schedule"
                  optional
                  hint="Five-field cron, such as 0 2 * * * for every day at 02:00. Leave blank to run on demand only."
                  className={hasSchedule ? undefined : 'sm:col-span-2'}
                >
                  <Input
                    value={values.schedule}
                    onChange={event => set('schedule', event.target.value)}
                    pattern={CRON_PATTERN_ATTRIBUTE}
                    title="Five cron fields separated by spaces, for example 0 2 * * *"
                    placeholder="0 2 * * *"
                    autoComplete="off"
                    spellCheck={false}
                    className={MONO_INPUT}
                  />
                </Field>
                {hasSchedule && (
                  <Field
                    label="Time zone"
                    hint="Wall-clock time for the schedule, including daylight saving."
                  >
                    <NativeSelect
                      value={values.timeZone}
                      disabled={submitting}
                      onChange={event => set('timeZone', event.target.value)}
                    >
                      <NativeSelectOption value={DEFAULT_SCHEDULE_TIME_ZONE}>UTC</NativeSelectOption>
                      {timeZoneOptions.map(zone => (
                        <NativeSelectOption key={zone} value={zone}>{zone}</NativeSelectOption>
                      ))}
                    </NativeSelect>
                  </Field>
                )}
                {sizing}
                <JobRunSettingsFields values={values} set={setJobBucket} disabled={submitting} />
                {workloadTopicVars.length > 0 && (
                  <p className="text-xs leading-relaxed text-muted-foreground sm:col-span-2" data-testid="job-topic-env">
                    Set by Soldeck from Pub/Sub topics, not editable here:{' '}
                    <span className="break-all font-mono text-foreground">{workloadTopicVars.join(', ')}</span>.
                  </p>
                )}
                <ExternalDatabaseBindings
                  options={externalDatabaseOptions}
                  selected={values.externalDatabaseIds}
                  onChange={ids => set('externalDatabaseIds', ids)}
                  disabled={submitting}
                />
                <p className="text-xs leading-relaxed text-muted-foreground sm:col-span-2">
                  The container image is not set here: deploy an image from the Job&apos;s Settings, or connect a Git source.
                </p>
              </>
            )}

            {kind === 'database' && (
              <>
                <Field
                  label="Engine"
                  hint={editing ? DATABASE_ENGINE_CHANGE_MESSAGE : undefined}
                  className="sm:col-span-2"
                >
                  <NativeSelect
                    value={values.databaseEngine}
                    disabled={editing}
                    onChange={event => {
                      const nextEngine = pick(event.target.value, DATABASE_ENGINES, 'postgres');
                      setValues(current => ({
                        ...current,
                        databaseEngine: nextEngine,
                        databaseVersion: DEFAULT_DATABASE_VERSIONS[nextEngine],
                      }));
                    }}
                  >
                    {DATABASE_ENGINES.map(engine => (
                      <NativeSelectOption key={engine} value={engine}>{databaseEngineLabel(engine)}</NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Field>
                <Field
                  label={`${databaseEngineLabel(values.databaseEngine)} version`}
                  hint={minVersionMajor !== undefined
                    ? (values.databaseEngine === 'mysql' ? 'MySQL versions cannot be downgraded.' : 'Major versions cannot be downgraded.')
                    : undefined}
                >
                  <NativeSelect value={values.databaseVersion} onChange={event => set('databaseVersion', event.target.value)}>
                    {DATABASE_VERSION_OPTIONS[values.databaseEngine].map(option => {
                      const major = values.databaseEngine === 'mysql'
                        ? mysqlMajorVersion(option.value)
                        : postgresMajorVersion(option.value);
                      return (
                        <NativeSelectOption
                          key={option.value}
                          value={option.value}
                          disabled={minVersionMajor !== undefined && major !== null && major < minVersionMajor}
                        >
                          {option.label}
                        </NativeSelectOption>
                      );
                    })}
                  </NativeSelect>
                </Field>
                <Field label="Machine size"
                  hint={offeredTiers.length < databaseTiers.length ? `Cloud SQL offers only ${formatOptionList(offeredTiers)} in ${target.defaultRegion}.` : undefined}>
                  <NativeSelect value={values.tierPreset} onChange={event => set('tierPreset', pick(event.target.value, databaseTiers, 'micro'))}>
                    {databaseTiers.map(tier => (
                      <NativeSelectOption key={tier} value={tier}
                        disabled={(tier === 'micro' && values.availabilityType === 'REGIONAL') || (!offeredTiers.includes(tier) && tier !== appliedTier)}>
                        {tier} · {TIER_DETAIL[tier]}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Field>
                <Field
                  label="Storage (GB)"
                  hint={minStorageGb !== undefined ? `From ${minStorageGb} to 65536 GB. Cloud SQL storage cannot be reduced.` : 'From 10 to 65536 GB.'}
                >
                  <Input
                    type="number" inputMode="numeric" min={Math.max(10, minStorageGb ?? 10)} max={65536} step={1} required
                    value={values.storageGb}
                    onChange={event => set('storageGb', event.target.value)}
                    className={MONO_INPUT}
                  />
                </Field>
                <Field label="Networking" hint="Databases never get a public IP address.">
                  <Input value="Private" readOnly tabIndex={-1} className="cursor-default text-muted-foreground focus-visible:ring-0" />
                </Field>
                <DatabaseSettingsFields
                  values={values}
                  set={set}
                  region={target.defaultRegion}
                  protectedEnvironment={protectedEnvironment}
                />
              </>
            )}

            {kind === 'bucket' && (
              <>
                <Field label="Storage class" hint="Standard suits frequently read data. Nearline and Archive cost less to store and more to read." className="sm:col-span-2">
                  <NativeSelect value={values.storageClass} onChange={event => set('storageClass', pick(event.target.value, bucketStorageClasses, 'STANDARD'))}>
                    {bucketStorageClasses.map(storageClass => (
                      <NativeSelectOption key={storageClass} value={storageClass}>{storageClassLabel(storageClass)}</NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Field>
                <BucketSettingsFields values={values} set={setJobBucket} disabled={submitting} />
              </>
            )}

            {isData && (
              <BoundWorkloads
                options={workloadOptions}
                selected={values.boundWorkloads}
                onChange={names => set('boundWorkloads', names)}
                hint={databaseBindDeniedReason
                  ? <>{BINDING_HINT[kind]} <span data-testid="database-bind-denied">{databaseBindDeniedReason}</span></>
                  : BINDING_HINT[kind]}
                disabled={submitting}
              />
            )}
            {kind === 'secret' && (
              <SecretVariableFields
                secretName={name}
                boundWorkloads={values.boundWorkloads}
                variables={values.variables}
                onChange={variables => set('variables', variables)}
                disabled={submitting}
              />
            )}
          </div>

          <EditRiskConfirmations risks={risks} confirmed={confirmedRisks} onChange={setConfirmedRisks} disabled={submitting} />

          <CostEstimatePanel
            region={target.defaultRegion}
            resources={[{ resourceType: kind, spec: { ...storedSpec, ...draftSpec } }]}
            before={editing && kind === 'database' && resource.managed?.appliedSpec ? [{ resourceType: kind, spec: resource.managed.appliedSpec }] : undefined}
          />

          {kind === 'secret' && !editing && (
            <InlineAlert tone="info" title="The value is set afterwards">
              Soldeck creates the Secret empty. Once it is provisioned, use Set value on its row or its page to add the first value.
            </InlineAlert>
          )}
        </div>
      </div>

      <div className="grid gap-3.5 border-t border-border px-6 py-4">
        <p className="flex items-start gap-2 text-xs leading-relaxed text-muted-foreground">
          {protectedEnvironment
            ? <ShieldCheck size={14} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
            : <Workflow size={14} className="mt-0.5 shrink-0" aria-hidden="true" />}
          <span>
            {protectedEnvironment
              ? <><span className="font-medium text-foreground">{environment.name}</span> is a Protected Environment. Soldeck prepares a preview of changes, then waits for your typed approval on the Activity tab before anything is applied.</>
              : environment.reviewChanges === true
                ? 'Soldeck prepares a preview of changes, then waits for you to apply it on the Activity tab. Nothing changes in Google Cloud before that.'
                : 'Soldeck prepares a preview of changes and applies it as soon as it is ready, unless it would undo something changed outside Soldeck: then it waits for you. Follow its progress on the Activity tab.'}
          </span>
        </p>
        {!locked && !checkingAccess && saveDeniedReason && (
          <p className="text-xs leading-relaxed text-muted-foreground" data-testid="save-permission-denied">
            {saveDeniedReason}
          </p>
        )}
        <div className="flex flex-wrap items-center justify-end gap-2">
          <Button type="button" variant="ghost" disabled={submitting} onClick={closeForm}>Cancel</Button>
          <GatedButton
            type="submit"
            reason={submitBlockedReason}
            disabled={submitting}
            aria-busy={submitting || undefined}
          >
            {submitting && <LoaderCircle className="animate-spin" aria-hidden="true" />}
            {submitting ? 'Preparing preview…' : editing ? 'Save changes' : `Create ${label}`}
          </GatedButton>
        </div>
      </div>
    </form>
  );
}
