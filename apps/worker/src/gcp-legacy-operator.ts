import { GcpApiError, GcpUserTokenProvider } from './gcp-ops-adapter';

/**
 * Projects connected by an older version of Soldeck have a `soldeck-operator` service account that Soldeck used
 * to act through. Soldeck no longer uses it. This module tells the user what that account still
 * holds and, only when the user asks, removes it: its own project roles, its roles on every state
 * bucket Soldeck used for the project (the project's own bucket and, on installs that set
 * `SOLDECK_STATE_BUCKET`, the shared bucket), then the account itself.
 *
 * When a service account is deleted while it still holds roles, Google keeps those entries in the
 * policy as `deleted:serviceAccount:<email>?uid=<n>`. They count as the account's too: described,
 * removed, and reported even when the account itself is already gone. Nothing else in the policies
 * is touched.
 */
export const LEGACY_OPERATOR_ACCOUNT_ID = 'soldeck-operator';

const PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;
const IAM = 'https://iam.googleapis.com/v1';
const CRM = 'https://cloudresourcemanager.googleapis.com/v1';
const STORAGE = 'https://storage.googleapis.com/storage/v1';
/** Read-modify-write attempts when Google says the policy changed in between (etag conflict). */
const POLICY_ATTEMPTS = 3;

type Tokens = Pick<GcpUserTokenProvider, 'requestJson'>;

interface PolicyBinding { role: string; members?: string[]; condition?: { title?: string; expression?: string } }
interface Policy { version?: number; etag?: string; bindings?: PolicyBinding[]; [key: string]: unknown }

export interface LegacyRole {
  role: string;
  /** The entry exactly as the policy has it: `serviceAccount:<email>`, or `deleted:serviceAccount:<email>?uid=<n>`. */
  member: string;
  /** The account was deleted while it held this role; Google kept the entry. */
  deleted?: true;
  /** The binding has an IAM condition (its title, or the expression). */
  condition?: string;
}

export interface LegacyOperatorDescription {
  projectId: string;
  email: string;
  member: string;
  /** False when the project has no such service account. */
  exists: boolean;
  disabled: boolean;
  /** Roles the account holds on the project. */
  projectRoles: LegacyRole[];
  /** Every state bucket of the project that exists and still holds roles for the account. */
  stateBuckets: LegacyBucketRoles[];
  /** Who may act as the account or manage it (bindings on the service account itself). */
  canActAs: { member: string; role: string }[];
  /** gcloud commands that remove it by hand, in order. Empty when there is nothing to remove. */
  removalCommands: string[];
  /** Parts Soldeck could not read (each a plain sentence). The rest of the answer still holds. */
  notes: string[];
}

export interface LegacyBucketRoles { name: string; roles: LegacyRole[] }

export interface LegacyOperatorRemoval {
  projectId: string;
  email: string;
  projectRolesRemoved: string[];
  /** Per state bucket that held roles for the account. */
  bucketRolesRemoved: { bucket: string; roles: string[] }[];
  /** True when the service account was deleted by this call; false when it did not exist. */
  deleted: boolean;
}

export function legacyOperatorEmail(projectId: string): string {
  if (!PROJECT_ID_PATTERN.test(projectId)) throw new Error(`"${projectId}" is not a valid Google Cloud project ID.`);
  return `${LEGACY_OPERATOR_ACCOUNT_ID}@${projectId}.iam.gserviceaccount.com`;
}

export function legacyStateBucket(projectId: string): string {
  return `${projectId}-soldeck-state`;
}

/**
 * The state buckets to look at for a project: its own bucket, then every other bucket Soldeck
 * recorded for it (the shared bucket of an older install, a bucket its records were moved from).
 */
export function legacyStateBuckets(projectId: string, recorded: readonly (string | null | undefined)[] = []): string[] {
  const names = [legacyStateBucket(projectId), ...recorded.map(name => name?.trim()).filter((name): name is string => Boolean(name))];
  return [...new Set(names)];
}

