import { describe, expect, it } from 'vitest';
import type {
  InvalidProjectCreation} from '../packages/core/src/project-creation';
import { newProjectIdProblem, newProjectNameProblem, parseProjectCreationRequest, PROJECT_ID_TAKEN_MESSAGE,
  ProjectCreationRefused, randomProjectIdSuffix, soldeckNameForNewProject, suggestProjectId, TERMS_NOT_ACCEPTED_MESSAGE,
} from '../packages/core/src/project-creation';
import { ALL_CHECKED_PERMISSIONS } from '../packages/core/src/gcp-permissions';
import { GcpApiError, gcpErrorMessage, gcpErrorReason, TERMS_OF_SERVICE_REASON } from '../packages/gcp/src/gcp-api-error';
import { GcpProjectCreationAdapter } from '../packages/gcp/src/gcp-project-creation';
import { SignInRequiredError } from '../packages/gcp/src/gcp-user-credentials';

interface Call { projectId: string | null; url: URL; method: string; body?: Record<string, unknown> }

/** A fake of the token provider: `answer` returns the JSON Google would send, or throws its refusal. */
function fakeGoogle(answer: (call: Call) => unknown) {
  const calls: Call[] = [];
  const sleeps: number[] = [];
  const adapter = new GcpProjectCreationAdapter({
    tokens: {
      async requestJson<T>(projectId: string | null, url: string, init: RequestInit = {}): Promise<T> {
        const call: Call = {
          projectId, url: new URL(url), method: init.method ?? 'GET',
          ...(init.body ? { body: JSON.parse(String(init.body)) as Record<string, unknown> } : {}),
        };
        calls.push(call);
        return answer(call) as T;
      },
    },
    sleep: async ms => { sleeps.push(ms); },
    pollIntervalMs: 10,
  });
  return { adapter, calls, sleeps };
}

const refused = (status: number, message: string) => new GcpApiError(message, status, 'x');
const input = { projectId: 'example-project', displayName: 'Example project', parent: 'organizations/123456789012' };

