/**
 * "Set up Google Cloud for me": the decisions of the guided setup (apps/web/src/lib/first-time-setup.ts)
 * and the fake brand-new account the fake cloud plays with SOLDECK_FAKE_NEW_ACCOUNT=true.
 */
import { describe, expect, it } from 'vitest';
import type { BillingOption, CreationOptions } from '../apps/web/src/components/create-project-dialog';
import {
  allApisOn, apiList, apiRefusal, apisOff, apisTermsWording, apisToAskAgain, apisUnconfirmed, billingRecheckDelay, billingSituation,
  billingWaitNote, creationOutcome, defaultParent, FIRST_PROJECT_NAME, plannedApis, recheckedApis, retryOnReturn, RETURN_RETRY_GAP_MS,
  RETURN_RETRY_MAX, SETUP_APIS_BILLING_LINE, SETUP_APIS_LINE, setupProject, showFreeTrialReadyNote, stepAfterOptions, termsIdOf,
} from '../apps/web/src/lib/first-time-setup';
import { requiredGcpApis } from '../packages/core/src';
import { SETUP_APIS } from '../packages/core/src/apis';
import { FAKE_NEW_BILLING_ACCOUNT, FakeProjectCreationAdapter } from '../packages/core/src/fakes/project-creation';
import { FakeServiceUsageAdapter } from '../packages/gcp/src/fakes/gcp-service-usage';
import {
  newProjectIdProblem, newProjectNameProblem, PROJECT_ID_OWNED_MESSAGE, PROJECT_ID_TAKEN_MESSAGE, TERMS_NOT_ACCEPTED_MESSAGE,
} from '../packages/core/src/project-creation';

const open = (name: string, overrides: Partial<BillingOption> = {}): BillingOption =>
  ({ name, displayName: name, open: true, selectable: true, reason: null, ...overrides });
const A = 'billingAccounts/AAAAAA-AAAAAA-AAAAAA';
const B = 'billingAccounts/BBBBBB-BBBBBB-BBBBBB';

function options(overrides: Partial<CreationOptions> = {}): CreationOptions {
  return { account: 'you@example.com', parents: [], noOrganization: true, billingAccounts: [], notes: [], billingNote: null, ...overrides };
}

describe('billing: what the account has', () => {
  it('one usable account, several, none, and none because the list failed', () => {
    expect(billingSituation(options({ billingAccounts: [open(A)] }))).toEqual({ kind: 'one', account: open(A) });
    expect(billingSituation(options({ billingAccounts: [open(A), open(B)] }))).toEqual({ kind: 'several', accounts: [open(A), open(B)] });
    expect(billingSituation(options())).toEqual({ kind: 'none', unusable: 0 });
    // Closed, or the account may not link it: counted, but not offered.
    expect(billingSituation(options({ billingAccounts: [open(A, { open: false, selectable: false }), open(B, { selectable: false })] })))
      .toEqual({ kind: 'none', unusable: 2 });
    // One closed and one usable: that one is chosen.
    expect(billingSituation(options({ billingAccounts: [open(A, { open: false, selectable: false }), open(B)] })).kind).toBe('one');
    expect(billingSituation(options({ billingNote: 'Soldeck could not list your billing accounts: no answer.' })))
      .toEqual({ kind: 'unknown', note: 'Soldeck could not list your billing accounts: no answer.' });
  });

  it('where the setup goes: one is chosen, several are offered, none waits; a choice already made stays', () => {
    const none = { billing: null, skipped: false };
    expect(stepAfterOptions({ kind: 'one', account: open(A) }, none)).toEqual({ step: 'summary', billing: A });
    expect(stepAfterOptions({ kind: 'several', accounts: [open(A), open(B)] }, none)).toEqual({ step: 'billing_choose', billing: null });
    expect(stepAfterOptions({ kind: 'several', accounts: [open(A), open(B)] }, { billing: B, skipped: false })).toEqual({ step: 'summary', billing: B });
    expect(stepAfterOptions({ kind: 'none', unusable: 0 }, none)).toEqual({ step: 'billing_none', billing: null });
    expect(stepAfterOptions({ kind: 'unknown', note: 'x' }, none)).toEqual({ step: 'billing_unknown', billing: null });
    // "Skip for now" is kept even when an account appears later.
    expect(stepAfterOptions({ kind: 'one', account: open(A) }, { billing: null, skipped: true })).toEqual({ step: 'summary', billing: null });
  });

  it('looks again every 5 seconds for 2 minutes, every 15 seconds for 10 more, then stops', () => {
    expect(billingRecheckDelay(0)).toBe(5_000);
    expect(billingRecheckDelay(23)).toBe(5_000);
    expect(billingRecheckDelay(24)).toBe(15_000);
    expect(billingRecheckDelay(63)).toBe(15_000);
    expect(billingRecheckDelay(64)).toBeNull();
    let total = 0;
    for (let attempt = 0; billingRecheckDelay(attempt) !== null; attempt++) total += billingRecheckDelay(attempt)!;
    expect(total).toBe(12 * 60_000);
  });
});