/**
 * Whether a policy entry is the account: `serviceAccount:<email>`, or what Google leaves after the
 * account is deleted, `deleted:serviceAccount:<email>?uid=<n>`. Compared without case.
 */
export function isLegacyOperatorMember(entry: string, email: string): boolean {
  const value = entry.trim().toLowerCase();
  const live = `serviceaccount:${email.trim().toLowerCase()}`;
  if (value === live) return true;
  const prefix = `deleted:${live}?uid=`;
  return value.startsWith(prefix) && /^\d+$/.test(value.slice(prefix.length));
}

function rolesOf(policy: Policy, email: string): LegacyRole[] {
  return (policy.bindings ?? []).flatMap(binding => (binding.members ?? [])
    .filter(entry => isLegacyOperatorMember(entry, email))
    .map(entry => entry.trim())
    .map(entry => /^deleted:/i.test(entry)
      // The uid is part of the entry, so a deleted one is named exactly as the policy has it.
      ? { member: entry, deleted: true as const }
      : { member: `serviceAccount:${email}` })
    .map(entry => ({
      role: binding.role,
      ...entry,
      ...(binding.condition && { condition: binding.condition.title || binding.condition.expression || 'conditional' }),
    })));
}

/** The policy without the account (live and deleted entries). Only its entries change; empty bindings are dropped. */
export function policyWithoutMember(policy: Policy, email: string): { policy: Policy; removed: string[] } {
  const removed: string[] = [];
  const bindings: PolicyBinding[] = [];
  for (const binding of policy.bindings ?? []) {
    const members = binding.members ?? [];
    const kept = members.filter(entry => !isLegacyOperatorMember(entry, email));
    if (kept.length !== members.length) removed.push(binding.role);
    if (kept.length) bindings.push({ ...binding, members: kept });
  }
  return { policy: { ...policy, bindings }, removed };
}

