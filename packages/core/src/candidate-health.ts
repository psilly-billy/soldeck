export class InvalidCandidateHealthPath extends Error {}

export const candidateHealthTag = (deploymentId: string) => 'sd-health-' + deploymentId.replaceAll('-', '').slice(0, 12);

export interface CandidateHealthTarget {
  deploymentId: string;
  resourceId: string;
  projectId: string;
  region: string;
  serviceName: string;
  revision: string;
  tag: string;
}

export interface CandidateHealthResult {
  deploymentId: string;
  revision: string;
  path: string;
  checkedAt: string;
  status: 'healthy' | 'unhealthy' | 'denied' | 'unavailable';
  httpStatus?: number;
  detail: string;
}

export function parseCandidateHealthPath(path: unknown): string {
  if (typeof path !== 'string' || !/^\/(?:[a-zA-Z0-9._~-]+(?:\/[a-zA-Z0-9._~-]+)*\/?)?$/.test(path) ||
      path.length > 256 || path.split('/').some(segment => segment === '.' || segment === '..')) {
    throw new InvalidCandidateHealthPath('Enter a Service path such as /health or /ready.');
  }
  return path;
}
