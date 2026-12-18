/**
 * "Set up Google Cloud for me": the decisions of the guided setup, apart from the screen
 * (components/first-time-setup.tsx), so each one can be checked on its own.
 *
 * Google lets a brand-new account do two things only on its own pages: accept the Google Cloud
 * Terms of Service and make a billing account. Everything else (choosing the billing account,
 * naming the project, creating it, linking billing, adding it to Soldeck) the setup does with the
 * same API as "Create project", and then it turns on the APIs Soldeck needs (SETUP_APIS) with the
 * same API as the APIs tab. Google asks for the terms when the first API is turned on (a new
 * account's project is created without them), and turns some APIs on only with billing. For a
 * project the user chose ("Use …") the setup only shows which APIs are off and asks first.
 */
import { SETUP_APIS } from '../../../../packages/core/src/apis';
import { PROJECT_ID_OWNED_MESSAGE, suggestProjectId } from '../../../../packages/core/src/project-creation';
import type { BillingOption, Creation, CreationOptions } from '../components/create-project-dialog';

/**
 * The name the setup gives the first project. The user can change it with "Edit details". Not "My
 * First Project": Google's free trial often makes a project with that name by itself, and the two
 * must not be confused.
 */
export const FIRST_PROJECT_NAME = 'Soldeck project';

export type SetupStep =
  | 'loading' | 'options_failed' | 'billing_choose' | 'billing_none' | 'billing_unknown' | 'summary' | 'creating' | 'terms'
  | 'failed' | 'unknown' | 'id_owned' | 'apis_offer' | 'apis' | 'done';

export type BillingSituation =
  /** Exactly one open account the user may link: chosen for them. */
  | { kind: 'one'; account: BillingOption }
  /** Several: the user picks one. */
  | { kind: 'several'; accounts: BillingOption[] }
  /** None the user may link. `unusable`: accounts that are closed or that the account may not link. */
  | { kind: 'none'; unusable: number }
  /** Google could not be asked: Soldeck does not know. */
  | { kind: 'unknown'; note: string };

/** The billing accounts a new project can be linked to: open, and the account may link them. */
export function usableBillingAccounts(options: Pick<CreationOptions, 'billingAccounts'>): BillingOption[] {
  return options.billingAccounts.filter(account => account.open && account.selectable);
}

export function billingSituation(options: Pick<CreationOptions, 'billingAccounts' | 'billingNote'>): BillingSituation {
  const usable = usableBillingAccounts(options);
  if (usable.length === 1) return { kind: 'one', account: usable[0]! };
  if (usable.length > 1) return { kind: 'several', accounts: usable };
  // No account listed because the list failed says nothing about whether the account has one.
  if (options.billingNote && options.billingAccounts.length === 0) return { kind: 'unknown', note: options.billingNote };
  return { kind: 'none', unusable: options.billingAccounts.length };
}

export interface BillingChoice {
  /** `billingAccounts/…`, or null: no billing account. */
  billing: string | null;
  /** The user chose "Skip for now". */
  skipped: boolean;
}

/**
 * Where the setup goes once it knows the billing accounts. A choice the user already made stays
 * when it is still possible; otherwise one account is chosen for them, several are offered, and
 * none (or an unknown answer) asks them to make one on Google's page.
 */
export function stepAfterOptions(situation: BillingSituation, current: BillingChoice): { step: SetupStep; billing: string | null } {
  if (current.skipped) return { step: 'summary', billing: null };
  switch (situation.kind) {
    case 'one':
      return { step: 'summary', billing: situation.account.name };
    case 'several':
      return situation.accounts.some(account => account.name === current.billing)
        ? { step: 'summary', billing: current.billing }
        : { step: 'billing_choose', billing: null };
    case 'none':
      return { step: 'billing_none', billing: null };
    default:
      return { step: 'billing_unknown', billing: null };
  }
}

/**
 * The place a new project goes unless the user chooses (also in "Create project"): the first
 * organisation the account may create projects in, else "No organisation" (null).
 */