describe("Google's rules for a new project", () => {
  it('display name: 4 to 30 letters, digits, spaces, hyphens, single quotes and exclamation marks', () => {
    for (const name of ['Shop', "Bob's shop - prod!", 'A'.repeat(30), '  Shop  ']) expect(newProjectNameProblem(name)).toBeNull();
    expect(newProjectNameProblem('abc')).toBe('Use 4 to 30 characters.');
    expect(newProjectNameProblem('A'.repeat(31))).toBe('Use 4 to 30 characters.');
    for (const name of ['Shop_prod', 'Shop (prod)', 'Shop "prod"', 'Café bar', 'Shop.prod']) {
      expect(newProjectNameProblem(name)).toBe('Use only letters, digits, spaces, hyphens, single quotes and exclamation marks.');
    }
  });

  it('project ID: 6 to 30 lower-case letters, digits and hyphens, starts with a letter, does not end with a hyphen', () => {
    for (const id of ['abcdef', 'shop-prod-123456', `a${'b'.repeat(29)}`]) expect(newProjectIdProblem(id)).toBeNull();
    expect(newProjectIdProblem('abcde')).toBe('Use 6 to 30 characters.');
    expect(newProjectIdProblem(`a${'b'.repeat(30)}`)).toBe('Use 6 to 30 characters.');
    expect(newProjectIdProblem('1abcdef')).toBe('Start with a lower-case letter.');
    expect(newProjectIdProblem('-abcdef')).toBe('Start with a lower-case letter.');
    expect(newProjectIdProblem('Abcdef')).toBe('Start with a lower-case letter.');
    expect(newProjectIdProblem('abc_def')).toBe('Use only lower-case letters, digits and hyphens.');
    expect(newProjectIdProblem('abcDef')).toBe('Use only lower-case letters, digits and hyphens.');
    expect(newProjectIdProblem('abcdef-')).toBe('Do not end with a hyphen.');
  });

  it('suggests an ID from the name: a lower-case slug and a numeric suffix, always valid', () => {
    expect(suggestProjectId('Shop prod', '123456')).toBe('shop-prod-123456');
    expect(suggestProjectId("Bob's  Shop!", '000001')).toBe('bob-s-shop-000001');
    // Too short on its own, starting with a digit, or with no usable letter at all.
    expect(suggestProjectId('Ab', '424242')).toBe('ab-424242');
    expect(suggestProjectId('2024 plans', '424242')).toBe('plans-424242');
    expect(suggestProjectId('!!!', '424242')).toBe('project-424242');
    expect(suggestProjectId('', '424242')).toBe('project-424242');
    // A long name is cut so the whole ID stays within 30 characters and does not end "--".
    const long = suggestProjectId('An extremely long project name!', '123456');
    expect(long).toBe('an-extremely-long-proje-123456');
    expect(long.length).toBeLessThanOrEqual(30);
    for (const name of ['Shop prod', 'Ab', '!!!', 'An extremely long project name!', 'a - - - b', 'Ünïcode name']) {
      expect(newProjectIdProblem(suggestProjectId(name, randomProjectIdSuffix()))).toBeNull();
    }
    expect(randomProjectIdSuffix(() => 0.05)).toBe('000000');
    expect(randomProjectIdSuffix()).toMatch(/^[0-9]{6}$/);
  });

  it("turns Google's name into a name Soldeck accepts", () => {
    expect(soldeckNameForNewProject("Bob's shop!", 'bobs-shop-123456')).toBe('Bob s shop');
    expect(soldeckNameForNewProject("'!'!", 'quote-123456')).toBe('quote-123456');
  });

  it('the server parser accepts only the five fields and checks each one', () => {
    const valid = {
      displayName: ' Example project ', projectId: 'example-project', parent: 'folders/123',
      billingAccount: 'billingAccounts/012345-6789AB-CDEF01', defaultRegion: 'europe-west1',
    };
    expect(parseProjectCreationRequest(valid)).toEqual({ ...valid, displayName: 'Example project' });
    expect(parseProjectCreationRequest({ displayName: 'Shop', projectId: 'shop-123456', defaultRegion: 'us-central1' }))
      .toEqual({ displayName: 'Shop', projectId: 'shop-123456', parent: null, billingAccount: null, defaultRegion: 'us-central1' });
    const field = (value: unknown) => {
      try { parseProjectCreationRequest(value); } catch (error) { return (error as InvalidProjectCreation).field ?? 'none'; }
      return 'accepted';
    };
    expect(field(null)).toBe('none');
    expect(field([valid])).toBe('none');
    expect(field({ ...valid, labels: { a: 'b' } })).toBe('none');
    expect(field({ ...valid, displayName: 'abc' })).toBe('displayName');
    expect(field({ ...valid, displayName: 42 })).toBe('displayName');
    expect(field({ ...valid, projectId: 'Example' })).toBe('projectId');
    expect(field({ ...valid, projectId: 'example-project ' })).toBe('projectId');
    expect(field({ ...valid, parent: 'projects/123' })).toBe('parent');
    expect(field({ ...valid, parent: 'organizations/123/../../x' })).toBe('parent');
    expect(field({ ...valid, parent: '' })).toBe('parent');
    expect(field({ ...valid, billingAccount: 'billingAccounts/nope' })).toBe('billingAccount');
    expect(field({ ...valid, billingAccount: '012345-6789AB-CDEF01' })).toBe('billingAccount');
    expect(field({ ...valid, defaultRegion: 'europe' })).toBe('defaultRegion');
  });
});

