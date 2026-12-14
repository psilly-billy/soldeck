/** The fake adapters of ../project-deletion.ts, for the fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. Only the files in FAKE_OR_REAL_CHOOSERS (eslint.config.mjs) may import them. */
import type { GoogleProjectLifecycle, ProjectLifecyclePort } from '../project-deletion';

/** In-memory adapter for SOLDECK_USE_FAKE_CLOUD and tests of the callers. It never calls Google. */
export class FakeProjectLifecycleAdapter implements ProjectLifecyclePort {
  readonly states = new Map<string, GoogleProjectLifecycle>();
  readonly deleted: string[] = [];
  readonly restored: string[] = [];
  /** Thrown by the matching call, once set. */
  refuseDelete: Error | null = null;
  refuseRestore: Error | null = null;
  restoreAllowed: boolean | null = true;
  now: () => Date = () => new Date();

  async readProject(projectId: string): Promise<GoogleProjectLifecycle> {
    return structuredClone(this.states.get(projectId) ?? { state: 'ACTIVE', deleteTime: null });
  }

  async deleteProject(projectId: string): Promise<void> {
    if (this.refuseDelete) throw this.refuseDelete;
    this.deleted.push(projectId);
    this.states.set(projectId, { state: 'DELETE_REQUESTED', deleteTime: this.now().toISOString() });
  }

  async restoreProject(projectId: string): Promise<void> {
    if (this.refuseRestore) throw this.refuseRestore;
    this.restored.push(projectId);
    this.states.set(projectId, { state: 'ACTIVE', deleteTime: null });
  }

  async canRestore(): Promise<boolean | null> {
    return this.restoreAllowed;
  }
}
