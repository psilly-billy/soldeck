import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import type { OpenTofuEnvironment, PlannedResource } from '@soldeck/core';
import { getUserAccessToken } from './gcp-user-credentials';
import { artifactJson, readArtifact, runtimeIamLedgerKey, writtenGeneration, type StructuralArtifactStore } from './structural-artifact-store';
import { googleFetch, isTransientAnswer, transientReadReason, type TransientReadOptions } from './transient-read';
import { explainGoogleRefusal } from './gcp-denied';
import { readGoogleError, readGoogleJson } from './google-json';

export type WorkloadType = 'service' | 'job';
export type RuntimeIamTarget = Pick<OpenTofuEnvironment, 'organizationId' | 'environmentId' | 'projectId'>;

const CLOUDSQL_INSTANCE_USER_ROLE = 'roles/cloudsql.instanceUser';

/**
 * The project IAM policy could not be read or written because Google was busy or limiting requests
 * (429, 5xx), also after the request's own retries. Marked `unavailableRead` (read by
 * `unavailableReadMessage` in packages/core), so the step can wait a minute and try the whole
 * reconcile again: it reads the policy afresh and writes with its etag, so trying again is safe.
 */
export class IamPolicyBusyError extends Error {
  readonly unavailableRead = true;
  constructor(message: string) {
    super(message);
    this.name = 'IamPolicyBusyError';
  }
}
const DELETED_SERVICE_ACCOUNT_PATTERN = /^deleted:(serviceAccount:[^?]+)\?uid=[0-9]+$/;

/**
 * Deterministic 30-character GCP Service Account ID for a single Cloud Run workload.
 * Matches `infra/opentofu/serverless-core/main.tf` verbatim:
 *   `sdw-${substr(sha256("${org}/${env}/${workloadType}/${resourceId}"), 0, 26)}`
 */
export function workloadRuntimeServiceAccountId(
  organizationId: string,
  environmentId: string,
  workloadType: WorkloadType,
  resourceId: string,
): string {
  const hash = createHash('sha256')
    .update(`${organizationId}/${environmentId}/${workloadType}/${resourceId}`, 'utf8')
    .digest('hex')
    .slice(0, 26);
  return `sdw-${hash}`;
}

export function workloadRuntimeServiceAccountEmail(
  organizationId: string,
  environmentId: string,
  workloadType: WorkloadType,
  resourceId: string,
  projectId: string,
): string {
  const accountId = workloadRuntimeServiceAccountId(organizationId, environmentId, workloadType, resourceId);
  return `${accountId}@${projectId}.iam.gserviceaccount.com`;
}

/**
 * Deterministic 30-character GCP Service Account ID for a scheduled Cloud Run job's invoker.
 * Matches `infra/opentofu/serverless-core/main.tf` verbatim.
 */
export function schedulerServiceAccountId(
  organizationId: string,
  environmentId: string,
  jobResourceId: string,
): string {
  const hash = createHash('sha256')
    .update(`${organizationId}/${environmentId}/scheduler/${jobResourceId}`, 'utf8')
    .digest('hex')
    .slice(0, 26);
  return `sds-${hash}`;
}

/** Legacy shared per-environment runtime Service Account email (migrated & revoked on apply/teardown). */
export function legacyEnvironmentRuntimeServiceAccountEmail(
  organizationId: string,
  environmentId: string,
  projectId: string,
): string {
  const hash = createHash('sha256')
    .update(`${organizationId}/${environmentId}`, 'utf8')
    .digest('hex')
    .slice(0, 20);
  return `soldeck-${hash}@${projectId}.iam.gserviceaccount.com`;
}

/**
 * Returns the canonical `serviceAccount:<email>` identity if `policyMember` is either
 * the exact active member or GCP's deleted-principal form `deleted:serviceAccount:<email>?uid=<digits>`.
 */
export function canonicalOwnedServiceAccountMember(
  policyMember: string,
): { canonical: string; deleted: boolean } | null {
  if (policyMember.startsWith('serviceAccount:')) {
    return { canonical: policyMember, deleted: false };
  }
  const match = DELETED_SERVICE_ACCOUNT_PATTERN.exec(policyMember);
  if (match) {
    return { canonical: match[1], deleted: true };
  }
  return null;
}

export function matchesOwnedServiceAccountMember(policyMember: string, ownedMember: string): boolean {
  const parsed = canonicalOwnedServiceAccountMember(policyMember);
  return parsed !== null && parsed.canonical === ownedMember;
}

