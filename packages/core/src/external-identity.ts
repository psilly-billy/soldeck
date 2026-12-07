import type { OverridableWarning } from './overrides';

/*
 * Identities that are not Google accounts (round 19): workload and workforce identity federation
 * (`principal://iam.googleapis.com/...`, `principalSet://iam.googleapis.com/...`) and GKE workload
 * identity written as a service account (`serviceAccount:<project>.svc.id.goog[<namespace>/<name>]`).
 *
 * Giving one of them access asks the `external_identity` warning. The words say what the member
 * string means, because the string itself is hard to read: one identity, a group, everything with
 * an attribute value, or a whole pool. Shared by the server (the warning) and the Access page (the
 * note next to the member). Nothing here throws: text that is not understood gets a general sentence.
 */

export type ExternalIdentityPoolKind = 'workload' | 'workforce';

interface PoolRef {
  poolKind: ExternalIdentityPoolKind;
  /** The pool id, as written in the member. */
  pool: string;
}

export type ExternalIdentity =
  /** `principal://.../subject/<subject>`: one identity. */
  | ({ form: 'subject'; subject: string } & PoolRef)
  /** `principalSet://.../group/<group>`: every identity in a group. */
  | ({ form: 'group'; group: string } & PoolRef)
  /** `principalSet://.../attribute.<name>/<value>`: every identity with that attribute value. */
  | ({ form: 'attribute'; attribute: string; value: string } & PoolRef)
  /** `principalSet://.../*`: every identity of the pool. */
  | ({ form: 'pool' } & PoolRef)
  /** A Kubernetes service account of the GKE clusters of `project`. */
  | { form: 'kubernetes'; project: string; namespace: string; name: string }
  /** A principal or principal set Soldeck cannot read further. `set` is true for `principalSet://`. */
  | ({ form: 'other'; set: boolean } & Partial<PoolRef>);

const federatedMember = /^(principal|principalSet):\/\/iam\.googleapis\.com\/(.+)$/;
const workloadPool = /^projects\/[^/]+\/locations\/[^/]+\/workloadIdentityPools\/([^/]+)(?:\/(.*))?$/;
const workforcePool = /^locations\/[^/]+\/workforcePools\/([^/]+)(?:\/(.*))?$/;
const gkeMember = /^serviceAccount:([^[\]/]+)\.svc\.id\.goog\[([^[\]/]+)\/([^[\]]+)\]$/;
const gkePoolSuffix = '.svc.id.goog';
const gkeSubject = /^ns\/([^/]+)\/sa\/([^/]+)$/;

/**
 * What an IAM member from outside Google names, or null when the member is not one (a Google
 * account, a group, a domain, everyone, or text that is not a member at all).
 */
export function parseExternalIdentity(member: unknown): ExternalIdentity | null {
  if (typeof member !== 'string') return null;
  const gke = gkeMember.exec(member);
  if (gke) return { form: 'kubernetes', project: gke[1]!, namespace: gke[2]!, name: gke[3]! };
  const federated = federatedMember.exec(member);
  if (!federated) return null;
  const set = federated[1] === 'principalSet';
  const path = federated[2]!;
  const workload = workloadPool.exec(path);
  const workforce = workload ? null : workforcePool.exec(path);
  const match = workload ?? workforce;
  if (!match) return { form: 'other', set };
  const ref: PoolRef = { poolKind: workload ? 'workload' : 'workforce', pool: match[1]! };
  const rest = match[2] ?? '';
  if (!set) {
    if (!rest.startsWith('subject/') || rest.length === 'subject/'.length) return { form: 'other', set, ...ref };
    const subject = rest.slice('subject/'.length);
    // GKE's own pool, in the newer spelling: `.../workloadIdentityPools/<project>.svc.id.goog/subject/ns/<namespace>/sa/<name>`.
    const kubernetes = ref.poolKind === 'workload' && ref.pool.endsWith(gkePoolSuffix) ? gkeSubject.exec(subject) : null;
    if (kubernetes && ref.pool.length > gkePoolSuffix.length) {
      return { form: 'kubernetes', project: ref.pool.slice(0, -gkePoolSuffix.length), namespace: kubernetes[1]!, name: kubernetes[2]! };
    }
    return { form: 'subject', subject, ...ref };
  }
  if (rest === '*') return { form: 'pool', ...ref };
  if (rest.startsWith('group/') && rest.length > 'group/'.length) return { form: 'group', group: rest.slice('group/'.length), ...ref };
  const attribute = /^attribute\.([^/]+)\/(.+)$/.exec(rest);
  if (attribute) return { form: 'attribute', attribute: attribute[1]!, value: attribute[2]!, ...ref };
  return { form: 'other', set, ...ref };
}

