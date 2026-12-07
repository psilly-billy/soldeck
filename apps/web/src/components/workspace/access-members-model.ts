import type { ProjectIamBinding } from '@soldeck/core';
import {
  ACCESS_PRESETS, accessPresetExtraRoles, matchAccessPreset, memberUnconditionalRoles, planAccessPresetChange, planAccessRemoval,
  type AccessPresetId, type AccessRoleDiff,
} from '../../../../../packages/core/src/access-presets';
import { iamMemberKind, type IamMemberKind } from '../../../../../packages/core/src/iam';
import { externalIdentityNote } from '../../../../../packages/core/src/external-identity';
import { isGoogleServiceAgent, memberCaution, systemServiceAccount, type SystemServiceAccounts } from './iam-model';

export type AccessMemberSection = 'people' | 'serviceAccounts' | 'google';

export interface AccessMemberRow {
  /** Full IAM principal, for example `user:ana@example.com`. */
  member: string;
  /** What the principal is; `other` for a kind Google added that Soldeck does not know yet. */
  kind: IamMemberKind | 'other';
  /** How the member reads in the list, for example `ana@example.com` or "Anyone on the internet". */
  name: string;
  section: AccessMemberSection;
  /** Roles from unconditional bindings, sorted. */
  roles: string[];
  /**
   * Roles held beyond the member's preset, sorted (for example a role an earlier Admin preset
   * granted). Preset changes keep them; they are changed only under Advanced.
   */
  extraRoles: string[];
  /** Conditional bindings are shown but never changed from this page. */
  conditionalRoles: Array<{ role: string; title: string }>;
  preset: AccessPresetId | 'custom' | 'none';
  presetLabel: string;
  /**
   * A caution to read before changing this member (Google-managed agent, part of Soldeck, access
   * for everyone, a deleted account), or null. Never a block.
   */
  caution: string | null;
  /** A deleted account can only be removed: Google gives no access to one. */
  removeOnly: boolean;
  /** One of Soldeck's own service accounts ("Part of Soldeck"). Information only. */
  system: boolean;
  isOwner: boolean;
}

export const KIND_LABELS: Record<AccessMemberRow['kind'], string> = {
  user: 'Person',
  group: 'Group',
  serviceAccount: 'Service account',
  domain: 'Domain',
  public: 'Everyone',
  federated: 'Workload identity',
  deleted: 'Deleted account',
  other: 'Other',
};

const PUBLIC_NAMES: Record<string, string> = {
  allUsers: 'Anyone on the internet',
  allAuthenticatedUsers: 'Anyone with a Google account',
};

/** How a member reads in lists and dialog titles: without its prefix, and in words for the public ones. */
export function accessMemberName(member: string): string {
  const kind = iamMemberKind(member);
  if (kind === 'public') return PUBLIC_NAMES[member] ?? member;
  if (kind === 'federated' || kind === null) return member;
  if (kind === 'deleted') return member.slice(member.indexOf(':', 'deleted:'.length) + 1).replace(/\?uid=\d+$/, '');
  return member.slice(member.indexOf(':') + 1);
}

/**
 * What to know about a member that is not one named Google account (everyone, a whole domain, a
 * deleted account, a workload identity or another identity from outside Google), or null. Shown
 * next to the member and in the dialog; the server asks "Are you sure?" before it gives access to
 * everyone or to a domain (`public_access`) or to an identity from outside Google (`external_identity`).
 */
export function principalNote(member: string): string | null {
  const kind = iamMemberKind(member);
  if (member === 'allUsers') return 'This is everyone on the internet, signed in or not.';
  if (kind === 'public') return 'This is everyone with a Google account, inside or outside your organization.';
  if (kind === 'domain') return `This is every account at ${member.slice('domain:'.length)}.`;
  if (kind === 'deleted') return 'This account was deleted. Its access no longer works. You can remove it.';
  // A workload or workforce identity, or a Kubernetes service account written as a service account.
  if (kind === 'federated' || kind === 'serviceAccount') return externalIdentityNote(member);
  return null;
}

/** The GCP access label: presets name GCP access. A project Owner reads "Owner". */
export function presetLabel(preset: AccessPresetId | 'custom' | 'none', roles: readonly string[] = []): string {
  if (roles.includes('roles/owner')) return 'Owner';
  if (roles.includes('roles/editor') && preset === 'custom') return 'Editor';
  if (preset === 'custom') return 'Custom';
  if (preset === 'none') return 'Conditional only';
  return ACCESS_PRESETS[preset].label;
}

/**
 * One row per principal in the project policy, people first (with domains, everyone, workload
 * identities and deleted accounts), then service accounts, then Google-managed agents.
 */
export function buildAccessMembers(bindings: readonly ProjectIamBinding[], systemAccounts?: SystemServiceAccounts): AccessMemberRow[] {
  const byKey = new Map<string, string>();
  for (const binding of bindings) {
    for (const member of binding.members) {
      const key = member.toLowerCase();
      if (!byKey.has(key)) byKey.set(key, member);
    }
  }
  const order: Record<AccessMemberSection, number> = { people: 0, serviceAccounts: 1, google: 2 };
  return [...byKey.values()].map(member => {
    const kind: AccessMemberRow['kind'] = iamMemberKind(member) ?? 'other';
    const roles = memberUnconditionalRoles(bindings, member);
    const conditionalRoles = bindings
      .filter(binding => binding.condition && binding.members.some(value => value.toLowerCase() === member.toLowerCase()))
      .map(binding => ({ role: binding.role, title: binding.condition!.title }));
    const google = isGoogleServiceAgent(member);
    const system = systemServiceAccount(member, systemAccounts) !== null;
    const section: AccessMemberSection = google ? 'google' : kind === 'serviceAccount' ? 'serviceAccounts' : 'people';
    const preset = matchAccessPreset(roles);
    return {
      member, kind, name: accessMemberName(member), section, roles, extraRoles: accessPresetExtraRoles(roles, preset), conditionalRoles, preset, presetLabel: presetLabel(preset, roles),
      caution: memberCaution(member, systemAccounts) ?? principalNote(member),
      removeOnly: kind === 'deleted',
      system, isOwner: roles.includes('roles/owner'),
    };
  }).sort((a, b) => order[a.section] - order[b.section] || a.name.localeCompare(b.name));
}