export interface DesiredCloudSqlIamPlan {
  desiredMembers: string[];
  allWorkloadMembers: string[];
  legacyMember: string;
}

/**
 * Computes the exact per-workload Service Account members that should hold
 * `roles/cloudsql.instanceUser` based on IAM-auth-enabled Managed Databases.
 * Fails loudly on ambiguous workload display names or hash collisions.
 */
export function computeDesiredCloudSqlIamMembers(
  target: RuntimeIamTarget,
  resources: readonly PlannedResource[],
): DesiredCloudSqlIamPlan {
  const workloadsByName = new Map<string, { key: string; accountId: string; member: string }>();
  const seenAccountIds = new Map<string, string>();
  const allWorkloadMembers: string[] = [];

  for (const resource of resources) {
    if (resource.resourceType !== 'service' && resource.resourceType !== 'job') continue;
    const workloadType: WorkloadType = resource.resourceType;
    const displayName = String(resource.spec.name ?? '').trim();
    const key = `${workloadType}/${resource.id}`;
    const accountId = workloadRuntimeServiceAccountId(
      target.organizationId,
      target.environmentId,
      workloadType,
      resource.id,
    );
    const previousKey = seenAccountIds.get(accountId);
    if (previousKey && previousKey !== key) {
      throw new Error(
        `Computed runtime Service Account ID collision ("${accountId}") between "${previousKey}" and "${key}". Refusing to share runtime identities.`,
      );
    }
    seenAccountIds.set(accountId, key);

    if (displayName) {
      const existingByName = workloadsByName.get(displayName);
      if (existingByName && existingByName.key !== key) {
        throw new Error(
          `Ambiguous workload name "${displayName}" shared by "${existingByName.key}" and "${key}". Services and jobs in the same Environment must have distinct names.`,
        );
      }
      const member = `serviceAccount:${accountId}@${target.projectId}.iam.gserviceaccount.com`;
      workloadsByName.set(displayName, { key, accountId, member });
      allWorkloadMembers.push(member);
    }
  }

  const desired = new Set<string>();
  for (const resource of resources) {
    if (resource.resourceType !== 'database') continue;
    if (resource.spec.iamAuthEnabled !== true) continue;
    if (!Array.isArray(resource.spec.boundWorkloads)) continue;
    for (const name of resource.spec.boundWorkloads) {
      if (typeof name !== 'string') continue;
      const workload = workloadsByName.get(name);
      if (workload) desired.add(workload.member);
    }
  }

  const legacyMember = `serviceAccount:${legacyEnvironmentRuntimeServiceAccountEmail(
    target.organizationId,
    target.environmentId,
    target.projectId,
  )}`;

  return {
    desiredMembers: [...desired].sort(),
    allWorkloadMembers: [...new Set(allWorkloadMembers)].sort(),
    legacyMember,
  };
}

export type RuntimeSqlRole = 'roles/cloudsql.client' | 'roles/cloudsql.instanceUser';
export interface RuntimeSqlBinding { role: RuntimeSqlRole; member: string }
export interface OwnedRuntimeBinding extends RuntimeSqlBinding {
  state: 'grant_pending' | 'owned' | 'revoke_pending';
}

const roles: readonly RuntimeSqlRole[] = ['roles/cloudsql.client', CLOUDSQL_INSTANCE_USER_ROLE];

function isRuntimeWorkloadMember(target: RuntimeIamTarget, member: string): boolean {
  const suffix = `@${target.projectId}.iam.gserviceaccount.com`;
  return member.endsWith(suffix) && /^serviceAccount:sdw-[0-9a-f]{26}$/.test(member.slice(0, -suffix.length));
}

function ledgerPath(stateDirectory: string, target: RuntimeIamTarget): string {
  const hash = createHash('sha256')
    .update(`${target.organizationId}/${target.environmentId}/${target.projectId}`, 'utf8')
    .digest('hex')
    .slice(0, 32);
  return join(stateDirectory, 'runtime-iam-ledger', `${hash}.json`);
}

