import { validPlannedRollouts, type PlannedServiceRollout } from './structural-service-traffic';
import {
  environmentStatePrefix,
  StructuralRecoveryConflictError,
  type OpenTofuEnvironment,
  type ResolvedExternalDatabaseBinding,
  type StructuralStateVersion,
} from '@soldeck/core';
import type { RuntimeSqlBinding } from './runtime-iam-reconciler';
import type { DesiredRuntimeSqlUser } from './runtime-sql-user-reconciler';
import {
  artifactDigest,
  readArtifact,
  structuralPlanKey,
  type StructuralArtifactStore,
} from './structural-artifact-store';
import {
  assertBackendUnlocked,
  managedTofuResources,
  openApplyJournal,
  parseTofuPlanView,
  readBackendStateVersion,
  sameStateVersion,
  validVersion,
  type ApplyCheckpoint,
  type TofuPlanView,
} from './structural-apply-recovery';

/**
 * The provider lock file of the module (committed with it). It pins the provider's hashes for every
 * platform, every `init` uses it with `-lockfile=readonly`, and every new plan bundle carries it.
 */
export const lockFile = '.terraform.lock.hcl';
/** The module's Pub/Sub topics (infra/opentofu/serverless-core/pubsub.tf). */
export const pubsubFile = 'pubsub.tf';
/** The module's alerts (infra/opentofu/serverless-core/monitoring.tf). */
export const monitoringFile = 'monitoring.tf';
/** The module's firewall rules of service domains (infra/opentofu/serverless-core/firewall.tf). */
export const firewallFile = 'firewall.tf';
/** The module's caching on service domains (infra/opentofu/serverless-core/cdn.tf). */
export const cdnFile = 'cdn.tf';
/** The module's files: copied into every working folder and saved in every plan bundle. */
export const moduleFiles = ['versions.tf', 'variables.tf', 'main.tf', 'outputs.tf', pubsubFile, monitoringFile, firewallFile, cdnFile, lockFile] as const;
/**
 * Module files a saved bundle may lack: a bundle saved by an older Soldeck has no lock file of its
 * own, and none of the topics, alerts, firewall or caching file. Such a bundle is the whole module as
 * it was then (its main.tf and variables.tf never refer to them), so it applies as it was planned.
 */
const optionalBundleFiles: readonly string[] = [lockFile, pubsubFile, monitoringFile, firewallFile, cdnFile];
export const planFile = 'approved.tfplan';
export const varsFile = 'terraform.tfvars.json';
export const approvedVarsFile = 'approved.tfvars.json';
export const planMetadataFile = 'plan.json';
export const planViewFile = 'approved-plan.json';
/**
 * The files a saved bundle must have. The lock file is not among them: a bundle saved by an older
 * Soldeck may lack it, and applying it then uses the module's committed lock file (same provider
 * version, same hashes). A destroy plan has always carried its own (see `loadSavedPlanBundle`).
 */
export const mandatoryBundleFiles: readonly string[] = [
  ...moduleFiles.filter(file => !optionalBundleFiles.includes(file)),
  planFile,
  approvedVarsFile,
  planMetadataFile,
  planViewFile,
];
export const planVersion = 4;

export interface PlannedDisk {
  name: string;
  size: number;
  isNew: boolean;
}

export interface PlanMetadata {
  nativeName: string;
  // Optional on reads so recovery can reverify receipts from legacy bundles.
  plannedState?: StructuralStateVersion | null;
  externalDatabaseBindings: ResolvedExternalDatabaseBinding[];
  desiredRuntimeSqlBindings: RuntimeSqlBinding[];
  desiredRuntimeSqlUsers: DesiredRuntimeSqlUser[];
  desiredCloudSqlIamMembers: string[];
  allWorkloadMembers: string[];
  legacyRuntimeMember: string;
  disks: PlannedDisk[];
  teardown?: { preview: string; iamMembers: string[]; runtimeBindings: string[] };
  /**
   * APIs that were off when the preview was made and that it named. Applying the saved plan turns
   * on exactly these, first. Missing on plans made before previews stopped turning APIs on.
   */
  apisToTurnOn?: string[];
  /**
   * Of `apisToTurnOn`, those that resources this environment already has need: the preview was made
   * without reading current settings (`tofu plan -refresh=false`). Applying turns them on first and
   * then always checks the preview against Google Cloud, whatever its age. Missing: the preview read everything.
   */
  previewedWithoutReading?: string[];
  /** When the preview was made (ISO time). Missing on plans made before previews had an age. */
  plannedAt?: string;
  /**
   * What the preview said happens to the traffic of each service whose settings change (it gets a
   * new revision). Missing: none, or a plan made before settings changes rolled out.
   */
  serviceRollouts?: PlannedServiceRollout[];
}

