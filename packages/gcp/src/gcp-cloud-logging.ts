// One page of Cloud Logging entries, in Soldeck's log shape.
import type { ExternalResourceLogEntry } from '@soldeck/core';
import { type CloudLoggingEntry, mapLogSeverity } from './gcp-resource-shapes';
import type { GcpUserTokenProvider } from './gcp-token-provider';

function formatHttpRequestLog(httpRequest: NonNullable<CloudLoggingEntry['httpRequest']>): string {
  const method = httpRequest.requestMethod?.trim() || 'HTTP';
  const url = httpRequest.requestUrl?.trim() || '/';
  const statusPart = typeof httpRequest.status === 'number' ? ` -> ${httpRequest.status}` : '';
  const latencyPart = httpRequest.latency?.trim() ? ` (${httpRequest.latency.trim()})` : '';
  return `${method} ${url}${statusPart}${latencyPart}`;
}

export async function fetchCloudLogPage(
  tokenProvider: GcpUserTokenProvider,
  projectId: string,
  filter: string,
  pageSize = 25,
  pageToken?: string,
  signal?: AbortSignal,
): Promise<{ entries: ExternalResourceLogEntry[]; nextPageToken?: string }> {
  const response = await tokenProvider.requestJson<{ entries?: CloudLoggingEntry[]; nextPageToken?: string }>(
    projectId,
    'https://logging.googleapis.com/v2/entries:list',
    {
      method: 'POST',
      signal,
      body: JSON.stringify({
        resourceNames: [`projects/${projectId}`],
        filter,
        orderBy: 'timestamp desc',
        pageSize,
        pageToken,
      }),
    },
  );

  const entries = (response.entries ?? []).map(entry => {
    const message =
      entry.textPayload ??
      (typeof entry.jsonPayload?.message === 'string'
        ? entry.jsonPayload.message
        : entry.jsonPayload
          ? JSON.stringify(entry.jsonPayload)
          : entry.protoPayload?.methodName ??
            (entry.httpRequest ? formatHttpRequestLog(entry.httpRequest) : '(empty log entry)'));
    return {
      timestamp: entry.timestamp ?? entry.receiveTimestamp ?? new Date().toISOString(),
      severity: mapLogSeverity(entry.severity),
      message,
      ...(entry.resource?.labels?.revision_name && { revisionName: entry.resource.labels.revision_name }),
    };
  });
  return { entries, nextPageToken: response.nextPageToken || undefined };
}