function parseLedger(raw: string, target: RuntimeIamTarget, allowV1: boolean): OwnedRuntimeBinding[] {
  const parsed = JSON.parse(raw);
  const members = allowV1 && parsed?.version === 1 && Array.isArray(parsed.ownedMembers)
    ? parsed.ownedMembers.map((member: unknown) => ({ role: CLOUDSQL_INSTANCE_USER_ROLE, member, state: 'owned' }))
    : parsed?.version === 2 ? parsed.bindings : null;
  const legacy = 'serviceAccount:' + legacyEnvironmentRuntimeServiceAccountEmail(
    target.organizationId, target.environmentId, target.projectId,
  );
  if (parsed?.organizationId !== target.organizationId || parsed?.environmentId !== target.environmentId ||
      parsed?.projectId !== target.projectId || !Array.isArray(members) ||
      members.some(binding => !binding || !roles.includes(binding.role) ||
        typeof binding.member !== 'string' ||
        !(isRuntimeWorkloadMember(target, binding.member) || (binding.role === CLOUDSQL_INSTANCE_USER_ROLE && binding.member === legacy)) ||
        !['grant_pending', 'owned', 'revoke_pending'].includes(binding.state)) ||
      new Set(members.map(binding => `${binding.role}/${binding.member}`)).size !== members.length) {
    throw new Error('Invalid or mismatched runtime IAM ledger.');
  }
  return members;
}

async function openLedger(store: StructuralArtifactStore, target: RuntimeIamTarget, legacyDirectory?: string) {
  const key = runtimeIamLedgerKey(target);
  const object = await readArtifact(store, key);
  const { organizationId, environmentId, projectId } = target;
  let generation = object?.generation ?? '0';
  const write = async (bindings: readonly OwnedRuntimeBinding[]) => {
    generation = writtenGeneration(await store.put(key,
      artifactJson({ version: 2, organizationId, environmentId, projectId, bindings }), generation));
  };
  if (object) return { bindings: parseLedger(object.bytes.toString(), target, false), write };
  const raw = legacyDirectory ? await readFile(ledgerPath(legacyDirectory, target), 'utf8').catch(error => {
    if (error.code === 'ENOENT') return undefined;
    throw error;
  }) : undefined;
  const bindings = raw === undefined ? [] : parseLedger(raw, target, true);
  await write(bindings);
  return { bindings, write };
}

export async function readOwnedRuntimeBindings(store: StructuralArtifactStore, target: RuntimeIamTarget, legacyDirectory?: string) {
  return (await openLedger(store, target, legacyDirectory)).bindings;
}

export async function readOwnedCloudSqlIamMembers(store: StructuralArtifactStore, target: RuntimeIamTarget, legacyDirectory?: string): Promise<string[]> {
  return [...new Set((await readOwnedRuntimeBindings(store, target, legacyDirectory))
    .filter(binding => binding.role === CLOUDSQL_INSTANCE_USER_ROLE).map(binding => binding.member))].sort();
}

export async function writeOwnedCloudSqlIamMembers(
  store: StructuralArtifactStore, target: RuntimeIamTarget, members: readonly string[], legacyDirectory?: string,
) {
  const ledger = await openLedger(store, target, legacyDirectory);
  const retained = ledger.bindings.filter(binding => binding.role !== CLOUDSQL_INSTANCE_USER_ROLE);
  await ledger.write([
    ...retained, ...[...new Set(members)].sort().map(member => ({ role: CLOUDSQL_INSTANCE_USER_ROLE as RuntimeSqlRole, member, state: 'owned' as const })),
  ]);
}

export async function reconcileOwnedRuntimeBindings(
  store: StructuralArtifactStore, target: RuntimeIamTarget, desired: readonly RuntimeSqlBinding[],
  options: ReconcileRuntimeCloudSqlIamOptions = {}, legacyDirectory?: string,
) {
  if (desired.some(binding => !roles.includes(binding.role) || !isRuntimeWorkloadMember(target, binding.member))) {
    throw new Error('Runtime Cloud SQL IAM grants require a workload Service Account in the target project.');
  }
  const journal = await openLedger(store, target, legacyDirectory);
  let ledger = journal.bindings;
  for (const role of roles) {
    const wanted = new Set(desired.filter(binding => binding.role === role).map(binding => binding.member));
    const tracked = new Map(ledger.filter(binding => binding.role === role).map(binding => [binding.member, binding]));
    const other = ledger.filter(binding => binding.role !== role);
    if (!wanted.size && !tracked.size && role !== CLOUDSQL_INSTANCE_USER_ROLE) continue;
    const persist = async () => {
      ledger = [...other, ...tracked.values()];
      await journal.write(ledger);
    };
    let beforeAttempt = new Map(tracked);
    await reconcileRuntimeCloudSqlIamMembers(target, [...wanted], [...tracked.keys()], {
      ...options, role, ownershipLedger: true,
      beforeWrite: async (grants, revocations) => {
        beforeAttempt = new Map([...tracked].map(([member, binding]) => [member, { ...binding }]));
        for (const member of grants) {
          tracked.set(member, { role, member, state: 'grant_pending' });
        }
        for (const member of revocations) {
          const canonical = canonicalOwnedServiceAccountMember(member)?.canonical;
          const binding = canonical && tracked.get(canonical);
          if (binding && !wanted.has(binding.member)) binding.state = 'revoke_pending';
        }
        await persist();
      },
      afterConflict: async () => {
        tracked.clear();
        for (const [member, binding] of beforeAttempt) tracked.set(member, binding);
        await persist();
      },
    });
    for (const [member, binding] of tracked) {
      if (!wanted.has(member)) {
        // A request whose response was lost can still land after an empty policy read.
        // Keep ownership until the member appears and can be revoked with an etag.
        if (binding.state !== 'grant_pending') tracked.delete(member);
      }
      else if (!options.revokeOnly) binding.state = 'owned';
    }
    await persist();
  }
}

