import { afterEach, describe, expect, test, vi } from 'vitest';
import { GcpUserTokenProvider } from '../packages/gcp/src/gcp-token-provider';
import {
  describeLegacyOperator,
  isLegacyOperatorMember,
  legacyOperatorEmail,
  legacyStateBuckets,
  policyWithoutMember,
  removeLegacyOperator,
} from '../packages/gcp/src/gcp-legacy-operator';
import { legacyOperatorGoogle } from '../packages/gcp/src/gcp-legacy-operator-google';

const PROJECT = 'demo-project-1';
const EMAIL = `soldeck-operator@${PROJECT}.iam.gserviceaccount.com`;
const MEMBER = `serviceAccount:${EMAIL}`;
const ACCOUNT_URL = `https://iam.googleapis.com/v1/projects/${PROJECT}/serviceAccounts/${encodeURIComponent(EMAIL)}`;
const PROJECT_GET = `https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}:getIamPolicy`;
const PROJECT_SET = `https://cloudresourcemanager.googleapis.com/v1/projects/${PROJECT}:setIamPolicy`;
const BUCKET_IAM = `https://storage.googleapis.com/storage/v1/b/${PROJECT}-soldeck-state/iam`;
/** The shared bucket of an older install (`SOLDECK_STATE_BUCKET`), recorded for the project. */
const SHARED = 'old-shared-tfstate';
const SHARED_IAM = `https://storage.googleapis.com/storage/v1/b/${SHARED}/iam`;
/** What Google leaves in a policy when the account is deleted while it still holds the role. */
const TOMBSTONE = `deleted:${MEMBER}?uid=104523985677788412345`;

interface Call { method: string; url: string; body?: unknown }
type Route = (call: Call) => Response | undefined;

const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'Content-Type': 'application/json' } });
const notFound = () => json({ error: { code: 404, message: 'Not found', status: 'NOT_FOUND' } }, 404);

function fakeGoogle(route: Route) {
  const calls: Call[] = [];
  const fetchImpl = async (input: RequestInfo | URL, init: RequestInit = {}) => {
    const call: Call = { method: init.method ?? 'GET', url: String(input), body: init.body ? JSON.parse(String(init.body)) : undefined };
    calls.push(call);
    return route(call) ?? json({ error: { code: 500, message: `unexpected ${call.method} ${call.url}` } }, 500);
  };
  return { calls, tokens: new GcpUserTokenProvider({ accessToken: 'test-token', fetchImpl: fetchImpl as typeof fetch }) };
}

const projectPolicy = () => ({
  version: 3, etag: 'BwProject1',
  bindings: [
    { role: 'roles/run.admin', members: [MEMBER, 'user:alice@example.com'] },
    { role: 'roles/storage.admin', members: [MEMBER.toUpperCase().replace('SERVICEACCOUNT', 'serviceAccount')] },
    { role: 'roles/viewer', members: ['user:alice@example.com', `deleted:serviceAccount:other@${PROJECT}.iam.gserviceaccount.com?uid=1`] },
    { role: 'roles/secretmanager.admin', members: [MEMBER], condition: { title: 'only-soldeck', expression: 'true' } },
  ],
});
const bucketPolicy = () => ({ etag: 'CAE=', bindings: [
  { role: 'roles/storage.objectAdmin', members: [MEMBER] },
  { role: 'roles/storage.legacyBucketOwner', members: ['projectOwner:demo-project-1'] },
] });