describe('where a project can go and which billing accounts can be linked (read-only)', () => {
  it('asks organisations and folders for resourcemanager.projects.create; a failing check answers null', async () => {
    const { adapter, calls } = fakeGoogle(({ url, body }) => {
      expect(body).toEqual({ permissions: ['resourcemanager.projects.create'] });
      if (url.pathname === '/v3/organizations/1:testIamPermissions') return { permissions: ['resourcemanager.projects.create'] };
      if (url.pathname === '/v3/folders/2:testIamPermissions') return {};
      throw refused(503, 'backend error');
    });
    expect(await adapter.canCreateProjectsIn(['organizations/1', 'folders/2', 'folders/3', 'organizations/1'])).toEqual({
      'organizations/1': true, 'folders/2': false, 'folders/3': null,
    });
    expect(calls.every(call => call.method === 'POST' && call.projectId === null)).toBe(true);
    expect(calls.every(call => call.url.hostname === 'cloudresourcemanager.googleapis.com' && call.url.pathname.endsWith(':testIamPermissions'))).toBe(true);
  });

  it('lists every page of billing accounts, checks billing.resourceAssociate on the open ones, and never checks a closed one', async () => {
    const { adapter, calls } = fakeGoogle(({ url, method }) => {
      if (url.pathname === '/v1/billingAccounts' && method === 'GET') {
        return url.searchParams.get('pageToken') === 'p2'
          ? { billingAccounts: [{ name: 'billingAccounts/0000AA-0000AA-0000AA', displayName: 'Old account', open: false }] }
          : {
            billingAccounts: [
              { name: 'billingAccounts/012345-6789AB-CDEF01', displayName: 'My billing account', open: true },
              { name: 'billingAccounts/111111-222222-333333', displayName: 'Company billing', open: true },
              { name: 'billingAccounts/444444-555555-666666', displayName: 'Broken check', open: true },
            ],
            nextPageToken: 'p2',
          };
      }
      if (url.pathname === '/v1/billingAccounts/012345-6789AB-CDEF01:testIamPermissions') return { permissions: ['billing.resourceAssociate'] };
      if (url.pathname === '/v1/billingAccounts/111111-222222-333333:testIamPermissions') return { permissions: [] };
      throw refused(500, 'backend error');
    });
    const list = await adapter.listBillingAccounts();
    expect(list.note).toBeNull();
    expect(list.accounts).toEqual([
      { name: 'billingAccounts/444444-555555-666666', displayName: 'Broken check', open: true, canLink: null },
      { name: 'billingAccounts/111111-222222-333333', displayName: 'Company billing', open: true, canLink: false },
      { name: 'billingAccounts/012345-6789AB-CDEF01', displayName: 'My billing account', open: true, canLink: true },
      { name: 'billingAccounts/0000AA-0000AA-0000AA', displayName: 'Old account', open: false, canLink: null },
    ]);
    expect(calls.every(call => call.url.hostname === 'cloudbilling.googleapis.com' && call.projectId === null)).toBe(true);
    expect(calls.some(call => call.url.pathname.includes('0000AA-0000AA-0000AA'))).toBe(false);
  });

  it('says so in plain words when the billing accounts cannot be listed; a lost sign-in is passed on', async () => {
    const denied = fakeGoogle(() => { throw refused(403, "Your Google account doesn't have billing.accounts.list."); });
    expect(await denied.adapter.listBillingAccounts()).toEqual({
      accounts: [], note: "Soldeck could not list your billing accounts: Your Google account doesn't have billing.accounts.list.",
    });
    // A brand-new account: the plain sentence about the terms, not Google's bare words.
    const newAccount = fakeGoogle(() => { throw refused(400, 'Callers must accept Terms of Service'); });
    expect((await newAccount.adapter.listBillingAccounts()).note).toBe(`Soldeck could not list your billing accounts: ${TERMS_NOT_ACCEPTED_MESSAGE}`);
    const signedOut = fakeGoogle(() => { throw new SignInRequiredError(); });
    await expect(signedOut.adapter.listBillingAccounts()).rejects.toBeInstanceOf(SignInRequiredError);
    await expect(signedOut.adapter.canCreateProjectsIn(['organizations/1'])).rejects.toBeInstanceOf(SignInRequiredError);
  });

  it('a read answered "slow down" is tried again by the token provider (one retry for every read)', async () => {
    let attempts = 0;
    const fetchImpl = async () => {
      // Google's answer to a used-up per-minute read quota.
      if (++attempts < 3) return Response.json({ error: { code: 429, message: 'Quota exceeded for quota metric', status: 'RESOURCE_EXHAUSTED' } }, { status: 429 });
      return Response.json({ permissions: ['resourcemanager.projects.create'] });
    };
    const waits: number[] = [];
    const adapter = new GcpProjectCreationAdapter({ fetchImpl, accessToken: 'token', readRetry: { sleep: async (ms: number) => { waits.push(ms); } } });
    expect(await adapter.canCreateProjectsIn(['organizations/1'])).toEqual({ 'organizations/1': true });
    expect(attempts).toBe(3);
    expect(waits).toEqual([2_000, 5_000]);
  });
});

