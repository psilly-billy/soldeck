import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  ACCESS_PRESETS, ACCESS_PRESET_IDS, ACCESS_PRESET_ROLES, RETIRED_PRESET_ROLES, accessPresetExtraRoles, applyAccessRoleDiff,
  matchAccessPreset, memberUnconditionalRoles, planAccessPresetChange, planAccessRemoval,
} from '../packages/core/src/access-presets';
import { parseIamMemberAccessRequest } from '../packages/core/src/iam';
import {
  accessChangeBody, accessChangePlan, accessMemberFromInput, accessMemberName, buildAccessMembers, principalNote,
} from '../apps/web/src/components/workspace/access-members-model';

const predefinedRole = /^roles\/[A-Za-z][A-Za-z0-9.]*$/;

describe('access presets', () => {
  it('never include Owner or Editor and only use predefined roles', () => {
    for (const id of ACCESS_PRESET_IDS) {
      const { roles } = ACCESS_PRESETS[id];
      expect(roles.length).toBeGreaterThan(0);
      expect(roles).not.toContain('roles/owner');
      expect(roles).not.toContain('roles/editor');
      for (const role of roles) expect(role).toMatch(predefinedRole);
      expect(new Set(roles).size).toBe(roles.length);
    }
    expect(ACCESS_PRESET_ROLES.has('roles/owner')).toBe(false);
    expect(ACCESS_PRESET_ROLES.has('roles/editor')).toBe(false);
  });

  it('are cumulative so a member preset can be recognised from roles', () => {
    expect(ACCESS_PRESETS.developer.roles).toEqual(expect.arrayContaining([...ACCESS_PRESETS.viewer.roles]));
    expect(ACCESS_PRESETS.admin.roles).toEqual(expect.arrayContaining([...ACCESS_PRESETS.viewer.roles]));
    for (const id of ACCESS_PRESET_IDS) expect(matchAccessPreset([...ACCESS_PRESETS[id].roles].reverse())).toBe(id);
    expect(matchAccessPreset([])).toBe('none');
    expect(matchAccessPreset(['roles/viewer', 'roles/browser'])).toBe('custom');
    expect(matchAccessPreset(['roles/owner'])).toBe('custom');
  });

  it('no longer grants project IAM administration with Admin, but recognises members who still hold it', () => {
    const retired = 'roles/resourcemanager.projectIamAdmin';
    expect(ACCESS_PRESETS.admin.roles).not.toContain(retired);
    expect(ACCESS_PRESET_ROLES.has(retired)).toBe(false);
    expect(RETIRED_PRESET_ROLES.has(retired)).toBe(true);
    expect(matchAccessPreset([...ACCESS_PRESETS.admin.roles, retired])).toBe('admin');
    expect(accessPresetExtraRoles([...ACCESS_PRESETS.admin.roles, retired], 'admin')).toEqual([retired]);
    expect(matchAccessPreset([retired])).toBe('custom');
    // An unrelated extra role still makes the member Custom.
    expect(matchAccessPreset([...ACCESS_PRESETS.admin.roles, 'roles/bigquery.user'])).toBe('custom');
    // Granting Admin to a new member never grants the retired role.
    expect(planAccessPresetChange([], 'admin').grant).not.toContain(retired);
    expect(planAccessPresetChange([...ACCESS_PRESETS.admin.roles, retired], 'viewer').revoke).not.toContain(retired);
  });

  it('plans preset changes that only touch preset roles', () => {
    // Viewer → Developer grants the developer extras and revokes nothing.
    expect(planAccessPresetChange(['roles/viewer'], 'developer')).toEqual({
      grant: ACCESS_PRESETS.developer.roles.filter(role => role !== 'roles/viewer').sort(), revoke: [],
    });
    // Admin → Viewer revokes every admin-only role, but keeps a role outside the presets and Owner.
    const current = [...ACCESS_PRESETS.admin.roles, 'roles/owner', 'roles/bigquery.user'];
    const diff = planAccessPresetChange(current, 'viewer');
    expect(diff.grant).toEqual([]);
    expect(diff.revoke).toEqual(ACCESS_PRESETS.admin.roles.filter(role => role !== 'roles/viewer').sort());
    expect(diff.revoke).not.toContain('roles/owner');
    expect(diff.revoke).not.toContain('roles/bigquery.user');
    expect(planAccessPresetChange(ACCESS_PRESETS.developer.roles, 'developer')).toEqual({ grant: [], revoke: [] });
    expect(planAccessRemoval(['roles/viewer', 'roles/bigquery.user'])).toEqual({ grant: [], revoke: ['roles/bigquery.user', 'roles/viewer'] });
  });

  it('applies a diff without touching conditional bindings or other members', () => {
    const conditional = { role: 'roles/run.admin', members: ['user:ana@example.com'], condition: { title: 'Temp', expression: 'false' } };
    const bindings = [
      conditional,
      { role: 'roles/run.admin', members: ['user:ana@example.com', 'user:bob@example.com'] },
      { role: 'roles/storage.admin', members: ['User:Ana@example.com'] },
    ];
    expect(memberUnconditionalRoles(bindings, 'user:ana@example.com')).toEqual(['roles/run.admin', 'roles/storage.admin']);
    const next = applyAccessRoleDiff(bindings, 'user:ana@example.com',
      { grant: ['roles/viewer'], revoke: ['roles/run.admin', 'roles/storage.admin'] });
    expect(next).toEqual([
      conditional,
      { role: 'roles/run.admin', members: ['user:bob@example.com'] },
      { role: 'roles/viewer', members: ['user:ana@example.com'] },
    ]);
  });
});

