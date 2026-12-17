/**
 * The fake adapters of ../project-creation.ts, for the fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. Only the files in FAKE_OR_REAL_CHOOSERS (eslint.config.mjs) may import them.
 *
 * A brand-new Google Cloud user (`SOLDECK_FAKE_NEW_ACCOUNT=true` next to `SOLDECK_USE_FAKE_CLOUD=true`,
 * or `newAccount` in tests) plays what such an account meets, so every step of "Set up Google Cloud for
 * me" can be reached and pictured:
 * - No projects: the fake account sees none anyway (fakes/gcp-permissions.ts).
 * - No billing account at first. One open billing account, "My Billing Account", appears
 *   `billingAppearsAfterMs` (default 20 seconds) after the billing accounts were first listed, as if
 *   the user had finished Google's free trial page meanwhile.
 * - Projects are created at once, as for a real new account: Google asks for the Terms of Service
 *   only when the first API is turned on (fakes/gcp-service-usage.ts in packages/gcp plays that).
 *   `termsRefusals` (default 0) refuses that many creations first with Google's other wording
 *   ("Callers must accept Terms of Service"), which Soldeck still handles.
 * The web app lists billing accounts and the worker creates projects, each with its own adapter, so
 * the two states live in different processes and do not depend on each other. Restart Soldeck to
 * start over as a new account.
 */
import type { CreatedProjectLookup, GcpBillingAccountChoice, GcpBillingAccountList, ProjectCreationOperation, ProjectCreationPort, ProjectCreationRequest } from '../project-creation';
import { PROJECT_CREATION_LABEL, PROJECT_ID_TAKEN_MESSAGE, ProjectCreationRefused, TERMS_NOT_ACCEPTED_MESSAGE } from '../project-creation';

export interface FakeNewAccountOptions {
  /** How long after the first billing list the billing account appears (default 20 s). */
  billingAppearsAfterMs?: number;
  /** How many creations are refused for the Terms of Service before they count as accepted (default 0). */
  termsRefusals?: number;
  now?: () => number;
}

/** The billing account a fake new account gets once it "finished" Google's free trial page. */
export const FAKE_NEW_BILLING_ACCOUNT: GcpBillingAccountChoice = {
  name: 'billingAccounts/01A2B3-C4D5E6-F7A8B9', displayName: 'My Billing Account', open: true, canLink: true,
};

/** In-memory adapter for SOLDECK_USE_FAKE_CLOUD and tests of the callers. It never calls Google. */
export class FakeProjectCreationAdapter implements ProjectCreationPort {
  readonly created: Array<Pick<ProjectCreationRequest, 'projectId' | 'displayName' | 'parent'> & { labels: Record<string, string> }> = [];
  readonly linked: Array<{ projectId: string; billingAccount: string }> = [];
  readonly deniedParents = new Set<string>();
  billingAccounts: GcpBillingAccountChoice[] = [];
  /** Thrown by the matching step, once set. */
  refuseCreate: Error | null = null;
  refuseOperation: Error | null = null;
  refuseBilling: Error | null = null;
  /** Creations still refused because the terms are not accepted (a new account). */
  termsRefusalsLeft = 0;
  private readonly newAccount: Required<FakeNewAccountOptions> | null;
  private firstBillingListAt: number | null = null;

  constructor(options: { newAccount?: FakeNewAccountOptions | boolean } = {}) {
    const newAccount = options.newAccount === true ? {} : options.newAccount || null;
    this.newAccount = newAccount && {
      billingAppearsAfterMs: newAccount.billingAppearsAfterMs ?? 20_000,
      termsRefusals: newAccount.termsRefusals ?? 0,
      now: newAccount.now ?? Date.now,
    };
    this.termsRefusalsLeft = this.newAccount?.termsRefusals ?? 0;
  }

  async canCreateProjectsIn(parents: readonly string[]): Promise<Record<string, boolean | null>> {
    return Object.fromEntries(parents.map(parent => [parent, !this.deniedParents.has(parent)]));
  }

  async listBillingAccounts(): Promise<GcpBillingAccountList> {
    if (this.newAccount) {
      const now = this.newAccount.now();
      this.firstBillingListAt ??= now;
      const appeared = now - this.firstBillingListAt >= this.newAccount.billingAppearsAfterMs;
      if (appeared && !this.billingAccounts.some(account => account.name === FAKE_NEW_BILLING_ACCOUNT.name)) {
        this.billingAccounts.push({ ...FAKE_NEW_BILLING_ACCOUNT });
      }
    }
    return { accounts: structuredClone(this.billingAccounts), note: null };
  }

  async requestProject(
    input: Pick<ProjectCreationRequest, 'projectId' | 'displayName' | 'parent'> & { marker?: string },
  ): Promise<ProjectCreationOperation> {
    if (this.refuseCreate) throw this.refuseCreate;
    if (this.termsRefusalsLeft > 0) {
      this.termsRefusalsLeft -= 1;
      // What the real adapter makes of Google's 400 FAILED_PRECONDITION "Callers must accept Terms of Service".
      throw new ProjectCreationRefused(TERMS_NOT_ACCEPTED_MESSAGE, 'terms', undefined, 400);
    }
    if (this.created.some(project => project.projectId === input.projectId)) {
      throw new ProjectCreationRefused(PROJECT_ID_TAKEN_MESSAGE, 'id_taken', 'projectId', 409);
    }
    this.created.push({
      projectId: input.projectId, displayName: input.displayName, parent: input.parent,
      labels: input.marker ? { [PROJECT_CREATION_LABEL]: input.marker } : {},
    });
    return { name: `operations/fake-${input.projectId}`, done: false };
  }

  /** Like Google: a project this adapter created is shown to the account, with its labels. */
  async findCreatedProject(projectId: string, marker: string): Promise<CreatedProjectLookup> {
    const project = this.created.find(entry => entry.projectId === projectId);
    if (!project) return { found: 'none', active: false };
    return { found: project.labels[PROJECT_CREATION_LABEL] === marker ? 'ours' : 'other', active: true };
  }

  async waitForProject(): Promise<void> {
    if (this.refuseOperation) throw this.refuseOperation;
  }

  async linkBillingAccount(projectId: string, billingAccount: string): Promise<void> {
    if (this.refuseBilling) throw this.refuseBilling;
    this.linked.push({ projectId, billingAccount });
  }

  async accountHasProject(): Promise<boolean> {
    return false;
  }
}