describe('creating the project', () => {
  it('sends projects.create once, names no quota project, and waits for the operation', async () => {
    let looks = 0;
    const { adapter, calls } = fakeGoogle(({ url, method }) => {
      if (method === 'POST' && url.pathname === '/v3/projects') return { name: 'operations/cp.1234567890', done: false };
      if (method === 'GET' && url.pathname === '/v3/operations/cp.1234567890') {
        return ++looks < 3 ? { name: 'operations/cp.1234567890' } : { name: 'operations/cp.1234567890', done: true, response: { projectId: 'example-project' } };
      }
      throw new Error(`unexpected ${method} ${url}`);
    });
    const operation = await adapter.requestProject(input);
    expect(operation).toEqual({ name: 'operations/cp.1234567890', done: false });
    await adapter.waitForProject(operation);
    expect(calls[0]).toMatchObject({
      projectId: null, method: 'POST',
      body: { projectId: 'example-project', displayName: 'Example project', parent: 'organizations/123456789012' },
    });
    expect(calls.filter(call => call.method === 'POST')).toHaveLength(1);
    expect(calls.filter(call => call.method === 'GET')).toHaveLength(3);
    expect(calls.every(call => call.projectId === null)).toBe(true);
  });

  it('with no organisation it sends no parent', async () => {
    const { adapter, calls } = fakeGoogle(() => ({ name: 'operations/cp.1', done: true }));
    const operation = await adapter.requestProject({ ...input, parent: null });
    await adapter.waitForProject(operation);
    expect(calls).toHaveLength(1);
    expect(calls[0]!.body).toEqual({ projectId: 'example-project', displayName: 'Example project' });
  });

  async function firstCallRefusal(error: Error) {
    const { adapter, calls } = fakeGoogle(() => { throw error; });
    const outcome = await adapter.requestProject(input).then(() => null, (failure: unknown) => failure);
    // The request is never repeated.
    expect(calls).toHaveLength(1);
    return outcome as ProjectCreationRefused;
  }

  it('ID taken: 409, and the 400 "already in use / not available" variants', async () => {
    for (const error of [
      refused(409, 'Requested entity already exists'),
      refused(400, 'Project ID example-project is already in use by another project.'),
      refused(400, 'The project ID you specified is not available.'),
    ]) {
      const refusal = await firstCallRefusal(error);
      expect(refusal).toBeInstanceOf(ProjectCreationRefused);
      expect(refusal).toMatchObject({ kind: 'id_taken', field: 'projectId', status: 409, message: PROJECT_ID_TAKEN_MESSAGE });
    }
  });

  it("permission denied on the parent: Google's reason as it came", async () => {
    const refusal = await firstCallRefusal(refused(403, "Your Google account doesn't have resourcemanager.projects.create on organizations/123456789012."));
    expect(refusal).toMatchObject({
      kind: 'permission', status: 403,
      message: "Your Google account doesn't have resourcemanager.projects.create on organizations/123456789012.",
    });
  });

  it('an invalid ID or name names the field Google complained about', async () => {
    expect(await firstCallRefusal(refused(400, 'project_id contains invalid characters'))).toMatchObject({
      kind: 'invalid', field: 'projectId', message: 'Google did not accept this project. Google said: project_id contains invalid characters.',
    });
    expect(await firstCallRefusal(refused(400, 'display_name is too long'))).toMatchObject({ kind: 'invalid', field: 'displayName' });
  });

  it('an organisation policy, a quota refusal on the call, and Google not answering', async () => {
    expect(await firstCallRefusal(refused(400, 'An organization policy (constraints/resourcemanager.allowedProjectParents) does not allow this.')))
      .toMatchObject({ kind: 'org_policy', message: 'An organization policy (constraints/resourcemanager.allowedProjectParents) does not allow this.' });
    expect(await firstCallRefusal(refused(429, 'The project cannot be created because you have exceeded your allotted project quota.'))).toMatchObject({
      kind: 'quota',
      message: 'Google will not create another project for now: a project limit is reached. Google said: The project cannot be created because you have exceeded your allotted project quota.',
    });
    expect(await firstCallRefusal(refused(502, 'GCP API request could not be sent.'))).toMatchObject({
      kind: 'unavailable', message: 'Google Cloud did not answer. Try again in a minute.',
    });
  });

  it('the Terms of Service not accepted (a brand-new Google Cloud user): its own kind, a plain message and no field', async () => {
    for (const message of [
      'Callers must accept Terms of Service',
      'You must accept the Terms of Service.',
      'The caller has not accepted the Terms of Service for Google Cloud Platform.',
      'Terms of Service have not been accepted.',
    ]) {
      expect(await firstCallRefusal(refused(400, message)), message).toMatchObject({
        kind: 'terms', field: undefined, status: 400, message: TERMS_NOT_ACCEPTED_MESSAGE,
      });
    }
    // As the token provider builds it from Google's answer: the reason comes from the details.
    const payload = { error: { code: 400, status: 'FAILED_PRECONDITION', message: 'Precondition check failed.',
      details: [{ '@type': 'type.googleapis.com/google.rpc.PreconditionFailure', violations: [{ type: 'TOS', subject: 'cloudresourcemanager.googleapis.com' }] }] } };
    expect(gcpErrorReason(payload)).toBe(TERMS_OF_SERVICE_REASON);
    // The shared message stays Google's own words: only the creation reads them as the terms.
    expect(gcpErrorMessage(400, payload)).toBe('Precondition check failed.');
    // An IAM refusal is never read as the terms, whatever its resource is called.
    const iamDenied = { '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'IAM_PERMISSION_DENIED',
      metadata: { resource: 'projects/p/secrets/TERMS_OF_SERVICE_URL' } };
    expect(gcpErrorReason({ error: { code: 403, message: 'Permission denied.', details: [iamDenied] } })).toBe('IAM_PERMISSION_DENIED');
    expect(await firstCallRefusal(new GcpApiError('Precondition check failed.', 400, 'x', TERMS_OF_SERVICE_REASON))).toMatchObject({ kind: 'terms' });
    // A message that only names the terms is not this refusal.
    expect(await firstCallRefusal(refused(400, 'display_name breaks the Terms of Service naming rules'))).toMatchObject({ kind: 'invalid' });
  });

  it('a lost sign-in is passed on unchanged', async () => {
    const { adapter } = fakeGoogle(() => { throw new SignInRequiredError(); });
    await expect(adapter.requestProject(input)).rejects.toBeInstanceOf(SignInRequiredError);
  });

  async function operationRefusal(error: { code: number; message: string; details?: unknown[] }) {
    const { adapter } = fakeGoogle(({ method }) => (method === 'POST'
      ? { name: 'operations/cp.1', done: false }
      : { name: 'operations/cp.1', done: true, error }));
    const operation = await adapter.requestProject(input);
    return adapter.waitForProject(operation).then(() => null, (failure: unknown) => failure as ProjectCreationRefused);
  }

  it("refusals that arrive in the operation's error: quota, organisation policy, permission, ID taken", async () => {
    expect(await operationRefusal({ code: 8, message: 'The project cannot be created because you have exceeded your allotted project quota.' })).toMatchObject({
      kind: 'quota',
      message: 'Google will not create another project for now: a project limit is reached. Google said: The project cannot be created because you have exceeded your allotted project quota.',
    });
    expect(await operationRefusal({
      code: 9, message: 'Constraint violated',
      details: [{
        '@type': 'type.googleapis.com/google.rpc.PreconditionFailure',
        violations: [{ type: 'constraints/resourcemanager.allowedProjectParents', description: 'Projects may only be created in approved folders' }],
      }],
    })).toMatchObject({
      kind: 'org_policy',
      message: 'An organization policy (constraints/resourcemanager.allowedProjectParents) does not allow this. Projects may only be created in approved folders.',
    });
    expect(await operationRefusal({ code: 7, message: "Permission 'resourcemanager.projects.create' denied on resource 'folders/42'" })).toMatchObject({
      kind: 'permission', message: "Your Google account doesn't have resourcemanager.projects.create on folders/42.",
    });
    expect(await operationRefusal({ code: 6, message: 'Requested entity already exists' })).toMatchObject({
      kind: 'id_taken', field: 'projectId', message: PROJECT_ID_TAKEN_MESSAGE,
    });
  });

  it("the Terms of Service refusal in the operation's error: by its words, a TOS violation or an ErrorInfo reason", async () => {
    for (const error of [
      { code: 9, message: 'Callers must accept Terms of Service' },
      { code: 9, message: 'Precondition check failed.',
        details: [{ '@type': 'type.googleapis.com/google.rpc.PreconditionFailure', violations: [{ type: 'TOS', description: 'Terms of Service not accepted' }] }] },
      { code: 9, message: 'Precondition check failed.',
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'TOS_NOT_ACCEPTED', domain: 'cloudresourcemanager.googleapis.com' }] },
      { code: 9, message: 'Precondition check failed.',
        details: [{ '@type': 'type.googleapis.com/google.rpc.Help', links: [{ url: 'https://console.cloud.google.com/termsOfService' }] }] },
    ]) {
      expect(await operationRefusal(error), JSON.stringify(error)).toMatchObject({ kind: 'terms', message: TERMS_NOT_ACCEPTED_MESSAGE });
    }
    // A precondition that is not about the terms keeps its own reading.
    expect(await operationRefusal({ code: 9, message: 'Precondition check failed.' })).toMatchObject({ kind: 'invalid' });
  });

  it('an operation that is already done with an error on the first answer is a refusal too', async () => {
    const { adapter } = fakeGoogle(() => ({ name: 'operations/cp.1', done: true, error: { code: 6, message: 'Requested entity already exists' } }));
    await expect(adapter.requestProject(input)).rejects.toMatchObject({ kind: 'id_taken' });
  });

  it('keeps looking through a hiccup, and stops with a plain sentence when Google takes too long', async () => {
    let looks = 0;
    const hiccup = fakeGoogle(({ method }) => {
      if (method === 'POST') return { name: 'operations/cp.1', done: false };
      if (++looks === 1) throw refused(503, 'backend error');
      return { done: true };
    });
    await hiccup.adapter.waitForProject(await hiccup.adapter.requestProject(input));
    expect(looks).toBe(2);

    let now = 0;
    const slow = new GcpProjectCreationAdapter({
      tokens: { async requestJson<T>() { return { name: 'operations/cp.1', done: false } as T; } },
      sleep: async ms => { now += ms; }, now: () => now, pollIntervalMs: 1_000, pollTimeoutMs: 5_000,
    });
    await expect(slow.waitForProject({ name: 'operations/cp.1', done: false })).rejects.toMatchObject({
      kind: 'timeout', message: 'Google is still creating the project. Check your project list in a few minutes.',
    });
  });
});