/** The kinds of member the Add member dialog can enter, with the words for its one text field. */
export const ACCESS_INPUT_KINDS = {
  user: { label: 'Person', field: 'Email', placeholder: 'ana@example.com', hint: 'Enter a valid email address.' },
  group: { label: 'Group', field: 'Email', placeholder: 'team@example.com', hint: 'Enter a valid email address.' },
  serviceAccount: { label: 'Service account', field: 'Email', placeholder: 'worker@my-project.iam.gserviceaccount.com', hint: 'Enter a valid email address.' },
  domain: { label: 'Domain', field: 'Domain', placeholder: 'example.com', hint: 'Enter a domain, for example example.com.' },
  public: { label: 'Everyone', field: 'Who', placeholder: '', hint: '' },
  federated: {
    label: 'Workload identity',
    field: 'Principal',
    placeholder: 'principal://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/pool/subject/name',
    hint: 'Enter a principal that starts with principal://iam.googleapis.com/ or principalSet://iam.googleapis.com/.',
  },
} as const;
export type AccessInputKind = keyof typeof ACCESS_INPUT_KINDS;
export const ACCESS_INPUT_KIND_IDS = Object.keys(ACCESS_INPUT_KINDS) as AccessInputKind[];
/** The two "everyone" principals, as the Add member dialog offers them. */
export const PUBLIC_MEMBER_CHOICES = Object.entries(PUBLIC_NAMES).map(([member, label]) => ({ member, label }));

/**
 * The IAM principal for what was typed, or null when it is not valid for the kind:
 * `ana@example.com` + `user` gives `user:ana@example.com`, `example.com` + `domain` gives
 * `domain:example.com`, `public` takes `allUsers` or `allAuthenticatedUsers` and `federated` the
 * whole `principal://...` text. Typing the prefix is allowed and not needed.
 */
export function accessMemberFromInput(kind: AccessInputKind, input: string): string | null {
  const value = input.trim();
  const member = kind === 'public' || kind === 'federated' ? value
    : `${kind}:${value.replace(/^(user|group|serviceaccount|domain):/i, '')}`;
  return iamMemberKind(member) === kind ? member : null;
}

/** What a preset change or removal would do to the member in the given policy. */
export function accessChangePlan(
  bindings: readonly ProjectIamBinding[], member: string, change: { action: 'set_preset'; preset: AccessPresetId } | { action: 'remove' },
): AccessRoleDiff {
  const current = memberUnconditionalRoles(bindings, member);
  return change.action === 'remove' ? planAccessRemoval(current) : planAccessPresetChange(current, change.preset);
}

/** Request body of `POST /api/cloud-targets/{id}/iam/members`. */
export function accessChangeBody(input: {
  requestId: string;
  member: string;
  change: { action: 'set_preset'; preset: AccessPresetId } | { action: 'remove' };
  diff: AccessRoleDiff;
  expectedEtag: string;
}) {
  const { requestId, member, change, diff, expectedEtag } = input;
  const preset = change.action === 'set_preset' ? change.preset : undefined;
  return {
    requestId,
    action: change.action,
    member,
    ...(preset ? { preset } : {}),
    expectedEtag,
    confirmation: { member, ...(preset ? { preset } : {}), grant: diff.grant, revoke: diff.revoke },
  };
}

/**
 * Google's basic roles, offered next to the presets. Granting one adds the single role and keeps
 * every other role. The server asks "Are you sure?" (`basic_role`) before it changes anything.
 */
export const BASIC_ROLE_CHOICES = {
  owner: {
    role: 'roles/owner',
    label: 'Owner',
    description: 'Can do everything in this project, including deleting it and changing who has access.',
  },
  editor: {
    role: 'roles/editor',
    label: 'Editor',
    description: 'Can change almost everything in this project, but not who has access.',
  },
} as const;
export type BasicRoleId = keyof typeof BASIC_ROLE_CHOICES;
export const BASIC_ROLE_IDS: readonly BasicRoleId[] = ['owner', 'editor'];
/** What the Add member / Change access dialog can give: a preset or a basic role. */
export type AccessChoice = AccessPresetId | BasicRoleId;

export function isBasicRoleChoice(choice: AccessChoice): choice is BasicRoleId {
  return (BASIC_ROLE_IDS as readonly string[]).includes(choice);
}

/** Granting a basic role adds only that role. */
export function basicRoleChangePlan(bindings: readonly ProjectIamBinding[], member: string, choice: BasicRoleId): AccessRoleDiff {
  const role = BASIC_ROLE_CHOICES[choice].role;
  return { grant: memberUnconditionalRoles(bindings, member).includes(role) ? [] : [role], revoke: [] };
}

/** Request body of `POST /api/cloud-targets/{id}/iam/bindings` for granting a basic role. */
export function basicRoleGrantBody(input: { requestId: string; member: string; choice: BasicRoleId; expectedEtag: string }) {
  const role = BASIC_ROLE_CHOICES[input.choice].role;
  return {
    requestId: input.requestId,
    action: 'grant' as const,
    member: input.member,
    role,
    expectedEtag: input.expectedEtag,
    confirmation: { member: input.member, role },
  };
}
