// The service usage (APIs) adapter for the fake cloud mode (`SOLDECK_USE_FAKE_CLOUD=true`) and the tests. It never calls Google.
// Only the places that choose between the fake and the real adapter import it (eslint.config.mjs).
import type { ProjectApiError, ServiceUsagePort } from '../../../core/src/apis';

export class FakeServiceUsageAdapter implements ServiceUsagePort {
  private readonly projects = new Map<string, Set<string>>();

  constructor(private readonly failure?: ProjectApiError) {}

  private services(projectId: string, signal?: AbortSignal) {
    signal?.throwIfAborted();
    if (this.failure) throw this.failure;
    const services = this.projects.get(projectId) ?? new Set([
      'serviceusage.googleapis.com', 'iam.googleapis.com', 'cloudresourcemanager.googleapis.com',
      'compute.googleapis.com', 'storage.googleapis.com', 'run.googleapis.com',
    ]);
    this.projects.set(projectId, services);
    return services;
  }

  async listEnabledServices(projectId: string, signal?: AbortSignal) {
    return {
      services: [...this.services(projectId, signal)].sort().map(serviceName =>
        ({ serviceName, title: serviceName, state: 'ENABLED' as const })),
      complete: true,
    };
  }

  async enableService(projectId: string, serviceName: string, signal?: AbortSignal): ReturnType<ServiceUsagePort['enableService']> {
    this.services(projectId, signal).add(serviceName);
    return { status: 'succeeded' as const };
  }

  async disableService(projectId: string, serviceName: string, signal?: AbortSignal): ReturnType<ServiceUsagePort['disableService']> {
    this.services(projectId, signal).delete(serviceName);
    return { status: 'succeeded' as const };
  }
}
