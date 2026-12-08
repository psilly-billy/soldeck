'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import { Activity, Database, Layers, LoaderCircle, RefreshCw, ShieldCheck, Server, UserCheck } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { PageHeading } from '@/components/page-heading';
import { InlineAlert, Panel, SectionHeader, StatusPill } from '@/components/workspace/primitives';
import type { Tone } from '@/components/workspace/model';
import { fetchWhenFree } from '@/lib/change-queue';

const POLL_INTERVAL_MS = 30_000;

export interface HealthReport {
  status: 'ready' | 'not_ready';
  database: { status: 'up' | 'down' };
  schema: { status: 'current' | 'mismatch' | 'unknown'; expectedVersion: number; actualVersion: number | null };
  worker: { status: 'fresh' | 'stale' | 'missing' | 'unknown'; freshnessThresholdSeconds: number };
  authentication: { status: 'configured' | 'misconfigured' };
  /** `configured` while a Google account is signed in: Soldeck acts as that account. */
  provisioning?: { status: 'configured' | 'unconfigured' };
}

function toneForCheck(value: string): Tone {
  if (value === 'ready' || value === 'up' || value === 'current' || value === 'fresh' || value === 'configured') return 'success';
  if (value === 'stale' || value === 'unknown') return 'warning';
  return 'danger';
}

function labelForCheck(value: string): string {
  return value.replaceAll('_', ' ').replace(/^./, ch => ch.toUpperCase());
}

export function HealthStatus() {
  const [report, setReport] = useState<HealthReport | null>(null);
  const [httpStatus, setHttpStatus] = useState<number | null>(null);
  const [loading, setLoading] = useState(true);
  const [networkError, setNetworkError] = useState('');
  const activeController = useRef<AbortController | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setNetworkError('');
    try {
      const response = await fetchWhenFree('/api/health', { cache: 'no-store', signal });
      const body = (await response.json().catch(() => null)) as HealthReport | null;
      if (signal?.aborted) return;
      setHttpStatus(response.status);
      if (body && typeof body.status === 'string' && body.database && body.schema && body.worker && body.authentication) {
        setReport(body);
      } else {
        setReport(null);
        setNetworkError(`Health endpoint returned HTTP ${response.status} without a valid readiness report.`);
      }
    } catch (err) {
      if (!signal?.aborted && (err as { name?: string })?.name !== 'AbortError') {
        setReport(null);
        setHttpStatus(null);
        setNetworkError('Could not reach /api/health. Check that the Soldeck web service is running.');
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    activeController.current = controller;
    void load(controller.signal);
    const interval = setInterval(() => {
      void load(controller.signal);
    }, POLL_INTERVAL_MS);
    return () => {
      clearInterval(interval);
      controller.abort();
    };
  }, [load]);

  return (
    <div className="grid max-w-4xl gap-6">
      <PageHeading
        title="System health"
        description="Whether Soldeck itself is ready: its database, schema, background worker, sign-in configuration, and Google sign-in."
      />
      <SectionHeader
        title="Control plane readiness"
        icon={<Activity size={16} aria-hidden="true" />}
        description="Live readiness checks for PostgreSQL connectivity, schema version, worker heartbeat freshness, and authentication configuration. Refreshes every 30 seconds."
        actions={
          <Button
            type="button"
            variant="outline"
            size="sm"
            disabled={loading}
            onClick={() => void load(activeController.current?.signal)}
          >
            <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} aria-hidden="true" />
            Refresh
          </Button>
        }
      />

      {networkError && (
        <InlineAlert tone="danger" title="Readiness endpoint unreachable">
          {networkError}
        </InlineAlert>
      )}

      {loading && !report && !networkError && (
        <Panel className="flex items-center gap-2.5 p-6 text-sm text-muted-foreground" aria-busy="true">
          <LoaderCircle className="size-4 animate-spin" aria-hidden="true" />
          Checking control plane readiness…
        </Panel>
      )}

      {report && (
        <>
          <Panel className="flex flex-wrap items-center justify-between gap-3 p-4">
            <div className="flex items-center gap-2.5">
              <span className="text-sm font-semibold text-foreground">Overall status</span>
              <StatusPill tone={toneForCheck(report.status)}>{labelForCheck(report.status)}</StatusPill>
            </div>
            {httpStatus !== null && (
              <span className="font-mono text-xs text-muted-foreground">HTTP {httpStatus}</span>
            )}
          </Panel>

          <div className="grid gap-3 sm:grid-cols-2">
            <Panel className="grid gap-2 p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-xs font-semibold text-foreground">
                  <Database size={14} aria-hidden="true" />
                  PostgreSQL
                </span>
                <StatusPill tone={toneForCheck(report.database.status)}>{labelForCheck(report.database.status)}</StatusPill>
              </div>
              <p className="text-xs text-muted-foreground">
                {report.database.status === 'up' ? 'Database connection succeeded.' : 'Database could not be reached.'}
              </p>
            </Panel>

            <Panel className="grid gap-2 p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-xs font-semibold text-foreground">
                  <Layers size={14} aria-hidden="true" />
                  Schema version
                </span>
                <StatusPill tone={toneForCheck(report.schema.status)}>{labelForCheck(report.schema.status)}</StatusPill>
              </div>
              <p className="font-mono text-xs text-muted-foreground">
                Expected v{report.schema.expectedVersion} · Actual {report.schema.actualVersion !== null ? `v${report.schema.actualVersion}` : 'unknown'}
              </p>
            </Panel>

            <Panel className="grid gap-2 p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-xs font-semibold text-foreground">
                  <Server size={14} aria-hidden="true" />
                  Background worker
                </span>
                <StatusPill tone={toneForCheck(report.worker.status)}>{labelForCheck(report.worker.status)}</StatusPill>
              </div>
              <p className="text-xs text-muted-foreground">
                Freshness window: {report.worker.freshnessThresholdSeconds}s
              </p>
            </Panel>

            <Panel className="grid gap-2 p-4">
              <div className="flex items-center justify-between gap-2">
                <span className="flex items-center gap-2 text-xs font-semibold text-foreground">
                  <ShieldCheck size={14} aria-hidden="true" />
                  Authentication
                </span>
                <StatusPill tone={toneForCheck(report.authentication.status)}>{labelForCheck(report.authentication.status)}</StatusPill>
              </div>
              <p className="text-xs text-muted-foreground">
                {report.authentication.status === 'configured'
                  ? 'Authentication configuration is valid.'
                  : 'Authentication configuration is incomplete or invalid.'}
              </p>
            </Panel>

            {report.provisioning && (
              <Panel className="grid gap-2 p-4">
                <div className="flex items-center justify-between gap-2">
                  <span className="flex items-center gap-2 text-xs font-semibold text-foreground">
                    <UserCheck size={14} aria-hidden="true" />
                    Google sign-in
                  </span>
                  <StatusPill tone={report.provisioning.status === 'configured' ? 'success' : 'warning'}>
                    {report.provisioning.status === 'configured' ? 'Signed in' : 'Signed out'}
                  </StatusPill>
                </div>
                <p className="text-xs text-muted-foreground">
                  {report.provisioning.status === 'configured'
                    ? 'Soldeck works as your Google account and can make changes it is allowed to make.'
                    : 'Nobody is signed in. Sign in with Google to let Soldeck read and change your projects.'}
                </p>
              </Panel>
            )}
          </div>
        </>
      )}
    </div>
  );
}