function failure(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function isStatus(error: unknown, ...statuses: number[]): boolean {
  return error instanceof GcpApiError && statuses.includes(error.status);
}

/** A member as a shell argument. A deleted entry has a `?`, which a shell would expand, so it is quoted. */
function memberArgument(member: string): string {
  return /^[A-Za-z0-9:@._-]+$/.test(member) ? member : `'${member.replaceAll("'", "'\\''")}'`;
}

export function legacyRemovalCommands(
  projectId: string, email: string, projectRoles: readonly LegacyRole[], buckets: readonly LegacyBucketRoles[], exists = true,
): string[] {
  return [
    ...projectRoles.map(({ role, member, condition }) =>
      `gcloud projects remove-iam-policy-binding ${projectId} --member=${memberArgument(member)} --role=${role}${condition ? ' --all' : ''}`),
    ...buckets.flatMap(bucket => bucket.roles.map(({ role, member }) =>
      `gcloud storage buckets remove-iam-policy-binding gs://${bucket.name} --member=${memberArgument(member)} --role=${role}`)),
    ...(exists ? [`gcloud iam service-accounts delete ${email} --project=${projectId} --quiet`] : []),
  ];
}

function projectPolicy(tokens: Tokens, projectId: string): Promise<Policy> {
  return tokens.requestJson<Policy>(projectId, `${CRM}/projects/${encodeURIComponent(projectId)}:getIamPolicy`, {
    method: 'POST', body: JSON.stringify({ options: { requestedPolicyVersion: 3 } }),
  });
}

/** A state bucket's policy, or null when the bucket does not exist. */
async function bucketPolicy(tokens: Tokens, projectId: string, bucket: string): Promise<Policy | null> {
  try {
    return await tokens.requestJson<Policy>(projectId, `${STORAGE}/b/${encodeURIComponent(bucket)}/iam?optionsRequestedPolicyVersion=3`);
  } catch (error) {
    if (isStatus(error, 404)) return null;
    throw error;
  }
}

/**
 * Read-only: what the old `soldeck-operator` account in the project still holds, and who can act
 * as it. `recordedBuckets` are the state buckets Soldeck recorded for the project besides its own.
 */
export async function describeLegacyOperator(
  projectId: string, tokens: Tokens = new GcpUserTokenProvider(), recordedBuckets: readonly (string | null | undefined)[] = [],
): Promise<LegacyOperatorDescription> {
  const email = legacyOperatorEmail(projectId);
  const member = `serviceAccount:${email}`;
  const accountUrl = `${IAM}/projects/${encodeURIComponent(projectId)}/serviceAccounts/${encodeURIComponent(email)}`;
  const notes: string[] = [];
  let exists = true;
  let disabled = false;
  try {
    disabled = (await tokens.requestJson<{ disabled?: boolean }>(projectId, accountUrl)).disabled === true;
  } catch (error) {
    if (!isStatus(error, 404)) throw error;
    exists = false;
  }

  let projectRoles: LegacyRole[] = [];
  try {
    projectRoles = rolesOf(await projectPolicy(tokens, projectId), email);
  } catch (error) {
    notes.push(`Soldeck could not read the project's access list. ${failure(error)}`);
  }

  const stateBuckets: LegacyBucketRoles[] = [];
  for (const name of legacyStateBuckets(projectId, recordedBuckets)) {
    try {
      const policy = await bucketPolicy(tokens, projectId, name);
      const roles = policy ? rolesOf(policy, email) : [];
      if (roles.length) stateBuckets.push({ name, roles });
    } catch (error) {
      notes.push(`Soldeck could not read who can use the bucket ${name}. ${failure(error)}`);
    }
  }

  let canActAs: LegacyOperatorDescription['canActAs'] = [];
  if (exists) {
    try {
      const policy = await tokens.requestJson<Policy>(projectId, `${accountUrl}:getIamPolicy?options.requestedPolicyVersion=3`, { method: 'POST' });
      canActAs = (policy.bindings ?? []).flatMap(binding => (binding.members ?? []).map(entry => ({ member: entry, role: binding.role })));
    } catch (error) {
      notes.push(`Soldeck could not read who can act as ${email}. ${failure(error)}`);
    }
  }

  return {
    projectId, email, member, exists, disabled, projectRoles, stateBuckets, canActAs, notes,
    removalCommands: legacyRemovalCommands(projectId, email, projectRoles, stateBuckets, exists),
  };
}

/**
 * The fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`): Google's answers for a project that never had
 * the old account, as for a project connected after the account was retired. Modelled on what Google
 * answers there: IAM `GET`/`DELETE` of the service account is 404 NOT_FOUND "Unknown service
 * account"; the project's `getIamPolicy` is a version 1 policy with an etag whose bindings do not
 * name the account; a state bucket that was never made is 404 "The specified bucket does not exist.".
 * It never writes; any other request is an error, so a new call cannot reach this fake unnoticed.
 */
export class FakeLegacyOperatorTokens implements Tokens {
  constructor(private readonly owner = 'user:you@example.com') {}

  async requestJson<T>(projectId: string | null, url: string, init: RequestInit = {}): Promise<T> {
    const method = (init.method ?? 'GET').toUpperCase();
    const project = encodeURIComponent(projectId ?? '');
    const accounts = `${IAM}/projects/${project}/serviceAccounts/`;
    if (url.startsWith(accounts) && !url.slice(accounts.length).includes(':') && (method === 'GET' || method === 'DELETE')) {
      throw new GcpApiError('Unknown service account', 404, url);
    }
    if (url === `${CRM}/projects/${project}:getIamPolicy` && method === 'POST') {
      return { version: 1, etag: 'BwYfakeEtag=', bindings: [{ role: 'roles/owner', members: [this.owner] }] } as T;
    }
    if (url.startsWith(`${STORAGE}/b/`) && url.includes('/iam') && method === 'GET') {
      throw new GcpApiError('The specified bucket does not exist.', 404, url);
    }
    throw new Error(`The fake cloud has no answer for ${method} ${url}.`);
  }
}

/** The describe and remove calls Soldeck makes: through the fake cloud when `SOLDECK_USE_FAKE_CLOUD=true`, else as the signed-in account. */
export function legacyOperatorGoogle(env: Record<string, string | undefined> = process.env): {
  describe: (projectId: string, recordedBuckets: readonly string[]) => Promise<LegacyOperatorDescription>;
  remove: (projectId: string, recordedBuckets: readonly string[]) => Promise<LegacyOperatorRemoval>;
} {
  const tokens = env.SOLDECK_USE_FAKE_CLOUD === 'true' ? new FakeLegacyOperatorTokens() : undefined;
  return {
    describe: (projectId, buckets) => describeLegacyOperator(projectId, tokens, buckets),
    remove: (projectId, buckets) => removeLegacyOperator(projectId, tokens, buckets),
  };
}

/** Removes the account from one policy with an etag read-modify-write, retrying when the policy changed in between. */
async function removeFromPolicy(
  read: () => Promise<Policy | null>, write: (policy: Policy) => Promise<unknown>, email: string, what: string,
): Promise<string[]> {
  for (let attempt = 1; ; attempt++) {
    const current = await read();
    if (!current) return [];
    const { policy, removed } = policyWithoutMember(current, email);
    if (!removed.length) return [];
    if (!current.etag) throw new Error(`Google did not return a version tag for ${what}, so Soldeck did not change it.`);
    // Conditional bindings need policy version 3 to be written back unchanged.
    const version = (policy.bindings ?? []).some(binding => binding.condition) ? 3 : current.version;
    try {
      await write({ ...policy, ...(version !== undefined && { version }) });
      return removed;
    } catch (error) {
      if (!isStatus(error, 409, 412) || attempt >= POLICY_ATTEMPTS) throw error;
    }
  }
}

/**
 * Removes the old `soldeck-operator` account from the project, only when the user asks:
 * 1. its roles on the project, 2. its roles on every state bucket of the project (its own and the
 * `recordedBuckets`), 3. the account itself. Entries Google kept for an already deleted account go
 * too. Each policy change is a read-modify-write on the policy's etag that touches only the
 * account's entries.
 */
export async function removeLegacyOperator(
  projectId: string, tokens: Tokens = new GcpUserTokenProvider(), recordedBuckets: readonly (string | null | undefined)[] = [],
): Promise<LegacyOperatorRemoval> {
  const email = legacyOperatorEmail(projectId);
  const project = encodeURIComponent(projectId);

  const projectRolesRemoved = await removeFromPolicy(
    () => projectPolicy(tokens, projectId),
    policy => tokens.requestJson(projectId, `${CRM}/projects/${project}:setIamPolicy`, {
      method: 'POST', body: JSON.stringify({ policy }),
    }),
    email, `the access list of ${projectId}`,
  );

  const bucketRolesRemoved: LegacyOperatorRemoval['bucketRolesRemoved'] = [];
  for (const bucket of legacyStateBuckets(projectId, recordedBuckets)) {
    const roles = await removeFromPolicy(
      () => bucketPolicy(tokens, projectId, bucket),
      policy => tokens.requestJson(projectId, `${STORAGE}/b/${encodeURIComponent(bucket)}/iam`, {
        method: 'PUT', body: JSON.stringify(policy),
      }),
      email, `the bucket ${bucket}`,
    );
    if (roles.length) bucketRolesRemoved.push({ bucket, roles });
  }

  let deleted = true;
  try {
    await tokens.requestJson(projectId, `${IAM}/projects/${project}/serviceAccounts/${encodeURIComponent(email)}`, { method: 'DELETE' });
  } catch (error) {
    if (!isStatus(error, 404)) throw error;
    deleted = false;
  }
  return { projectId, email, projectRolesRemoved, bucketRolesRemoved, deleted };
}