/** True for a member that is an identity from outside Google (see `parseExternalIdentity`). */
export function isExternalIdentityMember(member: unknown): boolean {
  return parseExternalIdentity(member) !== null;
}

const ONE = 'It signs in through an identity provider outside Google, not with a Google account.';
const MANY = 'They sign in through an identity provider outside Google, not with Google accounts.';
const WHOLE_POOL = 'That is the whole pool: anyone its identity providers outside Google accept.';
const KUBERNETES = 'It is a Kubernetes identity, not a Google service account.';

function poolWords(ref: Partial<PoolRef>): string {
  return `${ref.poolKind === 'workforce' ? 'workforce' : 'workload'} identity pool "${ref.pool}"`;
}

/** `who` starts a sentence ("The identity ..."); `more` is the sentence after it. */
function words(identity: ExternalIdentity): { who: string; more: string } {
  switch (identity.form) {
    case 'subject':
      return { who: `The identity "${identity.subject}" from the ${poolWords(identity)}`, more: ONE };
    case 'group':
      return { who: `Every identity in the group "${identity.group}" of the ${poolWords(identity)}`, more: MANY };
    case 'attribute':
      return { who: `Every identity whose attribute ${identity.attribute} is "${identity.value}" in the ${poolWords(identity)}`, more: MANY };
    case 'pool':
      return { who: `Every identity that can sign in through the ${poolWords(identity)}`, more: WHOLE_POOL };
    case 'kubernetes':
      return {
        who: `The Kubernetes service account "${identity.namespace}/${identity.name}" in any GKE cluster of the project ${identity.project}`,
        more: KUBERNETES,
      };
    default: {
      const from = identity.pool ? `from the ${poolWords(identity)}` : 'from outside Google';
      return identity.set ? { who: `A set of identities ${from}`, more: MANY } : { who: `An identity ${from}`, more: ONE };
    }
  }
}

/**
 * What giving `access` ("roles/viewer", "3 roles") to this member means, in plain words, or null
 * when the member is not an identity from outside Google.
 */
export function externalIdentityAccessMessage(member: unknown, access: string): string | null {
  try {
    const identity = parseExternalIdentity(member);
    if (!identity) return null;
    const { who, more } = words(identity);
    return `${who} gets ${access} in this project. ${more}`;
  } catch {
    return `An identity from outside Google gets ${access} in this project. ${ONE}`;
  }
}

/** Who this member is, for the note next to it on the Access page, or null when it is not an identity from outside Google. */
export function externalIdentityNote(member: unknown): string | null {
  try {
    const identity = parseExternalIdentity(member);
    if (!identity) return null;
    const { who, more } = words(identity);
    return `This is ${who.charAt(0).toLowerCase()}${who.slice(1)}. ${more}`;
  } catch {
    return `This is an identity from outside Google. ${ONE}`;
  }
}

/**
 * The `external_identity` warning for giving `roles` to a workload identity, a workforce identity
 * or a Kubernetes service account, or null (another kind of member, or nothing is given).
 */
export function externalIdentityWarning(member: unknown, roles: readonly string[]): OverridableWarning | null {
  if (!roles.length) return null;
  const message = externalIdentityAccessMessage(member, roles.length === 1 ? roles[0]! : `${roles.length} roles`);
  return message ? { code: 'external_identity', message } : null;
}