describe('linking the billing account', () => {
  it('PUTs billingInfo for the new project with the chosen account', async () => {
    const { adapter, calls } = fakeGoogle(() => ({ billingEnabled: true }));
    await adapter.linkBillingAccount('example-project', 'billingAccounts/012345-6789AB-CDEF01');
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ projectId: null, method: 'PUT', body: { billingAccountName: 'billingAccounts/012345-6789AB-CDEF01' } });
    expect(calls[0]!.url.href).toBe('https://cloudbilling.googleapis.com/v1/projects/example-project/billingInfo');
  });

  it("a refusal carries Google's reason", async () => {
    const { adapter } = fakeGoogle(() => { throw refused(403, "Your Google account doesn't have billing.resourceAssociate on billingAccounts/012345-6789AB-CDEF01."); });
    await expect(adapter.linkBillingAccount('example-project', 'billingAccounts/012345-6789AB-CDEF01')).rejects.toMatchObject({
      kind: 'billing', field: 'billingAccount',
      message: "Your Google account doesn't have billing.resourceAssociate on billingAccounts/012345-6789AB-CDEF01.",
    });
  });
});

describe('what this adapter may ask Google', () => {
  it('the permissions it checks are not project-level and stay out of the project permission catalog', () => {
    expect(ALL_CHECKED_PERMISSIONS).not.toContain('resourcemanager.projects.create');
    expect(ALL_CHECKED_PERMISSIONS).not.toContain('billing.resourceAssociate');
  });

  it('accountHasProject reads the project and treats any failure as "no"', async () => {
    const yes = fakeGoogle(() => ({ projectId: 'example-project', state: 'ACTIVE' }));
    expect(await yes.adapter.accountHasProject('example-project')).toBe(true);
    expect(yes.calls[0]).toMatchObject({ method: 'GET', projectId: null });
    const deleted = fakeGoogle(() => ({ projectId: 'example-project', state: 'DELETE_REQUESTED' }));
    expect(await deleted.adapter.accountHasProject('example-project')).toBe(false);
    const no = fakeGoogle(() => { throw refused(403, 'denied'); });
    expect(await no.adapter.accountHasProject('example-project')).toBe(false);
  });
});
