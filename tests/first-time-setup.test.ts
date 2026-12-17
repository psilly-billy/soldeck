/**
 * "Set up Google Cloud for me": the decisions of the guided setup (apps/web/src/lib/first-time-setup.ts)
 * and the fake brand-new account the fake cloud plays with SOLDECK_FAKE_NEW_ACCOUNT=true.
 */
import { describe, expect, it } from 'vitest';
import type { BillingOption, CreationOptions } from '../apps/web/src/components/create-project-dialog';
import {
  billingRecheckDelay, billingSituation, creationOutcome, defaultParent, FIRST_PROJECT_NAME, retryOnReturn, RETURN_RETRY_GAP_MS, RETURN_RETRY_MAX,
  setupProject, stepAfterOptions,
} from '../apps/web/src/lib/first-time-setup';
import { FAKE_NEW_BILLING_ACCOUNT, FakeProjectCreationAdapter } from '../packages/core/src/fakes/project-creation';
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

  it('refuses the first creation for the terms with the real adapter\'s refusal, then creates', async () => {
    const fake = new FakeProjectCreationAdapter({ newAccount: true });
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