describe('legacy soldeck-operator', () => {
  test('the email is derived from a validated project id only', () => {
    expect(legacyOperatorEmail(PROJECT)).toBe(EMAIL);
    expect(() => legacyOperatorEmail('Bad/Project')).toThrow('not a valid Google Cloud project ID');
  });

  test('the account is matched in its live form and in the form Google leaves after deleting it, nothing else', () => {
    for (const entry of [MEMBER, MEMBER.toUpperCase(), ` ${MEMBER} `, TOMBSTONE, `deleted:${MEMBER}?uid=1`]) {
      expect(isLegacyOperatorMember(entry, EMAIL), entry).toBe(true);
    }
    for (const entry of [
      'user:alice@example.com', `user:${EMAIL}`, `serviceAccount:x${EMAIL}`, `serviceAccount:${EMAIL}.evil.example`,
      `deleted:${MEMBER}`, `deleted:${MEMBER}?uid=`, `deleted:${MEMBER}?uid=12a`, `deleted:${MEMBER}?uid=1&x=2`,
      `deleted:serviceAccount:other@${PROJECT}.iam.gserviceaccount.com?uid=1`, `deleted:user:${EMAIL}?uid=1`,
    ]) {
      expect(isLegacyOperatorMember(entry, EMAIL), entry).toBe(false);
    }
  });

  test('the buckets to look at: the project bucket first, then each recorded bucket once', () => {
    expect(legacyStateBuckets(PROJECT)).toEqual([`${PROJECT}-soldeck-state`]);
    expect(legacyStateBuckets(PROJECT, [SHARED, null, `${PROJECT}-soldeck-state`, ' ', SHARED, undefined]))
      .toEqual([`${PROJECT}-soldeck-state`, SHARED]);
  });

  test('policyWithoutMember touches only that member and drops empty bindings', () => {
    const { policy, removed } = policyWithoutMember(projectPolicy(), EMAIL);
    expect(removed).toEqual(['roles/run.admin', 'roles/storage.admin', 'roles/secretmanager.admin']);
    expect(policy.bindings).toEqual([
      { role: 'roles/run.admin', members: ['user:alice@example.com'] },
      { role: 'roles/viewer', members: ['user:alice@example.com', `deleted:serviceAccount:other@${PROJECT}.iam.gserviceaccount.com?uid=1`] },
    ]);
    expect(policy.etag).toBe('BwProject1');
  });

  test('describe is read-only and reports roles, who can act as it, and the removal commands', async () => {
    const { calls, tokens } = fakeGoogle(call => {
      if (call.method === 'GET' && call.url === ACCOUNT_URL) return json({ email: EMAIL, disabled: false });
      if (call.url === PROJECT_GET) return json(projectPolicy());
      if (call.method === 'GET' && call.url.startsWith(BUCKET_IAM)) return json(bucketPolicy());
      if (call.url.startsWith(`${ACCOUNT_URL}:getIamPolicy`)) {
        return json({ bindings: [{ role: 'roles/iam.serviceAccountUser', members: ['user:alice@example.com', 'group:ops@example.com'] }] });
      }
      return undefined;
    });
    const result = await describeLegacyOperator(PROJECT, tokens);
    expect(result).toMatchObject({
      exists: true, disabled: false, notes: [],
      projectRoles: [{ role: 'roles/run.admin' }, { role: 'roles/storage.admin' }, { role: 'roles/secretmanager.admin', condition: 'only-soldeck' }],
      stateBuckets: [{ name: `${PROJECT}-soldeck-state`, roles: [{ role: 'roles/storage.objectAdmin', member: MEMBER }] }],
      canActAs: [
        { member: 'user:alice@example.com', role: 'roles/iam.serviceAccountUser' },
        { member: 'group:ops@example.com', role: 'roles/iam.serviceAccountUser' },
      ],
    });
    expect(result.removalCommands).toEqual([
      `gcloud projects remove-iam-policy-binding ${PROJECT} --member=${MEMBER} --role=roles/run.admin`,
      `gcloud projects remove-iam-policy-binding ${PROJECT} --member=${MEMBER} --role=roles/storage.admin`,
      `gcloud projects remove-iam-policy-binding ${PROJECT} --member=${MEMBER} --role=roles/secretmanager.admin --all`,
      `gcloud storage buckets remove-iam-policy-binding gs://${PROJECT}-soldeck-state --member=${MEMBER} --role=roles/storage.objectAdmin`,
      `gcloud iam service-accounts delete ${EMAIL} --project=${PROJECT} --quiet`,
    ]);
    // Only reads: GETs and getIamPolicy.
    expect(calls.every(call => call.method === 'GET' || call.url.includes(':getIamPolicy'))).toBe(true);
  });

  test('describe: no account, no roles, no bucket means nothing to remove; unreadable parts become notes', async () => {
    const { tokens } = fakeGoogle(call => {
      if (call.url === ACCOUNT_URL) return notFound();
      if (call.url === PROJECT_GET) return json({ error: { code: 403, message: 'denied', status: 'PERMISSION_DENIED',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'IAM_PERMISSION_DENIED', metadata: { permission: 'resourcemanager.projects.getIamPolicy' } }] } }, 403);
      if (call.url.startsWith(BUCKET_IAM)) return notFound();
      return undefined;
    });
    const result = await describeLegacyOperator(PROJECT, tokens);
    expect(result.exists).toBe(false);
    expect(result.removalCommands).toEqual([]);
    expect(result.canActAs).toEqual([]);
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]).toContain("could not read the project's access list");
    expect(result.notes[0]).toContain('resourcemanager.projects.getIamPolicy');
  });

  test('remove: etag read-modify-write of only that member, then deletes the account', async () => {
    const { calls, tokens } = fakeGoogle(call => {
      if (call.url === PROJECT_GET) return json(projectPolicy());
      if (call.url === PROJECT_SET) return json({});
      if (call.method === 'GET' && call.url.startsWith(BUCKET_IAM)) return json(bucketPolicy());
      if (call.method === 'PUT' && call.url === BUCKET_IAM) return json({});
      if (call.method === 'DELETE' && call.url === ACCOUNT_URL) return json({});
      return undefined;
    });
    const result = await removeLegacyOperator(PROJECT, tokens);
    expect(result).toEqual({
      projectId: PROJECT, email: EMAIL, deleted: true,
      projectRolesRemoved: ['roles/run.admin', 'roles/storage.admin', 'roles/secretmanager.admin'],
      bucketRolesRemoved: [{ bucket: `${PROJECT}-soldeck-state`, roles: ['roles/storage.objectAdmin'] }],
    });
    const projectWrite = calls.find(call => call.url === PROJECT_SET)!.body as { policy: { etag: string; version: number; bindings: unknown[] } };
    expect(projectWrite.policy.etag).toBe('BwProject1');
    expect(projectWrite.policy.version).toBe(3);
    expect(projectWrite.policy.bindings).toEqual([
      { role: 'roles/run.admin', members: ['user:alice@example.com'] },
      { role: 'roles/viewer', members: ['user:alice@example.com', `deleted:serviceAccount:other@${PROJECT}.iam.gserviceaccount.com?uid=1`] },
    ]);
    const bucketWrite = calls.find(call => call.method === 'PUT')!.body as { etag: string; bindings: unknown[] };
    expect(bucketWrite.etag).toBe('CAE=');
    expect(bucketWrite.bindings).toEqual([{ role: 'roles/storage.legacyBucketOwner', members: ['projectOwner:demo-project-1'] }]);
    expect(calls.map(call => call.method)).toEqual(['POST', 'POST', 'GET', 'PUT', 'DELETE']);
  });

  test('remove: retries on an etag conflict with a fresh read, and never writes when the member is absent', async () => {
    let reads = 0;
    let writes = 0;
    const { calls, tokens } = fakeGoogle(call => {
      if (call.url === PROJECT_GET) {
        reads++;
        const policy = projectPolicy();
        return json({ ...policy, etag: `etag-${reads}`, bindings: reads === 1 ? policy.bindings : [...policy.bindings, { role: 'roles/editor', members: ['user:bob@example.com'] }] });
      }
      if (call.url === PROJECT_SET) {
        writes++;
        return writes === 1 ? json({ error: { code: 409, message: 'There were concurrent policy changes.', status: 'ABORTED' } }, 409) : json({});
      }
      if (call.url.startsWith(BUCKET_IAM)) return json({ etag: 'x', bindings: [{ role: 'roles/storage.admin', members: ['user:alice@example.com'] }] });
      if (call.method === 'DELETE') return notFound();
      return undefined;
    });
    const result = await removeLegacyOperator(PROJECT, tokens);
    expect(reads).toBe(2);
    const last = calls.filter(call => call.url === PROJECT_SET).at(-1)!.body as { policy: { etag: string; bindings: { role: string }[] } };
    expect(last.policy.etag).toBe('etag-2');
    expect(last.policy.bindings.map(binding => binding.role)).toContain('roles/editor');
    expect(result.bucketRolesRemoved).toEqual([]);
    expect(calls.some(call => call.method === 'PUT')).toBe(false);
    expect(result.deleted).toBe(false);
  });

  test('describe: the shared bucket of an older install is read too, and deleted-account entries are reported', async () => {
    const { calls, tokens } = fakeGoogle(call => {
      if (call.method === 'GET' && call.url === ACCOUNT_URL) return json({ email: EMAIL });
      if (call.url === PROJECT_GET) return json({ etag: 'p', bindings: [
        { role: 'roles/run.admin', members: [MEMBER] },
        { role: 'roles/editor', members: [TOMBSTONE, 'user:alice@example.com'] },
      ] });
      if (call.method === 'GET' && call.url.startsWith(BUCKET_IAM)) return json(bucketPolicy());
      if (call.method === 'GET' && call.url.startsWith(SHARED_IAM)) return json({ etag: 's', bindings: [
        { role: 'roles/storage.objectAdmin', members: [MEMBER, 'serviceAccount:soldeck-operator@another-project.iam.gserviceaccount.com'] },
      ] });
      if (call.url.startsWith(`${ACCOUNT_URL}:getIamPolicy`)) return json({});
      return undefined;
    });
    const result = await describeLegacyOperator(PROJECT, tokens, [SHARED, `${PROJECT}-soldeck-state`]);
    expect(result.projectRoles).toEqual([
      { role: 'roles/run.admin', member: MEMBER },
      { role: 'roles/editor', member: TOMBSTONE, deleted: true },
    ]);
    expect(result.stateBuckets).toEqual([
      { name: `${PROJECT}-soldeck-state`, roles: [{ role: 'roles/storage.objectAdmin', member: MEMBER }] },
      { name: SHARED, roles: [{ role: 'roles/storage.objectAdmin', member: MEMBER }] },
    ]);
    expect(result.removalCommands).toEqual([
      `gcloud projects remove-iam-policy-binding ${PROJECT} --member=${MEMBER} --role=roles/run.admin`,
      `gcloud projects remove-iam-policy-binding ${PROJECT} --member='${TOMBSTONE}' --role=roles/editor`,
      `gcloud storage buckets remove-iam-policy-binding gs://${PROJECT}-soldeck-state --member=${MEMBER} --role=roles/storage.objectAdmin`,
      `gcloud storage buckets remove-iam-policy-binding gs://${SHARED} --member=${MEMBER} --role=roles/storage.objectAdmin`,
      `gcloud iam service-accounts delete ${EMAIL} --project=${PROJECT} --quiet`,
    ]);
    // Each bucket is read once, and nothing is written.
    expect(calls.filter(call => call.url.startsWith(BUCKET_IAM))).toHaveLength(1);
    expect(calls.every(call => call.method === 'GET' || call.url.includes(':getIamPolicy'))).toBe(true);
  });

  test('describe: account already deleted, a binding left on the shared bucket is still reported', async () => {
    const { tokens } = fakeGoogle(call => {
      if (call.url === ACCOUNT_URL) return notFound();
      if (call.url === PROJECT_GET) return json({ etag: 'p', bindings: [{ role: 'roles/owner', members: ['user:alice@example.com'] }] });
      if (call.url.startsWith(BUCKET_IAM)) return notFound();
      if (call.url.startsWith(SHARED_IAM)) return json({ etag: 's', bindings: [
        { role: 'roles/storage.objectAdmin', members: [TOMBSTONE] },
        { role: 'roles/storage.admin', members: ['user:alice@example.com'] },
      ] });
      return undefined;
    });
    const result = await describeLegacyOperator(PROJECT, tokens, [SHARED]);
    expect(result).toMatchObject({
      exists: false, projectRoles: [], canActAs: [], notes: [],
      stateBuckets: [{ name: SHARED, roles: [{ role: 'roles/storage.objectAdmin', member: TOMBSTONE, deleted: true }] }],
    });
    // The note and the button stay: there is something left to remove, and no account to delete.
    expect(result.removalCommands).toEqual([
      `gcloud storage buckets remove-iam-policy-binding gs://${SHARED} --member='${TOMBSTONE}' --role=roles/storage.objectAdmin`,
    ]);
  });

  test('describe: a bucket Soldeck cannot read becomes a note that names it; the others are still read', async () => {
    const { tokens } = fakeGoogle(call => {
      if (call.url === ACCOUNT_URL) return notFound();
      if (call.url === PROJECT_GET) return json({ etag: 'p', bindings: [] });
      if (call.url.startsWith(BUCKET_IAM)) return json(bucketPolicy());
      if (call.url.startsWith(SHARED_IAM)) return json({ error: { code: 403, message: 'denied', status: 'PERMISSION_DENIED' } }, 403);
      return undefined;
    });
    const result = await describeLegacyOperator(PROJECT, tokens, [SHARED]);
    expect(result.stateBuckets.map(bucket => bucket.name)).toEqual([`${PROJECT}-soldeck-state`]);
    expect(result.notes).toHaveLength(1);
    expect(result.notes[0]).toContain(`could not read who can use the bucket ${SHARED}`);
  });

  test('remove: both forms go from the project and from every recorded bucket, and only they', async () => {
    const { calls, tokens } = fakeGoogle(call => {
      if (call.url === PROJECT_GET) return json({ version: 1, etag: 'p1', bindings: [
        { role: 'roles/run.admin', members: [MEMBER, TOMBSTONE, 'user:alice@example.com'] },
        { role: 'roles/editor', members: [TOMBSTONE] },
        { role: 'roles/viewer', members: [`deleted:serviceAccount:other@${PROJECT}.iam.gserviceaccount.com?uid=7`] },
      ] });
      if (call.url === PROJECT_SET) return json({});
      if (call.method === 'GET' && call.url.startsWith(BUCKET_IAM)) return json(bucketPolicy());
      if (call.method === 'GET' && call.url.startsWith(SHARED_IAM)) return json({ etag: 's1', bindings: [
        { role: 'roles/storage.objectAdmin', members: [TOMBSTONE, 'serviceAccount:soldeck-operator@another-project.iam.gserviceaccount.com'] },
        { role: 'roles/storage.objectViewer', members: [MEMBER] },
      ] });
      if (call.method === 'PUT') return json({});
      if (call.method === 'DELETE' && call.url === ACCOUNT_URL) return json({});
      return undefined;
    });
    const result = await removeLegacyOperator(PROJECT, tokens, [SHARED]);
    expect(result).toEqual({
      projectId: PROJECT, email: EMAIL, deleted: true,
      projectRolesRemoved: ['roles/run.admin', 'roles/editor'],
      bucketRolesRemoved: [
        { bucket: `${PROJECT}-soldeck-state`, roles: ['roles/storage.objectAdmin'] },
        { bucket: SHARED, roles: ['roles/storage.objectAdmin', 'roles/storage.objectViewer'] },
      ],
    });
    const projectWrite = calls.find(call => call.url === PROJECT_SET)!.body as { policy: { etag: string; bindings: unknown[] } };
    expect(projectWrite.policy).toMatchObject({ etag: 'p1', version: 1 });
    expect(projectWrite.policy.bindings).toEqual([
      { role: 'roles/run.admin', members: ['user:alice@example.com'] },
      { role: 'roles/viewer', members: [`deleted:serviceAccount:other@${PROJECT}.iam.gserviceaccount.com?uid=7`] },
    ]);
    const sharedWrite = calls.find(call => call.method === 'PUT' && call.url === SHARED_IAM)!.body as { etag: string; bindings: unknown[] };
    expect(sharedWrite.etag).toBe('s1');
    expect(sharedWrite.bindings).toEqual([
      { role: 'roles/storage.objectAdmin', members: ['serviceAccount:soldeck-operator@another-project.iam.gserviceaccount.com'] },
    ]);
    // Bindings first, the account last, so deleting it leaves nothing behind.
    expect(calls.at(-1)).toMatchObject({ method: 'DELETE', url: ACCOUNT_URL });
  });

  test('remove: account already deleted, the binding left on the shared bucket is removed', async () => {
    const { calls, tokens } = fakeGoogle(call => {
      if (call.url === PROJECT_GET) return json({ etag: 'p', bindings: [{ role: 'roles/owner', members: ['user:alice@example.com'] }] });
      if (call.url.startsWith(BUCKET_IAM)) return notFound();
      if (call.method === 'GET' && call.url.startsWith(SHARED_IAM)) return json({ etag: 's1', bindings: [
        { role: 'roles/storage.objectAdmin', members: [TOMBSTONE] },
        { role: 'roles/storage.admin', members: ['user:alice@example.com'] },
      ] });
      if (call.method === 'PUT' && call.url === SHARED_IAM) return json({});
      if (call.method === 'DELETE') return notFound();
      return undefined;
    });
    const result = await removeLegacyOperator(PROJECT, tokens, [SHARED]);
    expect(result).toEqual({
      projectId: PROJECT, email: EMAIL, deleted: false, projectRolesRemoved: [],
      bucketRolesRemoved: [{ bucket: SHARED, roles: ['roles/storage.objectAdmin'] }],
    });
    expect(calls.some(call => call.url === PROJECT_SET)).toBe(false);
    const writes = calls.filter(call => call.method === 'PUT');
    expect(writes).toHaveLength(1);
    expect((writes[0]!.body as { bindings: unknown[] }).bindings).toEqual([{ role: 'roles/storage.admin', members: ['user:alice@example.com'] }]);
  });

  test('remove: a policy without an etag is never written', async () => {
    const { calls, tokens } = fakeGoogle(call => {
      if (call.url === PROJECT_GET) return json({ bindings: [{ role: 'roles/run.admin', members: [MEMBER] }] });
      return undefined;
    });
    await expect(removeLegacyOperator(PROJECT, tokens)).rejects.toThrow('did not return a version tag');
    expect(calls.map(call => call.url)).toEqual([PROJECT_GET]);
  });
});

