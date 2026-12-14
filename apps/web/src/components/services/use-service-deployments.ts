'use client';

import { useEffect, useMemo, useRef, useState } from 'react';
import type { Deployment, GitDeploymentSourceSummary } from '@soldeck/core';
import { errorMessage, fetchJson } from '@/lib/api';
import {
  type ServiceDeploymentSummary,
  DEPLOYMENT_POLL_MS,
  AUTO_REFRESH_MS,
} from './service-detail-model';
import { ACTIVE_DEPLOYMENT_STATES } from '@/lib/active-states';

/** The Service's deployment history, its Git source and deployment settings, refreshed while a deployment runs or a source is set up. */
export function useServiceDeployments({ deploymentUrl, showDeploymentHistory, autoRefresh, deployments }: {
  deploymentUrl: string | null;
  showDeploymentHistory: boolean;
  autoRefresh: boolean;
  deployments: ServiceDeploymentSummary[];
}) {
  const [liveDeployments, setLiveDeployments] = useState<ServiceDeploymentSummary[] | null>(null);
  const [gitSource, setGitSource] = useState<GitDeploymentSourceSummary>();
  const [deploymentSettings, setDeploymentSettings] = useState<{
    protectionNames?: Record<string, string>;
    migrationJobs?: { id: string; name: string }[];
    webhookUrl?: string;
    webhookUrlRestricted?: boolean;
    githubAppAvailable?: boolean;
  }>();
  const [deploymentError, setDeploymentError] = useState('');
  const [deploymentLoading, setDeploymentLoading] = useState(false);
  const [deploymentRefresh, setDeploymentRefresh] = useState(0);
  const activeDeploymentRef = useRef(deployments.some(item => ACTIVE_DEPLOYMENT_STATES.has(item.status)));
  const refreshDeployments = () => setDeploymentRefresh(value => value + 1);

  useEffect(() => {
    if (!deploymentUrl || !showDeploymentHistory) return;
    let controller: AbortController | undefined;
    let timer: ReturnType<typeof setTimeout>;
    let configured = false;

    const refresh = async () => {
      if (document.visibilityState === 'hidden' || controller) return;
      const request = new AbortController();
      controller = request;
      setDeploymentLoading(true);
      try {
        const history = await fetchJson<NonNullable<typeof deploymentSettings> & { deployments: Deployment[]; sources: GitDeploymentSourceSummary[] }>(
          deploymentUrl, { signal: request.signal },
        );
        if (request.signal.aborted) return;
        activeDeploymentRef.current = history.deployments.some(item => ACTIVE_DEPLOYMENT_STATES.has(item.status));
        setLiveDeployments(history.deployments);
        setGitSource(history.sources[0]);
        configured = Boolean(history.sources[0]);
        setDeploymentSettings({ protectionNames: history.protectionNames, migrationJobs: history.migrationJobs,
          webhookUrl: history.webhookUrl, webhookUrlRestricted: history.webhookUrlRestricted,
          githubAppAvailable: history.githubAppAvailable });
        setDeploymentError('');
      } catch (failure) {
        if (!request.signal.aborted) setDeploymentError(errorMessage(failure, 'Could not load deployments.'));
      } finally {
        if (!request.signal.aborted) {
          controller = undefined;
          setDeploymentLoading(false);
          if (autoRefresh && (activeDeploymentRef.current || configured)) {
            timer = setTimeout(() => void refresh(), activeDeploymentRef.current ? DEPLOYMENT_POLL_MS : AUTO_REFRESH_MS);
          }
        }
      }
    };
    const visibilityChanged = () => {
      clearTimeout(timer);
      if (document.visibilityState === 'hidden') {
        controller?.abort();
        controller = undefined;
        setDeploymentLoading(false);
      } else {
        void refresh();
      }
    };

    void refresh();
    document.addEventListener('visibilitychange', visibilityChanged);
    return () => {
      controller?.abort();
      clearTimeout(timer);
      document.removeEventListener('visibilitychange', visibilityChanged);
    };
  }, [autoRefresh, deploymentRefresh, deploymentUrl, showDeploymentHistory]);

  const deploymentHistory = liveDeployments ?? deployments;
  const runningDeployment = deploymentHistory.find(item => ACTIVE_DEPLOYMENT_STATES.has(item.status));
  const deploymentsByRevision = useMemo(() => {
    const map = new Map<string, ServiceDeploymentSummary>();
    for (const deployment of deploymentHistory) {
      if (deployment.revisionName && !map.has(deployment.revisionName)) {
        map.set(deployment.revisionName, deployment);
      }
    }
    return map;
  }, [deploymentHistory]);

  return {
    gitSource, deploymentSettings, deploymentError, deploymentLoading, refreshDeployments,
    deploymentHistory, runningDeployment, deploymentsByRevision,
  };
}