export function defaultParent(options: Pick<CreationOptions, 'parents'> | null): string | null {
  return options?.parents.find(option => option.kind === 'organization' && option.selectable)?.name ?? null;
}

export interface SetupProject {
  displayName: string;
  projectId: string;
  /** `organizations/…` or `folders/…`, or null: "No organisation". */
  parent: string | null;
  defaultRegion: string;
}

/**
 * The project the setup proposes, with nothing to type: "Soldeck project", an ID made from it
 * and `suffix` (random digits, so it is likely free), the place "Create project" would choose
 * (an organisation only when the account has one it may create projects in) and the region.
 */
export function setupProject(options: Pick<CreationOptions, 'parents'> | null, suffix: string, defaultRegion: string): SetupProject {
  return {
    displayName: FIRST_PROJECT_NAME,
    projectId: suggestProjectId(FIRST_PROJECT_NAME, suffix),
    parent: defaultParent(options),
    defaultRegion,
  };
}

export type CreationOutcome = 'creating' | 'done' | 'terms' | 'id_taken' | 'id_owned' | 'unknown' | 'cancelled' | 'failed';

/**
 * What a creation the setup follows has come to:
 * - `creating`: still running;
 * - `done`: the project exists;
 * - `unknown`: Soldeck does not know whether Google created it (Google did not answer, or Soldeck
 *   lost track of the creation). Never answered with a new creation: the list of projects is checked;
 * - `terms`: Google wants the Terms of Service accepted first (nothing was created);
 * - `id_taken`: someone else's project has the generated ID (nothing was created): a new ID is proposed;
 * - `id_owned`: the account's own project has the ID. It may be the project the user wanted (an
 *   earlier try whose answer was lost), so no new ID is proposed: the list of projects is checked;
 * - `cancelled`: the user cancelled it before Soldeck asked Google;
 * - `failed`: any other end, with Google's reason.
 */
export function creationOutcome(creation: Pick<Creation, 'status' | 'error' | 'project'>): CreationOutcome {
  if (creation.status === 'running') return 'creating';
  if (creation.status === 'succeeded') return 'done';
  const kind = creation.error?.kind;
  if (creation.project === 'unknown' || kind === 'unknown' || kind === 'timeout' || kind === 'unavailable') return 'unknown';
  if (kind === 'terms') return 'terms';
  if (kind === 'id_owned' || (kind === 'id_taken' && creation.error?.message === PROJECT_ID_OWNED_MESSAGE)) return 'id_owned';
  if (kind === 'id_taken') return 'id_taken';
  if (kind === 'cancelled') return 'cancelled';
  return 'failed';
}

/** Seconds between two billing checks: every 5 s for 2 minutes, then every 15 s for 10 more. */
const QUICK_CHECKS = 24;
const SLOW_CHECKS = 40;

/**
 * How long to wait before the `attempt`-th (0-based) automatic look for a new billing account, or
 * null once Soldeck stops looking by itself (about 12 minutes; "Check now" still works, and coming
 * back to the page looks again).
 */
export function billingRecheckDelay(attempt: number): number | null {
  if (attempt < QUICK_CHECKS) return 5_000;
  if (attempt < QUICK_CHECKS + SLOW_CHECKS) return 15_000;
  return null;
}

/** Automatic tries on return from the console after a Terms of Service refusal: at most this many… */
export const RETURN_RETRY_MAX = 5;
/** …and at least this long apart. The first return after a click on the console link tries at once. */
export const RETURN_RETRY_GAP_MS = 10_000;

export interface ReturnRetryState {
  /** The user opened the Google Cloud console from the terms step. */
  openedConsole: boolean;
  /** A creation request is on its way. */
  busy: boolean;
  /** Automatic tries made so far. */
  tries: number;
  /** When the last automatic try was made, or null: none since the console link was last clicked. */
  lastTryAt: number | null;
  now: number;
}