describe('the project the setup proposes', () => {
  it('"Soldeck project", a valid ID made from it, no organisation for a personal account, and the region', () => {
    const project = setupProject(options(), '123456', 'us-central1');
    expect(project).toEqual({ displayName: FIRST_PROJECT_NAME, projectId: 'soldeck-project-123456', parent: null, defaultRegion: 'us-central1' });
    // Never the name Google's free trial gives the project it makes by itself.
    expect(FIRST_PROJECT_NAME.toLowerCase()).not.toBe('my first project');
    expect(newProjectNameProblem(project.displayName)).toBeNull();
    expect(newProjectIdProblem(project.projectId)).toBeNull();
  });

  it('the place "Create project" would choose: the first organisation the account may create projects in', () => {
    const parents: CreationOptions['parents'] = [
      { name: 'organizations/1', displayName: 'Closed', kind: 'organization', depth: 0, selectable: false, reason: 'no' },
      { name: 'folders/2', displayName: 'Team', kind: 'folder', depth: 1, selectable: true, reason: null },
      { name: 'organizations/3', displayName: 'example.com', kind: 'organization', depth: 0, selectable: true, reason: null },
    ];
    expect(defaultParent({ parents })).toBe('organizations/3');
    expect(setupProject({ parents }, '000001', 'europe-west1').parent).toBe('organizations/3');
    expect(defaultParent({ parents: parents.slice(0, 2) })).toBeNull();
    expect(defaultParent(null)).toBeNull();
  });
});

