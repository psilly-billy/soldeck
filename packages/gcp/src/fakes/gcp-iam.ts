// The IAM adapter for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
import { randomUUID } from 'node:crypto';
import {
  IamError,
  type ApiState,
  type IamPort,
  type IamServiceAccountCreateRequest,
  type ProjectIamPolicy,
  type ProjectServiceAccount,
} from '../../../core/src/iam';
import { providerStatus } from '../gcp-iam';

export interface FakeIamSeed {
  apis?: Record<string, ApiState>;
  policy?: ProjectIamPolicy;
  serviceAccounts?: ProjectServiceAccount[];
}
type FakeIamMethod = keyof IamPort;

export class FakeIamAdapter implements IamPort {
  readonly calls: { method: FakeIamMethod; projectId: string }[] = [];
  readonly failures: Partial<Record<FakeIamMethod, Error | 'timeout'>> = {};
  private readonly projects = new Map<string, Required<FakeIamSeed>>();

  constructor(private readonly defaults: FakeIamSeed = {}) {}

  seed(projectId: string, seed: FakeIamSeed) {
    this.projects.set(projectId, structuredClone({
      apis: {}, serviceAccounts: [],
      policy: { version: 3, etag: 'initial-etag', bindings: [{
        role: 'roles/viewer', members: ['user:example@example.com'],
        condition: { title: 'Temporary', expression: 'request.time < timestamp("2030-01-01T00:00:00Z")' },
      }] },
      ...this.defaults, ...seed,
    }));
  }

  private project(method: FakeIamMethod, projectId: string, signal?: AbortSignal) {
    this.calls.push({ method, projectId });
    signal?.throwIfAborted();
    const failure = this.failures[method];
    if (failure === 'timeout') throw new DOMException('IAM deadline exceeded.', 'TimeoutError');
    if (failure) throw failure;
    if (!this.projects.has(projectId)) this.seed(projectId, {});
    return this.projects.get(projectId)!;
  }

  async readApiStates(projectId: string, services: readonly string[], signal?: AbortSignal) {
    const project = this.project('readApiStates', projectId, signal);
    return Object.fromEntries(services.map(service => [service, project.apis[service] ?? 'unknown']));
  }

  async getProjectPolicy(projectId: string, signal?: AbortSignal) {
    return structuredClone(this.project('getProjectPolicy', projectId, signal).policy);
  }

  async setProjectPolicy(projectId: string, policy: ProjectIamPolicy, signal?: AbortSignal) {
    const project = this.project('setProjectPolicy', projectId, signal);
    if (policy.etag !== project.policy.etag) throw new IamError('etag_conflict', 'Project IAM policy changed.', 409);
    project.policy = structuredClone({ ...policy, etag: randomUUID() });
    return structuredClone(project.policy);
  }

  async listServiceAccounts(projectId: string, signal?: AbortSignal) {
    return structuredClone(this.project('listServiceAccounts', projectId, signal).serviceAccounts);
  }

  async getServiceAccount(projectId: string, email: string, signal?: AbortSignal) {
    const project = this.project('getServiceAccount', projectId, signal);
    const account = project.serviceAccounts.find(candidate => candidate.email === email);
    if (!account) throw providerStatus(404);
    return structuredClone(account);
  }

  async createServiceAccount(projectId: string, { accountId, displayName }: Pick<IamServiceAccountCreateRequest, 'accountId' | 'displayName'>,
    signal?: AbortSignal) {
    const project = this.project('createServiceAccount', projectId, signal);
    const email = `${accountId}@${projectId}.iam.gserviceaccount.com`;
    if (project.serviceAccounts.some(account => account.email === email)) throw providerStatus(409);
    const account = { email, displayName, uniqueId: randomUUID(), disabled: false };
    project.serviceAccounts.push(account);
    return structuredClone(account);
  }

  async setServiceAccountState(projectId: string, uniqueId: string, action: 'disable' | 'enable', signal?: AbortSignal) {
    const project = this.project('setServiceAccountState', projectId, signal);
    const account = project.serviceAccounts.find(candidate => candidate.uniqueId === uniqueId);
    if (!account) throw providerStatus(404);
    account.disabled = action === 'disable';
  }
}