export function statePrefix(target: Pick<OpenTofuEnvironment, 'organizationId' | 'environmentId'>) {
  return environmentStatePrefix(target);
}

export function planScope(environment: OpenTofuEnvironment) {
  const { organizationId, environmentId, projectId, region, cloudTargetId, changeId, resourceId } = environment;
  return {
    organizationId,
    environmentId,
    projectId,
    region,
    cloudTargetId,
    changeId,
    resourceId,
    protectionTier: environment.protectionTier ?? 'standard',
    action: environment.action ?? 'plan_apply',
  };
}

export function plannedDiskSizes(plan: TofuPlanView, approvedVariables: Buffer): PlannedDisk[] {
  const { databases } = JSON.parse(approvedVariables.toString()) as {
    databases: Record<string, { name: string; read_replicas: { name: string }[] }>;
  };
  const expected = Object.values(databases)
    .flatMap(database => [database.name, ...database.read_replicas.map(replica => replica.name)])
    .sort();
  const changes = new Map((plan.resource_changes ?? []).map(resource => [resource.address, resource]));
  const disks = managedTofuResources(plan.planned_values?.root_module)
    .filter(resource => resource.type === 'google_sql_database_instance')
    .map(resource => {
      const { name, settings } = resource.values ?? {};
      const size = Number(Array.isArray(settings) ? settings[0]?.disk_size : undefined);
      if (typeof name !== 'string' || !name || !Number.isSafeInteger(size) || size < 10 || size > 65536) {
        throw new Error('OpenTofu did not encode a valid planned Cloud SQL disk size.');
      }
      return { name, size, isNew: changes.get(resource.address)?.change.actions.join(',') === 'create' };
    })
    .sort((a, b) => a.name.localeCompare(b.name));
  if (
    JSON.stringify(disks.map(disk => disk.name).sort()) !== JSON.stringify(expected) ||
    new Set(expected).size !== expected.length
  ) {
    throw new Error('OpenTofu did not encode every planned Cloud SQL instance.');
  }
  return disks;
}

export async function loadSavedPlanBundle(
  store: StructuralArtifactStore,
  prefix: string,
  environment: OpenTofuEnvironment,
  bucket: string,
) {
  const object = await readArtifact(store, prefix + '/manifest.json');
  if (!object) throw new Error('Saved OpenTofu plan is unavailable for this change. Re-plan if it predates durable plans.');
  const manifest = JSON.parse(object.bytes.toString());
  if (manifest?.planVersion !== planVersion) {
    throw new Error('Saved OpenTofu plan uses an outdated database metadata format. Re-plan this Environment change before applying.');
  }
  if (manifest.prefix !== prefix || JSON.stringify(manifest.scope) !== JSON.stringify(planScope(environment))) {
    throw new Error('Saved OpenTofu plan is unavailable for this change.');
  }
  if (manifest.stateBucket !== bucket) {
    // A plan saved before the project's state moved to another bucket: its recorded backend no longer applies.
    throw new Error('This saved plan was made before the project\'s OpenTofu state moved to a new bucket. Plan the change again.');
  }
  const files = new Map<string, Buffer>();
  const digests = manifest.files ?? {};
  if (
    mandatoryBundleFiles.some(file => !Object.hasOwn(digests, file)) ||
    Object.keys(digests).some(file => !optionalBundleFiles.includes(file) && !mandatoryBundleFiles.includes(file))
  ) {
    throw new Error('Saved OpenTofu plan bundle is incomplete or invalid.');
  }
  for (const [file, digest] of Object.entries(digests)) {
    const entry = await readArtifact(store, `${prefix}/${file}`);
    if (!entry || artifactDigest(entry.bytes) !== digest) {
      throw new Error('Saved OpenTofu plan bundle failed integrity verification.');
    }
    files.set(file, entry.bytes);
  }
  const approved = parseTofuPlanView(files.get(planViewFile)!.toString());
  const metadata = JSON.parse(files.get(planMetadataFile)!.toString()) as PlanMetadata;
  if (
    !metadata ||
    typeof metadata.nativeName !== 'string' ||
    !(metadata.plannedState === undefined && manifest.plannedState === undefined ||
      validVersion(metadata.plannedState) && validVersion(manifest.plannedState) &&
      sameStateVersion(metadata.plannedState, manifest.plannedState)) ||
    (metadata.teardown !== undefined && (
      environment.action !== 'destroy' || environment.resourceId !== environment.changeId || !files.has(lockFile) ||
      typeof metadata.teardown?.preview !== 'string' ||
      ![metadata.teardown.iamMembers, metadata.teardown.runtimeBindings]
        .every(entries => Array.isArray(entries) && entries.every(entry => typeof entry === 'string'))
    )) ||
    typeof metadata.legacyRuntimeMember !== 'string' ||
    (metadata.plannedAt !== undefined && !(typeof metadata.plannedAt === 'string' && Number.isFinite(Date.parse(metadata.plannedAt)))) ||
    (metadata.serviceRollouts !== undefined && !validPlannedRollouts(metadata.serviceRollouts)) ||
    (metadata.apisToTurnOn !== undefined && !(Array.isArray(metadata.apisToTurnOn) &&
      metadata.apisToTurnOn.every(api => typeof api === 'string' && /^[a-z0-9.-]+\.googleapis\.com$/.test(api)))) ||
    ![
      metadata.desiredCloudSqlIamMembers,
      metadata.allWorkloadMembers,
      metadata.desiredRuntimeSqlUsers,
      metadata.desiredRuntimeSqlBindings,
      metadata.externalDatabaseBindings,
    ].every(Array.isArray) ||
    JSON.stringify(metadata.disks) !== JSON.stringify(metadata.teardown ? [] : plannedDiskSizes(approved, files.get(approvedVarsFile)!))
  ) {
    throw new Error('Saved OpenTofu plan metadata is incomplete or invalid.');
  }
  return { files, approved, metadata, digest: artifactDigest(object.bytes) };
}