describe('what a creation came to', () => {
  it('running, created, the terms, a taken ID, and any other end', () => {
    expect(creationOutcome({ status: 'running', error: null })).toBe('creating');
    expect(creationOutcome({ status: 'succeeded', error: null, project: 'created' })).toBe('done');
    expect(creationOutcome({ status: 'failed', project: 'not_created', error: { kind: 'terms', message: TERMS_NOT_ACCEPTED_MESSAGE, field: null } })).toBe('terms');
    expect(creationOutcome({ status: 'failed', project: 'not_created', error: { kind: 'id_taken', message: PROJECT_ID_TAKEN_MESSAGE, field: 'projectId' } })).toBe('id_taken');
    expect(creationOutcome({ status: 'failed', project: 'not_created', error: { kind: 'quota', message: 'x', field: null } })).toBe('failed');
    expect(creationOutcome({ status: 'failed', project: 'not_created', error: { kind: 'cancelled', message: 'x', field: null } })).toBe('cancelled');
  });

  it('Soldeck does not know: its own outcome, never "not created" (which would lead to a second project)', () => {
    expect(creationOutcome({ status: 'failed', project: 'unknown', error: { kind: 'unknown', message: 'x', field: null } })).toBe('unknown');
    expect(creationOutcome({ status: 'failed', project: 'unknown', error: { kind: 'id_taken', message: 'x', field: 'projectId' } })).toBe('unknown');
    // Older records: Google did not answer.
    expect(creationOutcome({ status: 'failed', error: { kind: 'timeout', message: 'x', field: null } })).toBe('unknown');
  });

  it('the account\'s own project has the ID: never answered with a new ID', () => {
    expect(creationOutcome({ status: 'failed', project: 'not_created', error: { kind: 'id_owned', message: PROJECT_ID_OWNED_MESSAGE, field: 'projectId' } })).toBe('id_owned');
    // Recorded before `id_owned` existed: told apart by the message.
    expect(creationOutcome({ status: 'failed', project: 'not_created', error: { kind: 'id_taken', message: PROJECT_ID_OWNED_MESSAGE, field: 'projectId' } })).toBe('id_owned');
  });

  it('tries again on return only after the console was opened, never while a request is on its way, 10 s apart and at most 5 times', () => {
    const base = { openedConsole: true, busy: false, tries: 0, lastTryAt: null, now: 100_000 };
    expect(retryOnReturn(base)).toBe(true);
    expect(retryOnReturn({ ...base, openedConsole: false })).toBe(false);
    expect(retryOnReturn({ ...base, busy: true })).toBe(false);
    // A second return from the same console tab: again, once enough time passed.
    expect(retryOnReturn({ ...base, tries: 1, lastTryAt: 100_000 - RETURN_RETRY_GAP_MS + 1 })).toBe(false);
    expect(retryOnReturn({ ...base, tries: 1, lastTryAt: 100_000 - RETURN_RETRY_GAP_MS })).toBe(true);
    expect(retryOnReturn({ ...base, tries: RETURN_RETRY_MAX - 1, lastTryAt: 0 })).toBe(true);
    expect(retryOnReturn({ ...base, tries: RETURN_RETRY_MAX, lastTryAt: 0 })).toBe(false);
  });
});

describe('the fake brand-new account (SOLDECK_FAKE_NEW_ACCOUNT=true)', () => {
  it('has no billing account until 20 seconds after the first list, then one open account', async () => {
    let now = 0;
    const fake = new FakeProjectCreationAdapter({ newAccount: { now: () => now } });
    expect((await fake.listBillingAccounts()).accounts).toEqual([]);
    now = 19_999;
    expect((await fake.listBillingAccounts()).accounts).toEqual([]);
    now = 20_000;
    expect((await fake.listBillingAccounts()).accounts).toEqual([FAKE_NEW_BILLING_ACCOUNT]);
    expect((await fake.listBillingAccounts()).accounts).toHaveLength(1);
  });

  it('creates at once, as a real new account does (Google asks for the terms when the first API is turned on)', async () => {
    const fake = new FakeProjectCreationAdapter({ newAccount: true });
    await expect(fake.requestProject({ projectId: 'soldeck-project-123456', displayName: FIRST_PROJECT_NAME, parent: null })).resolves.toBeTruthy();
    expect(fake.created).toHaveLength(1);
  });

  it('termsRefusals: refuses that many creations for the terms with the real adapter\'s refusal, then creates', async () => {
    const fake = new FakeProjectCreationAdapter({ newAccount: { termsRefusals: 1 } });
    const input = { projectId: 'soldeck-project-123456', displayName: FIRST_PROJECT_NAME, parent: null };
    await expect(fake.requestProject(input)).rejects.toMatchObject({ kind: 'terms', message: TERMS_NOT_ACCEPTED_MESSAGE });
    expect(fake.created).toEqual([]);
    await expect(fake.requestProject(input)).resolves.toMatchObject({ done: false });
    expect(fake.created).toHaveLength(1);
  });

  it('without the setting, the fake creates at once and lists the billing accounts it was given', async () => {
    const fake = new FakeProjectCreationAdapter();
    expect((await fake.listBillingAccounts()).accounts).toEqual([]);
    await expect(fake.requestProject({ projectId: 'shop-000001', displayName: 'Shop', parent: null })).resolves.toBeTruthy();
  });
});

