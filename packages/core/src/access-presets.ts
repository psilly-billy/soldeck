import type { ProjectIamBinding } from './iam';

/**
 * People-first access presets for the project Access page. This is the ONE place that maps a
 * plain-language preset to concrete GCP roles; the server validates preset ids against it.
 *
 * Presets are cumulative (each includes the roles of the one before) so a member's preset can be
 * recognised from their roles. They are a convenience for giving OTHER people access, not Soldeck
 * roles. They carry no basic role (`roles/owner`, `roles/editor`): those can still be granted one by
 * one on the Access page, after a confirmation (warning `basic_role`).
 */
export type AccessPresetId = 'viewer' | 'developer' | 'admin';

export interface AccessPreset {
  id: AccessPresetId;
  label: string;
  description: string;
  roles: readonly string[];
}

const viewerRoles = ['roles/viewer'] as const;
const developerRoles = [
  ...viewerRoles,
  'roles/run.developer',
  'roles/cloudsql.client',
  'roles/secretmanager.secretAccessor',
  'roles/secretmanager.secretVersionAdder',
  'roles/storage.objectAdmin',
  'roles/logging.viewer',
] as const;
const adminRoles = [
  ...viewerRoles,
  'roles/logging.viewer',
  'roles/run.admin',
  'roles/cloudsql.admin',
  'roles/secretmanager.admin',
  'roles/storage.admin',
  'roles/artifactregistry.admin',
  'roles/serviceusage.serviceUsageAdmin',
  'roles/iam.serviceAccountUser',
  // What a change makes besides the resources above, as the signed-in account (infra/opentofu/serverless-core):
  // each workload's own service account, the private network and its connection, schedules, topics,
  // alerts, the private DNS zone of calls to Internal services, the load balancer of domains with its
  // certificates and firewall rules, and the builds of GitHub deploys. Not the project's access policy
  // (`RETIRED_PRESET_ROLES`): a database's bound workloads then need someone who may change it.
  'roles/iam.serviceAccountAdmin',
  'roles/compute.networkAdmin',
  'roles/compute.loadBalancerAdmin',
  'roles/compute.securityAdmin',
  'roles/servicenetworking.networksAdmin',
  'roles/dns.admin',
  'roles/cloudscheduler.admin',
  'roles/pubsub.admin',
  'roles/monitoring.editor',
  'roles/cloudbuild.builds.editor',
] as const;

/**
 * Roles an earlier version of a preset carried. Members who already hold one keep it: preset changes
 * never touch it, it shows as an extra role on the member's row, and it stays manageable under
 * Advanced. It does not stop a member from being recognised as the preset they otherwise match.
 */
export const RETIRED_PRESET_ROLES: ReadonlySet<string> = new Set(['roles/resourcemanager.projectIamAdmin']);

export const ACCESS_PRESETS: Readonly<Record<AccessPresetId, AccessPreset>> = {
  viewer: {
    id: 'viewer',
    label: 'Viewer',
    description: 'Can see everything in this GCP project but change nothing.',
    roles: viewerRoles,
  },
  developer: {
    id: 'developer',
    label: 'Developer',
    description: 'Viewer, plus deploy to services and jobs, connect to databases, read and add secret versions, and read and write bucket objects.',
    roles: developerRoles,
  },
  admin: {
    id: 'admin',
    label: 'Admin',
    description: 'Full control of everything Soldeck manages: services, jobs, databases, secrets, buckets, topics, alerts, domains and images, with the networks and service accounts they need.',
    roles: adminRoles,
  },
};

export const ACCESS_PRESET_IDS: readonly AccessPresetId[] = ['viewer', 'developer', 'admin'];

export function isAccessPresetId(value: unknown): value is AccessPresetId {
  return typeof value === 'string' && (ACCESS_PRESET_IDS as readonly string[]).includes(value);
}

/** Every role that belongs to at least one preset. Preset changes never touch roles outside this set. */
export const ACCESS_PRESET_ROLES: ReadonlySet<string> = new Set(ACCESS_PRESET_IDS.flatMap(id => [...ACCESS_PRESETS[id].roles]));

export type AccessMemberKind = 'user' | 'group' | 'serviceAccount';
export const ACCESS_MEMBER_KINDS: readonly AccessMemberKind[] = ['user', 'group', 'serviceAccount'];