/**
 * Whether coming back to the page should try the creation again after a Terms of Service refusal:
 * only once the user opened Google's console (so a page that merely regains focus does not ask
 * Google again and again), never while a request is on its way, at most RETURN_RETRY_MAX times and
 * RETURN_RETRY_GAP_MS apart. After that the step asks the user to press Continue.
 */
export function retryOnReturn(state: ReturnRetryState): boolean {
  if (!state.openedConsole || state.busy || state.tries >= RETURN_RETRY_MAX) return false;
  return state.lastTryAt === null || state.now - state.lastTryAt >= RETURN_RETRY_GAP_MS;
}

/** The APIs the setup turns on, as their names are shown ("Service Usage, Cloud Storage and Cloud Run"). */
export function apiList(labels: readonly string[]): string {
  if (labels.length <= 1) return labels.join('');
  return `${labels.slice(0, -1).join(', ')} and ${labels.at(-1)}`;
}

/** The line in the summary: the click on "Create my project" is also the go-ahead for these. */
export const SETUP_APIS_LINE = `Soldeck will also turn on the Google Cloud APIs it needs: ${apiList(SETUP_APIS.map(api => api.label))}.`;

/**
 * Under SETUP_APIS_LINE when the project gets no billing account. An expectation, not a rule Soldeck
 * applies: every API is asked for, and each line says what Google answered.
 */
export const SETUP_APIS_BILLING_LINE =
  'Without billing, Google refuses some of them (usually Cloud Run and Secret Manager); Soldeck shows which.';

/**
 * - `on`: it was on already (nothing was asked);
 * - `turned_on`: Soldeck turned it on;
 * - `waiting`: not asked yet (the setup stopped for the terms, or is about to ask);
 * - `pending`: Google accepted the request and is still at it;
 * - `unconfirmed`: Google did not confirm (no answer in time, 429, 5xx): it may or may not be on,
 *   so the list is read again before the setup ends;
 * - `billing`: Google said it turns on once the project has billing;
 * - `confirm`: Soldeck wants the user's confirmation for this project (a protected environment
 *   runs there): asked in the project's APIs tab, not here; Google was not asked;
 * - `failed`: Google refused for another reason (`message`).
 */
export type SetupApiState = 'on' | 'turned_on' | 'waiting' | 'pending' | 'unconfirmed' | 'billing' | 'confirm' | 'failed';

export interface SetupApiResult {
  serviceName: string;
  label: string;
  state: SetupApiState;
  message?: string;
}

/**
 * Where each API starts: on already when the project's list says so, else waiting to be asked
 * (`enabled` null: the list could not be read, so every API is asked; turning on an API that is
 * on changes nothing). Whether billing is needed is never assumed: Google answers for each.
 */
export function plannedApis(enabled: ReadonlySet<string> | null): SetupApiResult[] {
  return SETUP_APIS.map(({ serviceName, label }) => ({ serviceName, label, state: enabled?.has(serviceName) ? 'on' : 'waiting' }));
}

/** The labels of the APIs Soldeck needs that are off (`enabled` null: not known, so all of them). */
export function apisOff(enabled: ReadonlySet<string> | null): string[] {
  return SETUP_APIS.filter(api => !enabled?.has(api.serviceName)).map(api => api.label);
}

/**
 * The lines after the list of enabled APIs was read once more (`enabled`): an API Google did not
 * confirm, or is still turning on, that the list shows as on is turned on; the others stay as they were.
 */
export function recheckedApis(results: readonly SetupApiResult[], enabled: ReadonlySet<string> | null): SetupApiResult[] {
  if (!enabled) return [...results];
  return results.map(result => (['pending', 'unconfirmed', 'failed'].includes(result.state) && enabled.has(result.serviceName)
    ? { serviceName: result.serviceName, label: result.label, state: 'turned_on' } : result));
}

/** Any line Google did not confirm (still turning on, or no answer): worth looking again. */
export function apisUnconfirmed(results: readonly SetupApiResult[]): boolean {
  return results.some(result => result.state === 'pending' || result.state === 'unconfirmed');
}

