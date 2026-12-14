'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import type { ExternalResourceRevisionOrExecution } from '@soldeck/core';
import { errorMessage, fetchJson, isAbortError } from '@/lib/api';
import type { TrafficControlsPayload } from './service-traffic-controls';
import {
  type ServiceDetailProps,
  type ServiceObservation,
  AUTO_REFRESH_MS,
  buildObserveUrl,
  REVISIONS_PAGE_SIZE,
  mergeRevisionPages,
} from './service-detail-model';

/** Live Cloud Run state of the Service (revisions page by page) and its traffic controls, re-read while auto-refresh is on. */
export function useServiceObservation({ provisioned, disconnected, observeBaseUrl, origin, resourceId, autoRefresh }: {
  provisioned: boolean;
  disconnected: boolean;
  observeBaseUrl: string;
  origin: ServiceDetailProps['origin'];
  resourceId: string;
  autoRefresh: boolean;
}) {
  const [data, setData] = useState<ServiceObservation | null>(null);
  const [earlierRevisions, setEarlierRevisions] = useState<ExternalResourceRevisionOrExecution[]>([]);
  const [nextPageToken, setNextPageToken] = useState<string | undefined>(undefined);
  const [loading, setLoading] = useState(provisioned && !disconnected);
  const [loadingMore, setLoadingMore] = useState(false);
  const [paginationError, setPaginationError] = useState('');
  const loadedExtraPagesRef = useRef(false);
  const [error, setError] = useState('');
  const [trafficControls, setTrafficControls] = useState<TrafficControlsPayload | null>(null);
  const [controlsError, setControlsError] = useState('');
  const [controlsLoading, setControlsLoading] = useState(provisioned);
  const controllerRef = useRef<AbortController | null>(null);
  const paginationControllerRef = useRef<AbortController | null>(null);
  const controlsControllerRef = useRef<AbortController | null>(null);
  const requestGenerationRef = useRef(0);

  const load = useCallback(async () => {
    if (!provisioned || disconnected) return;
    const generation = ++requestGenerationRef.current;
    controllerRef.current?.abort();
    paginationControllerRef.current?.abort();
    paginationControllerRef.current = null;
    setLoadingMore(false);
    const request = new AbortController();
    controllerRef.current = request;
    setLoading(true);
    try {
      const url = buildObserveUrl(observeBaseUrl, {
        revisionsPageSize: REVISIONS_PAGE_SIZE,
      });
      const next = await fetchJson<ServiceObservation>(url, { signal: request.signal });
      if (request.signal.aborted || generation !== requestGenerationRef.current) return;
      setData(next);
      if (loadedExtraPagesRef.current) {
        setEarlierRevisions(current => mergeRevisionPages(next.revisionsOrExecutions, current));
      } else {
        setNextPageToken(next.revisionsNextPageToken);
      }
      setError('');
    } catch (failure) {
      if (request.signal.aborted || isAbortError(failure) || generation !== requestGenerationRef.current) return;
      setError(errorMessage(failure, 'Could not read this Service from GCP. Try again.'));
    } finally {
      if (controllerRef.current === request) setLoading(false);
    }
  }, [disconnected, observeBaseUrl, provisioned]);

  const loadTrafficControls = useCallback(async () => {
    if (!provisioned) return;
    controlsControllerRef.current?.abort();
    const request = new AbortController();
    controlsControllerRef.current = request;
    setControlsLoading(true);
    try {
      const payload = await fetchJson<TrafficControlsPayload>(
        `/api/services/${origin}/${encodeURIComponent(resourceId)}/traffic-controls`,
        { signal: request.signal },
      );
      if (request.signal.aborted) return;
      if (!payload?.control || !Array.isArray(payload.activeOperations)) {
        throw new Error('Soldeck returned an invalid traffic control response.');
      }
      setTrafficControls(payload);
      setControlsError('');
    } catch (failure) {
      if (!request.signal.aborted) setControlsError(errorMessage(failure, 'Could not load Service traffic controls.'));
    } finally {
      if (controlsControllerRef.current === request) setControlsLoading(false);
    }
  }, [origin, provisioned, resourceId]);

  useEffect(() => {
    void load();
    void loadTrafficControls();
    return () => {
      controllerRef.current?.abort();
      paginationControllerRef.current?.abort();
      controlsControllerRef.current?.abort();
    };
  }, [load, loadTrafficControls]);

  const hasData = data !== null;
  const hasActiveTrafficOp = (trafficControls?.activeOperations.length ?? 0) > 0;
  useEffect(() => {
    if (!autoRefresh || !provisioned || disconnected || !hasData || loading || loadingMore) return;
    const timer = setInterval(() => {
      if (document.visibilityState === 'visible') {
        void load();
        void loadTrafficControls();
      }
    }, hasActiveTrafficOp ? 3000 : AUTO_REFRESH_MS);
    return () => clearInterval(timer);
  }, [autoRefresh, disconnected, hasActiveTrafficOp, hasData, load, loadTrafficControls, loading, loadingMore, provisioned]);

  async function loadMoreRevisions() {
    if (!nextPageToken || loadingMore) return;
    const generation = requestGenerationRef.current;
    paginationControllerRef.current?.abort();
    const pageRequest = new AbortController();
    paginationControllerRef.current = pageRequest;
    setLoadingMore(true);
    setPaginationError('');
    try {
      const url = buildObserveUrl(observeBaseUrl, {
        revisionsPageSize: REVISIONS_PAGE_SIZE,
        revisionsPageToken: nextPageToken,
      });
      const page = await fetchJson<ServiceObservation>(url, { signal: pageRequest.signal });
      if (pageRequest.signal.aborted || generation !== requestGenerationRef.current) return;
      loadedExtraPagesRef.current = true;
      setEarlierRevisions(current => {
        const loaded = mergeRevisionPages(data?.revisionsOrExecutions ?? [], current);
        return mergeRevisionPages(loaded, page.revisionsOrExecutions);
      });
      setNextPageToken(page.revisionsNextPageToken);
    } catch (failure) {
      if (pageRequest.signal.aborted || isAbortError(failure) || generation !== requestGenerationRef.current) return;
      setPaginationError(errorMessage(failure, 'Could not load additional revisions from GCP.'));
    } finally {
      if (paginationControllerRef.current === pageRequest) {
        paginationControllerRef.current = null;
        setLoadingMore(false);
      }
    }
  }

  return {
    data, earlierRevisions, nextPageToken, loading, loadingMore, paginationError, error,
    trafficControls, controlsError, controlsLoading, hasActiveTrafficOp,
    load, loadTrafficControls, loadMoreRevisions,
  };
}