describe('the APIs the setup turns on', () => {
  const ALL = SETUP_APIS.map(api => api.serviceName);

  it('are exactly the ones the connection check reports as off (requiredGcpApis), by name', () => {
    expect([...ALL].sort()).toEqual([...requiredGcpApis].sort());
    expect(new Set(ALL).size).toBe(ALL.length);
    expect(SETUP_APIS_LINE).toBe('Soldeck will also turn on the Google Cloud APIs it needs: Service Usage, Cloud Resource Manager, Cloud Storage, Cloud Run, Cloud SQL and Secret Manager.');
    expect(SETUP_APIS_BILLING_LINE).toBe('Without billing, Google refuses some of them (usually Cloud Run and Secret Manager); Soldeck shows which.');
    expect(apiList(['A'])).toBe('A');
    expect(apiList(['A', 'B'])).toBe('A and B');
  });

  it('skips the ones on and asks Google for every other one: needing billing is never assumed', () => {
    const on = new Set(['serviceusage.googleapis.com', 'run.googleapis.com']);
    expect(Object.fromEntries(plannedApis(on).map(result => [result.serviceName, result.state]))).toEqual({
      'serviceusage.googleapis.com': 'on', 'cloudresourcemanager.googleapis.com': 'waiting', 'storage.googleapis.com': 'waiting',
      'run.googleapis.com': 'on', 'sqladmin.googleapis.com': 'waiting', 'secretmanager.googleapis.com': 'waiting',
    });
    expect(plannedApis(null).map(result => result.state)).toEqual(ALL.map(() => 'waiting'));
    expect(apisOff(on)).toEqual(['Cloud Resource Manager', 'Cloud Storage', 'Cloud SQL', 'Secret Manager']);
    expect(apisOff(null)).toEqual(SETUP_APIS.map(api => api.label));
  });

  it('reads refusals, says which APIs wait for billing, and opens the project only when all are on', () => {
    expect(apiRefusal('terms_not_accepted')).toBe('terms');
    expect(apiRefusal('billing_required')).toBe('billing');
    expect(apiRefusal('confirmation_required')).toBe('confirm');
    expect(apiRefusal('permission_denied')).toBe('failed');
    expect(apiRefusal(undefined)).toBe('failed');
    const planned = plannedApis(null);
    const billed = planned.map(result => (['run.googleapis.com', 'sqladmin.googleapis.com', 'secretmanager.googleapis.com'].includes(result.serviceName)
      ? { ...result, state: 'billing' as const } : { ...result, state: 'turned_on' as const }));
    expect(billingWaitNote(billed)).toBe('Cloud Run, Cloud SQL and Secret Manager turn on once the project has billing.');
    expect(billingWaitNote(billed.map(result => (result.serviceName === 'run.googleapis.com' ? result : { ...result, state: 'turned_on' as const }))))
      .toBe('Cloud Run turns on once the project has billing.');
    expect(billingWaitNote(planned)).toBeNull();
    expect(showFreeTrialReadyNote({ billing: 'linked', results: planned })).toBe(true);
    expect(showFreeTrialReadyNote({ billing: 'none', results: planned })).toBe(false);
    expect(showFreeTrialReadyNote({ billing: 'not_linked', results: planned })).toBe(false);
    expect(showFreeTrialReadyNote({ billing: null, results: billed })).toBe(false);
    expect(showFreeTrialReadyNote({ billing: null, results: planned })).toBe(true);
    expect(allApisOn(planned)).toBe(false);
    expect(allApisOn(planned.map(result => ({ ...result, state: 'turned_on' as const })))).toBe(true);
    expect(allApisOn([])).toBe(false);
  });

  it('a line Google did not confirm is read again: on in the list → turned on; the user\'s confirmation is never asked again here', () => {
    const results = plannedApis(null).map((result, index) => ({ ...result, state: (['unconfirmed', 'pending', 'failed', 'turned_on', 'confirm', 'billing'] as const)[index]! }));
    expect(apisUnconfirmed(results)).toBe(true);
    const rechecked = recheckedApis(results, new Set(['serviceusage.googleapis.com', 'storage.googleapis.com']));
    expect(rechecked.map(result => result.state)).toEqual(['turned_on', 'pending', 'turned_on', 'turned_on', 'confirm', 'billing']);
    expect(recheckedApis(results, null)).toEqual(results);
    expect(apisToAskAgain(rechecked)).toBe(true);
    expect(apisToAskAgain(rechecked.map(result => (result.state === 'confirm' ? result : { ...result, state: 'on' as const })))).toBe(false);
  });

  it('the terms step follows the terms Google named', () => {
    expect(termsIdOf(undefined, 'https://console.developers.google.com/terms/cloud')).toBe('cloud');
    expect(termsIdOf(undefined, 'https://console.developers.google.com/terms/maps')).toBe('maps');
    expect(termsIdOf('maps', 'https://console.developers.google.com/terms')).toBe('maps');
    expect(termsIdOf('bad id!', 'https://console.cloud.google.com/')).toBe('cloud');
    expect(apisTermsWording('cloud').title).toBe("Accept Google Cloud's terms");
    expect(apisTermsWording('maps')).toEqual({
      title: 'Accept Google\'s "maps" terms',
      text: 'Google asks you to accept its "maps" terms once, on its own page, before it turns on these APIs. Soldeck cannot do this for you.',
    });
  });
});

