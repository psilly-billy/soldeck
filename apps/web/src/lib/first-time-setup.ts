/**
 * "Set up Google Cloud for me": the decisions of the guided setup, apart from the screen
 * (components/first-time-setup.tsx), so each one can be checked on its own.
 *
 * Google lets a brand-new account do two things only on its own pages: accept the Google Cloud
 * Terms of Service and make a billing account. Everything else (choosing the billing account,
 * naming the project, creating it, linking billing, adding it to Soldeck) the setup does with the
 * same API as "Create project".
 */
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
  | 'failed' | 'unknown' | 'id_owned' | 'done';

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