/** Lines worth asking again for ("Turn them on now"): not on, and not waiting for the user's confirmation. */
export function apisToAskAgain(results: readonly SetupApiResult[]): boolean {
  return results.some(result => !['on', 'turned_on', 'confirm'].includes(result.state));
}

/** What a refused request to turn an API on means for the setup, from Soldeck's answer (`code`). */
export function apiRefusal(code: unknown): 'terms' | 'billing' | 'confirm' | 'failed' {
  if (code === 'terms_not_accepted') return 'terms';
  if (code === 'billing_required') return 'billing';
  if (code === 'confirmation_required') return 'confirm';
  return 'failed';
}

/** "Cloud Run, Cloud SQL and Secret Manager turn on once the project has billing.", or null. */
export function billingWaitNote(results: readonly SetupApiResult[]): string | null {
  const waiting = results.filter(result => result.state === 'billing').map(result => result.label);
  if (!waiting.length) return null;
  return `${apiList(waiting)} ${waiting.length === 1 ? 'turns' : 'turn'} on once the project has billing.`;
}

/** Every API is on: the project can open by itself. */
export function allApisOn(results: readonly SetupApiResult[]): boolean {
  return results.length > 0 && results.every(result => result.state === 'on' || result.state === 'turned_on');
}

/**
 * The terms Google named when it refused to turn an API on: `cloud` (Google Cloud's) unless it named
 * others. Read from Soldeck's answer (`details.tosId`), else from the terms page (`…/terms/<id>`).
 */
export function termsIdOf(tosId: unknown, url: string): string {
  if (typeof tosId === 'string' && /^[\w-]{1,64}$/.test(tosId)) return tosId;
  return /\/terms\/([\w-]{1,64})$/.exec(url)?.[1] ?? 'cloud';
}

/** The terms step's title and sentence for terms Google asks for before it turns APIs on. */
export function apisTermsWording(tosId: string): { title: string; text: string } {
  if (tosId === 'cloud') {
    return {
      title: "Accept Google Cloud's terms",
      text: 'Google asks everyone to accept the Google Cloud Terms of Service once, on its own page, before APIs can be turned on in a project. Soldeck cannot do this for you.',
    };
  }
  return {
    title: `Accept Google's "${tosId}" terms`,
    text: `Google asks you to accept its "${tosId}" terms once, on its own page, before it turns on these APIs. Soldeck cannot do this for you.`,
  };
}

/** The terms step's second line: the APIs (or the creation) are asked again on return… */
export const TERMS_RETURN_AUTO = 'Come back to this page: Soldeck tries again by itself.';
/** …or, once the automatic tries are used up, on the user's click. */
export const TERMS_RETURN_MANUAL = 'Come back to this page and press "I\'ve accepted them, continue".';
export const APIS_FAILED_TEXT = 'Google did not turn on every API. You can try again here, or turn them on in the project\'s APIs tab.';
export const APIS_UNCONFIRMED_TEXT =
  'Google did not confirm every API, and Soldeck does not see them on yet. Google may still be at it: look again in a minute in the project\'s APIs tab, or try again here.';
export const APIS_CONFIRM_TEXT = 'Soldeck needs your confirmation for this project before it turns on APIs there.';

/** The button on the project card and in Settings → Connection when APIs Soldeck needs are off. */
export const TURN_ON_NEEDED_BUTTON = 'Turn on the APIs Soldeck needs';

/**
 * The sentence by that button, naming what it turns on (`needed`: neededApisOff in
 * packages/core). When the list could not be read, Service Usage comes first: only then can
 * Soldeck see which of the others are off.
 */
export function neededApisLine(needed: { off: readonly string[]; unknown: boolean }): string {
  if (needed.unknown) {
    const rest = SETUP_APIS.filter(api => api.serviceName !== 'serviceusage.googleapis.com').map(api => api.label);
    return `This turns on Service Usage first, so Soldeck can see which APIs are on, then whichever of ${apiList(rest)} are off.`;
  }
  const labels = SETUP_APIS.filter(api => needed.off.includes(api.serviceName)).map(api => api.label);
  return labels.length === 1 ? `This turns on ${labels[0]} in this project.` : `This turns on ${apiList(labels)} in this project, one at a time.`;
}