describe('the fake cloud mode', () => {
  afterEach(() => { vi.restoreAllMocks(); });

  test('describes and removes without asking Google: a project that never had the old account', async () => {
    // No request may leave Soldeck, and no sign-in may be looked up (tests/process-guard.ts blocks gcloud).
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('Google was asked in the fake cloud mode.'));
    const google = legacyOperatorGoogle({ SOLDECK_USE_FAKE_CLOUD: 'true' });

    const description = await google.describe(PROJECT, [SHARED]);
    expect(description).toEqual({
      projectId: PROJECT, email: EMAIL, member: MEMBER, exists: false, disabled: false,
      projectRoles: [], stateBuckets: [], canActAs: [], removalCommands: [], notes: [],
    });
    await expect(google.remove(PROJECT, [SHARED])).resolves.toEqual({
      projectId: PROJECT, email: EMAIL, projectRolesRemoved: [], bucketRolesRemoved: [], deleted: false,
    });
    expect(fetchSpy).not.toHaveBeenCalled();
  });

  test('outside the fake cloud mode the calls go to Google as the signed-in account', async () => {
    const fetchSpy = vi.spyOn(globalThis, 'fetch').mockRejectedValue(new Error('no network in tests'));
    const google = legacyOperatorGoogle({});
    // There is no Google sign-in in tests, so the real path stops before any answer.
    await expect(google.describe(PROJECT, [])).rejects.toThrow();
    expect(fetchSpy.mock.calls.every(([input]) => !String(input).includes('storage.googleapis.com'))).toBe(true);
  });
});