describe('the fake brand-new account turning on APIs (SOLDECK_FAKE_NEW_ACCOUNT=true)', () => {
  it('refuses the first API for the terms with Google\'s real answer, then turns on APIs; those needing billing wait for it', async () => {
    let billed = false;
    const fake = new FakeServiceUsageAdapter(undefined, { newAccount: { hasBilling: () => billed } });
    expect((await fake.listEnabledServices('p-1')).services).toEqual([]);
    await expect(fake.enableService('p-1', 'serviceusage.googleapis.com')).rejects.toMatchObject({
      code: 'terms_not_accepted', status: 400,
      message: "Google Cloud needs you to accept its terms once before APIs can be turned on. Open Google's terms page (https://console.developers.google.com/terms/cloud), accept them, then try again.",
      details: { projectId: 'p-1', serviceName: 'serviceusage.googleapis.com', termsUrl: 'https://console.developers.google.com/terms/cloud' },
    });
    await expect(fake.enableService('p-1', 'serviceusage.googleapis.com')).resolves.toEqual({ status: 'succeeded' });
    await expect(fake.enableService('p-1', 'storage.googleapis.com')).resolves.toEqual({ status: 'succeeded' });
    await expect(fake.enableService('p-1', 'run.googleapis.com')).rejects.toMatchObject({ code: 'billing_required', status: 400 });
    billed = true;
    await expect(fake.enableService('p-1', 'run.googleapis.com')).resolves.toEqual({ status: 'succeeded' });
    expect((await fake.listEnabledServices('p-1')).services.map(service => service.serviceName))
      .toEqual(['run.googleapis.com', 'serviceusage.googleapis.com', 'storage.googleapis.com']);
  });

  it('without the setting, the fake turns APIs on at once and starts with the usual ones on', async () => {
    const fake = new FakeServiceUsageAdapter();
    expect((await fake.listEnabledServices('p-1')).services.length).toBeGreaterThan(0);
    await expect(fake.enableService('p-1', 'sqladmin.googleapis.com')).resolves.toEqual({ status: 'succeeded' });
  });
});
