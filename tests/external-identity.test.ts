import { describe, expect, it } from 'vitest';
import {
  externalIdentityAccessMessage, externalIdentityNote, externalIdentityWarning, isExternalIdentityMember, parseExternalIdentity,
} from '../packages/core/src/external-identity';
import { iamMemberKind } from '../packages/core/src/iam';
import { OVERRIDE_CODES, parseConfirmOverrides, requireOverrides } from '../packages/core/src/overrides';

/*
 * Round 19: giving access to an identity from outside Google (workload or workforce identity
 * federation, a Kubernetes service account) asks `external_identity`. The words say what the member
 * string means.
 */

const workload = 'iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/ci';
const workforce = 'iam.googleapis.com/locations/global/workforcePools/staff';
const ONE = 'It signs in through an identity provider outside Google, not with a Google account.';
const MANY = 'They sign in through an identity provider outside Google, not with Google accounts.';

describe('external_identity override code', () => {
  it('is a known code the API accepts in confirmOverrides', () => {
    expect(OVERRIDE_CODES).toContain('external_identity');
    expect([...parseConfirmOverrides({ confirmOverrides: ['external_identity', 'not_a_code'] })]).toEqual(['external_identity']);
  });

  it('is asked on its own: public_access does not answer it', () => {
    const warning = externalIdentityWarning(`principalSet://${workload}/*`, ['roles/viewer'])!;
    expect(warning.code).toBe('external_identity');
    expect(() => requireOverrides(['public_access'], [warning])).toThrow(expect.objectContaining({ code: 'confirmation_required' }));
    expect(requireOverrides(['external_identity'], [warning])).toEqual([warning]);
  });
});

describe('parseExternalIdentity', () => {
  it.each([
    [`principal://${workload}/subject/repo:acme/app:ref:refs/heads/main`,
      { form: 'subject', poolKind: 'workload', pool: 'ci', subject: 'repo:acme/app:ref:refs/heads/main' }],
    [`principal://${workforce}/subject/ana@corp.example`,
      { form: 'subject', poolKind: 'workforce', pool: 'staff', subject: 'ana@corp.example' }],
    [`principalSet://${workload}/group/deployers`, { form: 'group', poolKind: 'workload', pool: 'ci', group: 'deployers' }],
    [`principalSet://${workforce}/group/admins`, { form: 'group', poolKind: 'workforce', pool: 'staff', group: 'admins' }],
    [`principalSet://${workload}/attribute.repository/acme/app`,
      { form: 'attribute', poolKind: 'workload', pool: 'ci', attribute: 'repository', value: 'acme/app' }],
    [`principalSet://${workforce}/attribute.department/finance`,
      { form: 'attribute', poolKind: 'workforce', pool: 'staff', attribute: 'department', value: 'finance' }],
    [`principalSet://${workload}/*`, { form: 'pool', poolKind: 'workload', pool: 'ci' }],
    [`principalSet://${workforce}/*`, { form: 'pool', poolKind: 'workforce', pool: 'staff' }],
    ['serviceAccount:my-project.svc.id.goog[default/api]', { form: 'kubernetes', project: 'my-project', namespace: 'default', name: 'api' }],
    ['principal://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/my-project.svc.id.goog/subject/ns/default/sa/api',
      { form: 'kubernetes', project: 'my-project', namespace: 'default', name: 'api' }],
  ])('reads %s', (member, expected) => {
    expect(parseExternalIdentity(member)).toEqual(expected);
    expect(isExternalIdentityMember(member)).toBe(true);
  });

  it.each([
    // The right pool, a part Soldeck does not know.
    [`principal://${workload}/group/deployers`, { form: 'other', set: false, poolKind: 'workload', pool: 'ci' }],
    [`principal://${workload}/subject/`, { form: 'other', set: false, poolKind: 'workload', pool: 'ci' }],
    [`principalSet://${workload}/subject/repo`, { form: 'other', set: true, poolKind: 'workload', pool: 'ci' }],
    [`principalSet://${workload}/group/`, { form: 'other', set: true, poolKind: 'workload', pool: 'ci' }],
    [`principalSet://${workload}/attribute.repository/`, { form: 'other', set: true, poolKind: 'workload', pool: 'ci' }],
    [`principalSet://${workload}`, { form: 'other', set: true, poolKind: 'workload', pool: 'ci' }],
    [`principalSet://${workforce}/namespace/prod`, { form: 'other', set: true, poolKind: 'workforce', pool: 'staff' }],
    // No pool Soldeck can read.
    ['principal://iam.googleapis.com/something/else', { form: 'other', set: false }],
    ['principalSet://iam.googleapis.com/projects/123/locations/global/workloadIdentityPools/', { form: 'other', set: true }],
    ['principalSet://iam.googleapis.com/*', { form: 'other', set: true }],
  ])('falls back for %s', (member, expected) => {
    expect(parseExternalIdentity(member)).toEqual(expected);
  });

  it.each([
    'user:ana@example.com', 'group:team@example.com', 'serviceAccount:app@my-project.iam.gserviceaccount.com',
    'domain:example.com', 'allUsers', 'allAuthenticatedUsers', 'deleted:user:gone@example.com?uid=1',
    'principal://example.com/pools/x', 'principal://iam.googleapis.com/', 'principalSet://', 'serviceAccount:my-project.svc.id.goog[default]',
    '', ' ', null, undefined, 42, {}, [], Symbol('x'),
  ])('is null for %s (not an identity from outside Google)', member => {
    expect(parseExternalIdentity(member)).toBeNull();
    expect(isExternalIdentityMember(member)).toBe(false);
    expect(externalIdentityAccessMessage(member, 'roles/viewer')).toBeNull();
    expect(externalIdentityNote(member)).toBeNull();
    expect(externalIdentityWarning(member, ['roles/viewer'])).toBeNull();
  });

  it('reads every member Google IAM takes as a workload or workforce identity', () => {
    for (const member of [
      `principal://${workload}/subject/repo`, `principalSet://${workforce}/*`, `principalSet://${workload}/attribute.aws_role/arn:aws:sts::1:assumed-role/x`,
      'principal://iam.googleapis.com/anything', 'principalSet://iam.googleapis.com/x/y/z',
    ]) {
      expect(iamMemberKind(member)).toBe('federated');
      expect(parseExternalIdentity(member)).not.toBeNull();
    }
    expect(iamMemberKind('serviceAccount:my-project.svc.id.goog[default/api]')).toBe('serviceAccount');
  });
});