export interface ReconcileRuntimeCloudSqlIamOptions {
  fetchImpl?: typeof fetch;
  resolveToken?: () => Promise<string | null>;
  maxEtagRetries?: number;
  role?: RuntimeSqlRole;
  beforeWrite?: (grants: readonly string[], revocations: readonly string[]) => Promise<void>;
  afterConflict?: () => Promise<void>;
  ownershipLedger?: boolean;
  /** When true, revokes obsolete active/deleted owned members without granting new members yet (used before tofu apply/destroy). */
  revokeOnly?: boolean;
  /** Waits between tries of the project IAM policy read after 429 or 5xx (tests shorten them). */
  readRetry?: TransientReadOptions;
}

interface ProjectIamPolicy {
  version?: number;
  etag?: string;
  bindings?: Array<{ role: string; members: string[]; condition?: unknown }>;
}

function formatManualIamCommands(
  role: RuntimeSqlRole,
  projectId: string,
  toGrant: readonly string[],
  toRevoke: readonly string[],
): string {
  const commands = [
    ...toGrant.map(m => `gcloud projects add-iam-policy-binding ${projectId} --member="${m}" --role="${role}"`),
    ...toRevoke.map(m => `gcloud projects remove-iam-policy-binding ${projectId} --member="${m}" --role="${role}"`),
  ];
  return commands.join('\n');
}

/**
 * Reconciles `roles/cloudsql.instanceUser` on the target project for the exact set of
 * owned per-workload Service Accounts (plus the legacy shared environment Service Account):
 * - Grants missing `desiredMembers` (unless `revokeOnly: true`)
 * - Revokes any active OR GCP `deleted:serviceAccount:<email>?uid=<digits>` binding matching
 *   an owned member that is no longer desired (and any stale deleted-principal binding for a desired member)
 * - Preserves all unrelated members (active or deleted) and all conditional bindings
 * - Uses policy version 3, etags, and bounded 409/412 retries; the policy read is retried after 429 or 5xx
 * - Never silently swallows revoke failures
 */