describe('parseIamMemberAccessRequest', () => {
  const member = 'user:ana@example.com';
  const base = () => ({
    requestId: randomUUID(), action: 'set_preset', member, preset: 'developer', expectedEtag: 'etag-1',
    confirmation: { member, preset: 'developer', grant: ['roles/viewer'], revoke: [] },
  });

  it('accepts a known preset and sorts the confirmed roles', () => {
    const parsed = parseIamMemberAccessRequest({ ...base(), confirmation: { ...base().confirmation, grant: ['roles/run.developer', 'roles/viewer'] } });
    expect(parsed.confirmation.grant).toEqual(['roles/run.developer', 'roles/viewer']);
  });

  it.each([
    ['unknown preset', { preset: 'owner' }],
    ['owner smuggled into the grant', { confirmation: { member, preset: 'developer', grant: ['roles/owner'], revoke: [] } }],
    ['editor smuggled into the grant', { confirmation: { member, preset: 'developer', grant: ['roles/editor'], revoke: [] } }],
    ['role outside the preset', { confirmation: { member, preset: 'developer', grant: ['roles/run.admin'], revoke: [] } }],
    ['member without prefix', { member: 'ana@example.com' }],
    ['unknown member kind', { member: 'projectOwner:my-project' }],
    ['a preset for a deleted account', { member: 'deleted:user:gone@example.com?uid=1' }],
    ['editor next to a preset role in the grant', { confirmation: { member, preset: 'developer', grant: ['roles/editor', 'roles/viewer'], revoke: [] } }],
    ['a removal that still names a preset', { action: 'remove' }],
    ['extra field', { roles: ['roles/owner'] }],
  ])('rejects %s', (_label, patch) => {
    expect(() => parseIamMemberAccessRequest({ ...base(), ...patch })).toThrow(expect.objectContaining({ status: 400 }));
  });

  it('accepts Google service agents (the server asks for confirmation, warning google_service_agent)', () => {
    const agent = 'serviceAccount:service-123456789012@gcp-sa-cloudsql.iam.gserviceaccount.com';
    expect(parseIamMemberAccessRequest({
      requestId: randomUUID(), action: 'remove', member: agent, expectedEtag: 'e',
      confirmation: { member: agent, grant: [], revoke: ['roles/cloudsql.serviceAgent'] },
    })).toMatchObject({ action: 'remove', member: agent });
  });

  it.each([
    'domain:example.com', 'allUsers', 'allAuthenticatedUsers',
    'principal://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/pool/subject/repo',
    'principalSet://iam.googleapis.com/locations/global/workforcePools/staff/group/admins',
    'serviceAccount:my-project.svc.id.goog[default/api]',
  ])('accepts %s for a preset and for removal', principal => {
    expect(parseIamMemberAccessRequest({ ...base(), member: principal, confirmation: { ...base().confirmation, member: principal } }))
      .toMatchObject({ member: principal, preset: 'developer' });
    expect(parseIamMemberAccessRequest({
      requestId: randomUUID(), action: 'remove', member: principal, expectedEtag: 'e',
      confirmation: { member: principal, grant: [], revoke: ['roles/viewer'] },
    })).toMatchObject({ action: 'remove', member: principal });
  });

  it('accepts removing a deleted account', () => {
    const gone = 'deleted:user:gone@example.com?uid=123456789';
    expect(parseIamMemberAccessRequest({
      requestId: randomUUID(), action: 'remove', member: gone, expectedEtag: 'e',
      confirmation: { member: gone, grant: [], revoke: ['roles/owner'] },
    })).toMatchObject({ action: 'remove', member: gone });
  });

  it('round-trips the body the Access page sends', () => {
    const body = accessChangeBody({
      requestId: randomUUID(), member, change: { action: 'remove' }, diff: { grant: [], revoke: ['roles/viewer'] },
      expectedEtag: 'etag-1',
    });
    expect(parseIamMemberAccessRequest(body)).toMatchObject({ action: 'remove', member, confirmation: { revoke: ['roles/viewer'] } });
  });
});