describe('external identity wording', () => {
  it.each([
    [`principal://${workload}/subject/repo:acme/app`,
      `The identity "repo:acme/app" from the workload identity pool "ci" gets roles/viewer in this project. ${ONE}`],
    [`principal://${workforce}/subject/ana@corp.example`,
      `The identity "ana@corp.example" from the workforce identity pool "staff" gets roles/viewer in this project. ${ONE}`],
    [`principalSet://${workload}/group/deployers`,
      `Every identity in the group "deployers" of the workload identity pool "ci" gets roles/viewer in this project. ${MANY}`],
    [`principalSet://${workforce}/group/admins`,
      `Every identity in the group "admins" of the workforce identity pool "staff" gets roles/viewer in this project. ${MANY}`],
    [`principalSet://${workload}/attribute.repository/acme/app`,
      `Every identity whose attribute repository is "acme/app" in the workload identity pool "ci" gets roles/viewer in this project. ${MANY}`],
    [`principalSet://${workload}/*`,
      'Every identity that can sign in through the workload identity pool "ci" gets roles/viewer in this project. That is the whole pool: anyone its identity providers outside Google accept.'],
    [`principalSet://${workforce}/*`,
      'Every identity that can sign in through the workforce identity pool "staff" gets roles/viewer in this project. That is the whole pool: anyone its identity providers outside Google accept.'],
    ['serviceAccount:my-project.svc.id.goog[default/api]',
      'The Kubernetes service account "default/api" in any GKE cluster of the project my-project gets roles/viewer in this project. It is a Kubernetes identity, not a Google service account.'],
    // Odd input: a general sentence, never an error.
    [`principal://${workload}/group/deployers`, `An identity from the workload identity pool "ci" gets roles/viewer in this project. ${ONE}`],
    [`principalSet://${workforce}/namespace/prod`, `A set of identities from the workforce identity pool "staff" gets roles/viewer in this project. ${MANY}`],
    ['principal://iam.googleapis.com/something/else', `An identity from outside Google gets roles/viewer in this project. ${ONE}`],
    ['principalSet://iam.googleapis.com/*', `A set of identities from outside Google gets roles/viewer in this project. ${MANY}`],
  ])('says what giving access to %s means', (member, message) => {
    expect(externalIdentityAccessMessage(member, 'roles/viewer')).toBe(message);
    expect(externalIdentityWarning(member, ['roles/viewer'])).toEqual({ code: 'external_identity', message });
    expect(message).not.toMatch(/[—–]|undefined|null/);
  });

  it('names the number of roles when there are several, and asks nothing when no role is given', () => {
    const member = `principal://${workload}/subject/repo`;
    expect(externalIdentityWarning(member, ['roles/viewer', 'roles/logging.viewer'])?.message)
      .toBe(`The identity "repo" from the workload identity pool "ci" gets 2 roles in this project. ${ONE}`);
    expect(externalIdentityWarning(member, [])).toBeNull();
  });

  it.each([
    [`principal://${workload}/subject/repo`, `This is the identity "repo" from the workload identity pool "ci". ${ONE}`],
    [`principalSet://${workforce}/group/admins`, `This is every identity in the group "admins" of the workforce identity pool "staff". ${MANY}`],
    [`principalSet://${workload}/*`,
      'This is every identity that can sign in through the workload identity pool "ci". That is the whole pool: anyone its identity providers outside Google accept.'],
    ['serviceAccount:my-project.svc.id.goog[default/api]',
      'This is the Kubernetes service account "default/api" in any GKE cluster of the project my-project. It is a Kubernetes identity, not a Google service account.'],
    ['principalSet://iam.googleapis.com/x', `This is a set of identities from outside Google. ${MANY}`],
  ])('describes %s for the note next to the member', (member, note) => {
    expect(externalIdentityNote(member)).toBe(note);
  });

  it('never throws on odd text', () => {
    const odd = [
      `principal://${workload}/subject/${'x'.repeat(5000)}`, `principalSet://${workload}/attribute./`, `principalSet://${workload}/attribute.a/b/c/d`,
      'principal://iam.googleapis.com/%%%', 'principalSet://iam.googleapis.com/\u0000\n', 'serviceAccount:.svc.id.goog[/]', 'serviceAccount:p.svc.id.goog[a/b][c/d]',
      'principal://iam.googleapis.com/projects//locations//workloadIdentityPools//subject/', `principal://${workload}.svc.id.goog/subject/ns//sa/`,
    ];
    for (const member of odd) {
      expect(() => externalIdentityAccessMessage(member, 'roles/viewer')).not.toThrow();
      expect(() => externalIdentityNote(member)).not.toThrow();
      const message = externalIdentityAccessMessage(member, 'roles/viewer');
      if (message !== null) expect(message).toMatch(/ gets roles\/viewer in this project\. /);
    }
  });
});
