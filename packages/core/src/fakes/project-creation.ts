/** The fake adapters of ../project-creation.ts, for the fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. Only the files in FAKE_OR_REAL_CHOOSERS (eslint.config.mjs) may import them. */
import type { CreatedProjectLookup, GcpBillingAccountChoice, GcpBillingAccountList, ProjectCreationOperation, ProjectCreationPort, ProjectCreationRequest } from '../project-creation';
import { PROJECT_CREATION_LABEL, PROJECT_ID_TAKEN_MESSAGE, ProjectCreationRefused } from '../project-creation';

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

  async canCreateProjectsIn(parents: readonly string[]): Promise<Record<string, boolean | null>> {
    return Object.fromEntries(parents.map(parent => [parent, !this.deniedParents.has(parent)]));
  }

  async listBillingAccounts(): Promise<GcpBillingAccountList> {
    return { accounts: structuredClone(this.billingAccounts), note: null };
  }

  async requestProject(
    input: Pick<ProjectCreationRequest, 'projectId' | 'displayName' | 'parent'> & { marker?: string },
  ): Promise<ProjectCreationOperation> {
    if (this.refuseCreate) throw this.refuseCreate;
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
