/** The fake adapters of ../gcp-permissions.ts, for the fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. Only the files in FAKE_OR_REAL_CHOOSERS (eslint.config.mjs) may import them. */
import type { AccountAccessPort, GcpAccountHierarchy, GcpProjectAccess } from '../gcp-permissions';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../gcp-permissions';

/** In-memory adapter for tests and SOLDECK_USE_FAKE_CLOUD. Unlisted projects have every permission. */
export class FakeAccountAccessAdapter implements AccountAccessPort {
  account: string | null = 'you@example.com';
  hierarchy: GcpAccountHierarchy = { account: this.account, organizations: [], folders: [], projects: [], notes: [] };
  readonly grantedByProject = new Map<string, readonly string[]>();
  readonly errorsByProject = new Map<string, string>();
  readonly checks: string[] = [];

  async signedInAccount(): Promise<string | null> {
    return this.account;
  }

  async listHierarchy(): Promise<GcpAccountHierarchy> {
    return structuredClone({ ...this.hierarchy, account: this.account });
  }

  async checkProject(projectId: string): Promise<GcpProjectAccess> {
    this.checks.push(projectId);
    const access = summarizeProjectAccess(projectId, this.grantedByProject.get(projectId) ?? ALL_CHECKED_PERMISSIONS, this.account);
    const error = this.errorsByProject.get(projectId);
    return error ? { ...access, granted: [], error } : access;
  }
}
