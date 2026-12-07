import type { ExternalResourceLogEntry } from './external-resources';

export const SERVICE_OBSERVATION_WINDOWS = { '15m': 15, '1h': 60, '6h': 360, '24h': 1440 } as const;
export type ServiceObservationWindow = keyof typeof SERVICE_OBSERVATION_WINDOWS;
export type ServiceLogSeverity = 'all' | 'warnings' | 'errors';
export type ServiceMetricStatus = 'ok' | 'no_data' | 'permission_denied' | 'unavailable';

export interface ServiceObservationTarget {
  projectId: string;
  region: string;
  serviceName: string;
}

export interface ServiceLogQuery {
  startTime: string;
  endTime: string;
  severity: ServiceLogSeverity;
  revisionName?: string;
  pageToken?: string;
}

export interface ServiceLogPage {
  entries: ExternalResourceLogEntry[];
  nextPageToken?: string;
}

export interface ServiceMetricSnapshot {
  startTime: string;
  endTime: string;
  requestStatus: ServiceMetricStatus;
  latencyStatus: ServiceMetricStatus;
  revisions: Array<{
    revisionName: string;
    requestCount: number | null;
    errorRate: number | null;
    p95LatencyMs: number | null;
  }>;
}