export async function reconcileRuntimeCloudSqlIamMembers(
  target: RuntimeIamTarget,
  desiredMembers: readonly string[],
  ownedCandidates: readonly string[],
  options: ReconcileRuntimeCloudSqlIamOptions = {},
): Promise<{ granted: string[]; revoked: string[] }> {
  const role = options.role ?? CLOUDSQL_INSTANCE_USER_ROLE;
  const desiredSet = new Set(desiredMembers);
  const ownedSet = new Set([
    ...ownedCandidates,
    ...(options.ownershipLedger ? [] : desiredMembers),
    ...(role === CLOUDSQL_INSTANCE_USER_ROLE ? [`serviceAccount:${legacyEnvironmentRuntimeServiceAccountEmail(
      target.organizationId,
      target.environmentId,
      target.projectId,
    )}`] : []),
  ]);
  const fetchImpl = options.fetchImpl ?? fetch;
  const resolveToken = options.resolveToken ?? (() => getUserAccessToken().catch(() => null));
  const maxRetries = options.maxEtagRetries ?? 3;
  const revokeOnly = options.revokeOnly === true;
  const encodedProject = encodeURIComponent(target.projectId);

  const token = await resolveToken();
  if (!token) {
    const manual = formatManualIamCommands(
      role, target.projectId,
      revokeOnly ? [] : [...desiredSet],
      [...ownedSet].filter(m => !desiredSet.has(m)),
    );
    throw new Error(
      `Could not reconcile ${role} for project "${target.projectId}" because no runtime token is available.\n${manual}`,
    );
  }

  for (let attempt = 0; attempt < maxRetries; attempt += 1) {
    // A read: a quota answer (429) or a brief server error (5xx) is tried again after a short wait.
    const getRes = await googleFetch(fetchImpl,
      `https://cloudresourcemanager.googleapis.com/v1/projects/${encodedProject}:getIamPolicy`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ options: { requestedPolicyVersion: 3 } }),
      },
      { ...options.readRetry, timeoutMs: 8_000 },
    );
    if (!getRes.ok) {
      // Still failing after the shared retries: why, and what to do; or Google's own reason for a refusal.
      const payload = await readGoogleError(getRes);
      const explained = explainGoogleRefusal(getRes.status, payload);
      const busy = isTransientAnswer(getRes.status, payload);
      const why = busy ? ` ${transientReadReason(getRes.status)}` : explained ? ` ${explained.message}` : '';
      const message = `Could not inspect project IAM policy for "${target.projectId}" to reconcile ${role} (HTTP ${getRes.status}).${why}`;
      throw busy ? new IamPolicyBusyError(message) : new Error(message);
    }

    const policy = await readGoogleJson<ProjectIamPolicy>(getRes);
    const bindings = Array.isArray(policy.bindings) ? policy.bindings.map(b => ({ ...b, members: [...b.members] })) : [];
    const matching = bindings.filter(b => b.role === role && b.condition == null);
    const currentMembers = matching.flatMap(binding => binding.members);
    const currentMemberSet = new Set(currentMembers);

    const toGrant = revokeOnly
      ? []
      : [...desiredSet].filter(m => !currentMemberSet.has(m)).sort();

    // Match both exact active owned members not in desiredSet AND GCP deleted-principal
    // representations (`deleted:serviceAccount:<email>?uid=<digits>`) of any owned member.
    const toRevoke = currentMembers
      .filter(member => {
        const parsed = canonicalOwnedServiceAccountMember(member);
        if (!parsed || !ownedSet.has(parsed.canonical)) return false;
        if (parsed.deleted) return true;
        return !desiredSet.has(parsed.canonical);
      })
      .sort();

    if (toGrant.length === 0 && toRevoke.length === 0) {
      return { granted: [], revoked: [] };
    }
    if (options.ownershipLedger && !policy.etag) {
      throw new Error('Cannot reconcile runtime Cloud SQL IAM without a project policy etag.');
    }

    const revokeSet = new Set(toRevoke);
    const nextBindings = bindings.filter(binding => {
      if (!matching.includes(binding)) return true;
      binding.members = binding.members.filter(member => !revokeSet.has(member));
      return binding.members.length > 0;
    });
    const existing = nextBindings.find(binding => matching.includes(binding));
    if (toGrant.length && existing) existing.members.push(...toGrant);
    else if (toGrant.length) nextBindings.push({ role, members: toGrant });
    await options.beforeWrite?.(toGrant, toRevoke);

    const updatedPolicy: ProjectIamPolicy = {
      ...policy,
      version: Math.max(policy.version ?? 3, 3),
      bindings: nextBindings,
    };

    // Carries the policy's etag, so it is tried again only after 429/503 (transient-read.ts); a 409/412
    // below reads the policy again and recomputes.
    const setRes = await googleFetch(fetchImpl,
      `https://cloudresourcemanager.googleapis.com/v1/projects/${encodedProject}:setIamPolicy`,
      {
        method: 'POST',
        headers: { Authorization: 'Bearer ' + token, 'Content-Type': 'application/json' },
        body: JSON.stringify({ policy: updatedPolicy }),
      },
      { timeoutMs: 10_000 },
    );

    if (setRes.ok) {
      return { granted: toGrant, revoked: toRevoke };
    }
    if (setRes.status === 409 || setRes.status === 412) {
      await options.afterConflict?.();
      if (attempt + 1 < maxRetries) continue;
    }

    const manual = formatManualIamCommands(role, target.projectId, toGrant, toRevoke);
    const setPayload = await readGoogleError(setRes);
    const refusal = explainGoogleRefusal(setRes.status, setPayload);
    // Busy (429, 5xx) also after the etag-guarded write's own retries: a later try reads the policy again.
    throw new (isTransientAnswer(setRes.status, setPayload) ? IamPolicyBusyError : Error)(
      `Could not reconcile ${role} on project "${target.projectId}" (HTTP ${setRes.status}).${refusal ? ` ${refusal.message}` : ''} Retry or run:\n${manual}`,
    );
  }

  throw new Error(`Could not reconcile ${role} on project "${target.projectId}" after etag retries.`);
}