export async function loadRecoveryPlanBundle(
  store: StructuralArtifactStore,
  stateBucket: string,
  environment: OpenTofuEnvironment,
  planRef: string,
) {
  const prefix = structuralPlanKey(environment, planRef);
  const journal = await openApplyJournal(store, prefix, planRef, environment.changeId);
  assertPlanCheckpoint(journal.checkpoint);
  const bundle = await loadSavedPlanBundle(store, prefix, environment, stateBucket);
  assertPlanCheckpoint(journal.checkpoint, bundle.digest);
  return { ...journal, bundle, prefix };
}

function assertPlanCheckpoint(checkpoint: ApplyCheckpoint | null, digest?: string) {
  if (checkpoint?.phase === 'abandoned') {
    throw new StructuralRecoveryConflictError('This saved OpenTofu plan was abandoned. Create a new plan.');
  }
  if (checkpoint && digest !== undefined && checkpoint.planDigest !== digest) {
    throw new StructuralRecoveryConflictError('The durable checkpoint references a different plan digest.');
  }
}

export async function verifySavedPlanBundle(
  store: StructuralArtifactStore,
  stateBucket: string,
  environment: OpenTofuEnvironment,
  planRef: string,
): Promise<void> {
  const { bundle, prefix } = await loadRecoveryPlanBundle(store, stateBucket, environment, planRef);
  await assertSavedPlanStateCurrent(store, statePrefix(environment), bundle.metadata.plannedState,
    environment.installId ? { installId: environment.installId } : {});
  const { checkpoint } = await openApplyJournal(store, prefix, planRef, environment.changeId);
  assertPlanCheckpoint(checkpoint, bundle.digest);
}

/**
 * The records are unlocked and as they were when the plan was saved. With `installId`, a lock a
 * stopped worker of this install left on this computer is removed first (`assertBackendUnlocked`).
 */
export async function assertSavedPlanStateCurrent(
  store: StructuralArtifactStore, backend: string, plannedState: PlanMetadata['plannedState'],
  options: Parameters<typeof assertBackendUnlocked>[2] = {},
) {
  if (plannedState === undefined) {
    throw new Error('Saved OpenTofu plan does not record its backend state. Re-plan this Environment change before applying.');
  }
  await assertBackendUnlocked(store, backend, options);
  const live = await readBackendStateVersion(store, backend);
  if (!sameStateVersion(live, plannedState)) {
    throw new Error('OpenTofu backend state changed since planning. Re-plan this Environment change before applying.');
  }
  await assertBackendUnlocked(store, backend, options);
  return live;
}