/** The button while Soldeck reads which APIs are on, before it asks for any. */
export const CHECKING_APIS_TEXT = 'Checking which APIs are on…';

/** By the "Check again" button when the connection check could not read the list of APIs for another reason than Service Usage being off. */
export const NEEDED_APIS_UNREADABLE_TEXT =
  'Google did not say which APIs are on in this project, so Soldeck cannot tell whether the ones it needs are off. Check again in a minute.';

/** The run turned Service Usage on, but the list of APIs still could not be read: it stopped rather than asking for every API. */
export const APIS_LIST_UNREAD_TEXT =
  'Service Usage is on, but Google did not say yet which of the other APIs are on, so Soldeck stopped there. Check again in a minute: the project card then names the ones still off.';

export const SETUP_BUTTON = 'Set up Google Cloud for me';
export const SETUP_SENTENCE =
  'Soldeck helps you get a billing account, creates your first project and opens it. You only do the parts Google keeps on its own pages.';
export const NO_BILLING_TEXT =
  'Deploying anything to Google Cloud needs a billing account, and Google only lets you make one on its own page. New accounts get free credit with the free trial; Google asks for a card.';
export const FREE_TRIAL_ENDS_TEXT =
  'The free trial ends after 90 days or when the $300 credit is used, whichever comes first: resources then stop, and are permanently deleted unless you upgrade to a paid account within 30 days.';
export const FREE_TRIAL_CONDITIONAL_TEXT =
  "If you are on Google's free trial, it ends after 90 days or when the $300 credit is used, whichever comes first: resources then stop, and are permanently deleted unless you upgrade to a paid account within 30 days.";
export const TERMS_TEXT =
  'Google asks everyone to accept the Google Cloud Terms of Service once, on its own page, before they can create a project. Soldeck cannot do this for you.';
export const TERMS_AGAIN = 'Google still says the terms are not accepted. Accept them on Google\'s terms page, then continue.';
export const ID_TAKEN_NOTE = 'The project ID Soldeck picked was taken, so it picked another one.';
export const UNKNOWN_TITLE = 'Soldeck does not know whether the project was created';
export const UNKNOWN_TEXT =
  'Check your list of projects before you try again: if Google created it, it appears there. Creating it again could make a second project.';
export const OWNED_TITLE = 'Your Google account already has a project with this ID';
export const FOUND_PROJECTS_TEXT =
  'Your Google account already has a project. Google\'s free trial often makes one by itself, called "My First Project". You can use it instead of creating a new one. Using it changes nothing in it: Soldeck then shows which APIs it needs that are off there, and turns them on only if you ask.';
export const CHARGES_LINE = 'Google charges what runs in the project to this account.';
export const KEEP_OPEN_TEXT = 'Keep this page open: Soldeck turns on the APIs next.';
export const NOT_TURNED_ON_TEXT = 'Soldeck has not turned on the APIs it needs in this project yet.';

/**
 * Whether "Your project is ready" should remind the user that Google's free trial ends: shown when
 * the project has (or may have) a linked billing account, because Soldeck cannot tell a trial
 * billing account from a paid one. Hidden when the project has no billing or APIs wait for billing.
 */
export function showFreeTrialReadyNote(input: {
  billing?: Creation['billing'] | null;
  results?: readonly SetupApiResult[] | null;
}): boolean {
  if (input.billing === 'none' || input.billing === 'not_linked') return false;
  if (input.results && billingWaitNote(input.results) !== null) return false;
  return true;
}

/**
 * Whether the connection check should run again after the button's run: something was turned
 * on, or everything turned out on already (the notes were old). Not when nothing changed (all
 * waiting for billing, for the user's confirmation, or refused): the check would say the same.
 */
export function recheckAfterApis(results: readonly SetupApiResult[]): boolean {
  return results.some(result => result.state === 'turned_on') || allApisOn(results);
}