/** `user:ana@example.com` → `{ kind: 'user', email: 'ana@example.com' }`; other principal kinds return null. */
export function parseAccessMember(member: string): { kind: AccessMemberKind; email: string } | null {
  const index = member.indexOf(':');
  if (index < 0) return null;
  const kind = member.slice(0, index);
  const email = member.slice(index + 1);
  if (!(ACCESS_MEMBER_KINDS as readonly string[]).includes(kind) || !email || email.includes(':')) return null;
  return { kind: kind as AccessMemberKind, email };
}

function sameMember(left: string, right: string) {
  return left.toLowerCase() === right.toLowerCase();
}

/** The member's roles from unconditional bindings, sorted. Conditional bindings are ignored. */
export function memberUnconditionalRoles(bindings: readonly ProjectIamBinding[], member: string): string[] {
  return [...new Set(bindings
    .filter(binding => !binding.condition && binding.members.some(value => sameMember(value, member)))
    .map(binding => binding.role))].sort();
}

/**
 * The preset whose roles are exactly `roles` (ignoring retired preset roles, see
 * `RETIRED_PRESET_ROLES`), `custom` when the roles match no preset, or `none` when there are no
 * unconditional roles.
 */
export function matchAccessPreset(roles: readonly string[]): AccessPresetId | 'custom' | 'none' {
  if (new Set(roles).size === 0) return 'none';
  const held = new Set(roles.filter(role => !RETIRED_PRESET_ROLES.has(role)));
  if (held.size === 0) return 'custom';
  for (const id of ACCESS_PRESET_IDS) {
    const presetRoles = ACCESS_PRESETS[id].roles;
    if (presetRoles.length === held.size && presetRoles.every(role => held.has(role))) return id;
  }
  return 'custom';
}

/** Roles the member holds beyond their preset (for example a retired preset role). Empty for `custom` and `none`. */
export function accessPresetExtraRoles(roles: readonly string[], preset: AccessPresetId | 'custom' | 'none'): string[] {
  if (preset === 'custom' || preset === 'none') return [];
  const presetRoles = new Set(ACCESS_PRESETS[preset].roles);
  return [...new Set(roles)].filter(role => !presetRoles.has(role)).sort();
}

export interface AccessRoleDiff {
  grant: string[];
  revoke: string[];
}

/**
 * Role changes that give a member exactly the preset's roles among preset roles: grants the missing
 * preset roles and revokes held preset roles that the new preset does not include. Roles outside
 * every preset (including roles/owner and custom roles) are never touched.
 */
export function planAccessPresetChange(currentRoles: readonly string[], preset: AccessPresetId): AccessRoleDiff {
  const target = new Set(ACCESS_PRESETS[preset].roles);
  const held = new Set(currentRoles);
  return {
    grant: [...target].filter(role => !held.has(role)).sort(),
    revoke: [...held].filter(role => ACCESS_PRESET_ROLES.has(role) && !target.has(role)).sort(),
  };
}

/** Removing a member revokes all of their unconditional roles. Conditional bindings stay. */
export function planAccessRemoval(currentRoles: readonly string[]): AccessRoleDiff {
  return { grant: [], revoke: [...new Set(currentRoles)].sort() };
}

/**
 * Applies a role diff to one member's unconditional bindings. Conditional bindings and every other
 * member are left unchanged; a binding left without members is dropped.
 */
export function applyAccessRoleDiff(bindings: readonly ProjectIamBinding[], member: string, diff: AccessRoleDiff): ProjectIamBinding[] {
  const revoke = new Set(diff.revoke);
  let next = bindings.flatMap(binding => {
    if (binding.condition || !revoke.has(binding.role)) return [binding];
    const members = binding.members.filter(value => !sameMember(value, member));
    return members.length ? [{ ...binding, members }] : [];
  });
  for (const role of diff.grant) {
    const index = next.findIndex(binding => binding.role === role && !binding.condition);
    if (index < 0) next = [...next, { role, members: [member] }];
    else if (!next[index].members.some(value => sameMember(value, member))) {
      next = next.map((binding, i) => i === index ? { ...binding, members: [...binding.members, member] } : binding);
    }
  }
  return next;
}