describe('buildAccessMembers', () => {
  const execution = 'serviceAccount:soldeck-github-webhook@proj.iam.gserviceaccount.com';
  const system = [{ email: 'soldeck-github-webhook@proj.iam.gserviceaccount.com', reason: 'Soldeck uses this account.' }];
  const rows = buildAccessMembers([
    { role: 'roles/viewer', members: ['user:zed@example.com', 'group:team@example.com', 'serviceAccount:app@proj.iam.gserviceaccount.com'] },
    { role: 'roles/run.admin', members: [execution, 'serviceAccount:service-123@gcp-sa-run.iam.gserviceaccount.com'] },
    { role: 'roles/owner', members: ['user:owner@example.com', 'deleted:user:gone@example.com?uid=1'] },
  ], system);

  it('groups people first, then service accounts, then Google-managed agents', () => {
    expect(rows.map(row => [row.section, row.name])).toEqual([
      ['people', 'gone@example.com'],
      ['people', 'owner@example.com'],
      ['people', 'team@example.com'],
      ['people', 'zed@example.com'],
      ['serviceAccounts', 'app@proj.iam.gserviceaccount.com'],
      ['serviceAccounts', 'soldeck-github-webhook@proj.iam.gserviceaccount.com'],
      ['google', 'service-123@gcp-sa-run.iam.gserviceaccount.com'],
    ]);
  });

  it('labels presets and only cautions about Google agents and Soldeck accounts: nothing is locked', () => {
    const byName = Object.fromEntries(rows.map(row => [row.name, row]));
    expect(byName['zed@example.com']).toMatchObject({ presetLabel: 'Viewer', kind: 'user', removeOnly: false, caution: null });
    expect(byName['owner@example.com']).toMatchObject({ presetLabel: 'Owner', isOwner: true, removeOnly: false });
    expect(byName['soldeck-github-webhook@proj.iam.gserviceaccount.com'])
      .toMatchObject({ system: true, removeOnly: false, caution: 'Soldeck uses this account.' });
    expect(byName['service-123@gcp-sa-run.iam.gserviceaccount.com']).toMatchObject({ removeOnly: false, caution: expect.stringMatching(/Managed by Google/) });
    expect(rows.every(row => !('lockReason' in row))).toBe(true);
  });

  it('lists a domain, everyone and a workload identity as members that can be changed here', () => {
    const pool = 'principalSet://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/ci/attribute.repo/acme';
    const byMember = Object.fromEntries(buildAccessMembers([
      { role: 'roles/viewer', members: ['domain:example.com', 'allUsers', 'allAuthenticatedUsers', pool] },
    ], null).map(row => [row.member, row]));
    expect(byMember.allUsers).toMatchObject({ kind: 'public', name: 'Anyone on the internet', removeOnly: false, section: 'people',
      caution: 'This is everyone on the internet, signed in or not.' });
    expect(byMember.allAuthenticatedUsers).toMatchObject({ kind: 'public', name: 'Anyone with a Google account', removeOnly: false });
    expect(byMember['domain:example.com']).toMatchObject({ kind: 'domain', name: 'example.com', removeOnly: false,
      caution: 'This is every account at example.com.' });
    expect(byMember[pool]).toMatchObject({ kind: 'federated', name: pool, removeOnly: false,
      caution: 'This is every identity whose attribute repo is "acme" in the workload identity pool "ci". They sign in through an identity provider outside Google, not with Google accounts.' });
    expect(Object.values(byMember).map(row => row.caution).join(' ')).not.toMatch(/console/i);
  });

  it('lists a deleted account so it can be removed, and only removed', () => {
    const gone = rows.find(row => row.member.startsWith('deleted:'))!;
    expect(gone).toMatchObject({ kind: 'deleted', name: 'gone@example.com', removeOnly: true, roles: ['roles/owner'] });
    expect(gone.caution).toMatch(/was deleted/);
    expect(accessMemberName('deleted:serviceAccount:old@proj.iam.gserviceaccount.com?uid=42')).toBe('old@proj.iam.gserviceaccount.com');
    expect(principalNote('user:ana@example.com')).toBeNull();
  });

  it('says who a workload identity, a workforce identity and a Kubernetes service account are, and nothing for ordinary accounts or half-typed text', () => {
    expect(principalNote('principal://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/ci/subject/repo'))
      .toBe('This is the identity "repo" from the workload identity pool "ci". It signs in through an identity provider outside Google, not with a Google account.');
    expect(principalNote('principalSet://iam.googleapis.com/locations/global/workforcePools/staff/*'))
      .toBe('This is every identity that can sign in through the workforce identity pool "staff". That is the whole pool: anyone its identity providers outside Google accept.');
    expect(principalNote('serviceAccount:my-project.svc.id.goog[default/api]'))
      .toBe('This is the Kubernetes service account "default/api" in any GKE cluster of the project my-project. It is a Kubernetes identity, not a Google service account.');
    expect(principalNote('serviceAccount:app@my-project.iam.gserviceaccount.com')).toBeNull();
    expect(principalNote('group:team@example.com')).toBeNull();
    // Not a member Google takes (yet): no note while it is being typed.
    expect(principalNote('principal://iam.googleapis.com/')).toBeNull();
    expect(principalNote('principalSet://iam.googleapis.com/locations/global/workforcePools/staff/group/a b')).toBeNull();
  });

  it('keeps a retired Admin role as an extra role and still recognises the member as Admin', () => {
    const retired = 'roles/resourcemanager.projectIamAdmin';
    const ana = 'user:ana@example.com';
    const bindings = [...ACCESS_PRESETS.admin.roles, retired].map(role => ({ role, members: [ana] }));
    const [row] = buildAccessMembers(bindings, null);
    expect(row).toMatchObject({ preset: 'admin', presetLabel: 'Admin', extraRoles: [retired] });
    expect(row.roles).toContain(retired);
    // Changing the preset never revokes it; only removal (or Advanced) does.
    expect(accessChangePlan(bindings, ana, { action: 'set_preset', preset: 'developer' }).revoke).not.toContain(retired);
    expect(accessChangePlan(bindings, ana, { action: 'set_preset', preset: 'admin' })).toEqual({ grant: [], revoke: [] });
    expect(accessChangePlan(bindings, ana, { action: 'remove' }).revoke).toContain(retired);
    // Only the retired role on its own is not a preset.
    expect(buildAccessMembers([{ role: retired, members: [ana] }], null)[0]).toMatchObject({ preset: 'custom', extraRoles: [] });
    // Exact preset members have no extras.
    expect(rows.every(row => row.extraRoles.length === 0)).toBe(true);
  });

  it('builds a principal from an email without typing a prefix', () => {
    expect(accessMemberFromInput('user', ' ana@example.com ')).toBe('user:ana@example.com');
    expect(accessMemberFromInput('group', 'user:team@example.com')).toBe('group:team@example.com');
    expect(accessMemberFromInput('user', 'not an email')).toBeNull();
  });

  it('builds a domain, everyone and a workload identity from what the dialog takes', () => {
    expect(accessMemberFromInput('domain', ' example.com ')).toBe('domain:example.com');
    expect(accessMemberFromInput('domain', 'domain:example.com')).toBe('domain:example.com');
    expect(accessMemberFromInput('domain', 'ana@example.com')).toBeNull();
    expect(accessMemberFromInput('public', 'allUsers')).toBe('allUsers');
    expect(accessMemberFromInput('public', 'allAuthenticatedUsers')).toBe('allAuthenticatedUsers');
    expect(accessMemberFromInput('public', 'everyone')).toBeNull();
    const subject = 'principal://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/pool/subject/repo';
    expect(accessMemberFromInput('federated', ` ${subject} `)).toBe(subject);
    expect(accessMemberFromInput('federated', 'principal://example.com/x')).toBeNull();
    expect(accessMemberFromInput('serviceAccount', 'my-project.svc.id.goog[default/api]')).toBe('serviceAccount:my-project.svc.id.goog[default/api]');
  });
});
