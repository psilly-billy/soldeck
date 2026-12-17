'use client';

import { useEffect, useRef, useState } from 'react';
import { Button, buttonVariants } from '@/components/ui/button';
import { errorMessage, fetchJson } from '@/lib/api';
import type { DeploymentDiagnostics, DiagnosticPhase } from '../../deployment-diagnostics-api';
import { CodeBlock, InlineAlert } from './primitives';
import { useConsoleHref } from '@/components/google-account';

const labels: Record<DiagnosticPhase, string> = { build: 'Cloud Build', migration: 'Migration Job' };

function diagnosticMessage(phase: DiagnosticPhase, status: DeploymentDiagnostics['status']) {
  switch (status) {
    case 'available': return '';
    case 'no_data': return phase === 'build'
      ? 'Cloud Logging returned no build output. Cloud Build may store its logs in Cloud Storage.'
      : 'Cloud Logging returned no output for this Job execution. Recent entries can take time to appear.';
    case 'denied': return 'Your Google account does not have permission to read these logs.';
    case 'unavailable': return 'Provider diagnostics are unavailable for this Deployment.';
    case 'not_submitted': return phase === 'build'
      ? 'No Cloud Build submission was recorded for this Deployment.'
      : 'No pre-deploy migration submission was recorded for this Deployment.';
    case 'awaiting_execution': return phase === 'build'
      ? 'The Cloud Build ID is not available yet.'
      : 'Soldeck could not identify the Cloud Run Job execution from its recorded operation.';
  }
}

function ProviderOutput({ deploymentId, phase }: { deploymentId: string; phase: DiagnosticPhase }) {
  const consoleHref = useConsoleHref();
  const controller = useRef<AbortController | null>(null);
  const [pending, setPending] = useState(false);
  const [result, setResult] = useState<DeploymentDiagnostics>();
  const [failure, setFailure] = useState('');
  const label = labels[phase];
  useEffect(() => () => controller.current?.abort(), []);

  async function load() {
    controller.current?.abort();
    const current = new AbortController();
    controller.current = current;
    setPending(true);
    setFailure('');
    try {
      const endpoint = `/api/deployments/${encodeURIComponent(deploymentId)}/diagnostics?phase=${phase}`;
      const data = await fetchJson<DeploymentDiagnostics>(endpoint, { signal: current.signal });
      if (!current.signal.aborted) setResult(data);
    } catch (error) {
      if (!current.signal.aborted) setFailure(errorMessage(error, `Could not load ${label} output.`));
    } finally {
      if (!current.signal.aborted) setPending(false);
    }
  }

  const message = result ? diagnosticMessage(phase, result.status) : '';
  return (
    <div className="grid min-w-0 gap-2">
      <div className="flex flex-wrap items-center gap-2">
        <Button type="button" size="sm" variant="outline" disabled={pending} onClick={() => void load()}>
          {pending ? `Loading ${label} output` : `${result ? 'Refresh' : 'Load'} ${label} output`}
        </Button>
        {result?.consoleUrl && (
          <a className={buttonVariants({ size: 'sm', variant: 'ghost' })} href={consoleHref(result.consoleUrl)}
            target="_blank" rel="noreferrer">Open {label} in Google Cloud</a>
        )}
      </div>
      {failure && <InlineAlert>{failure}</InlineAlert>}
      {message && <p role="status" className="text-xs text-muted-foreground">{message}</p>}
      {result?.entries.length ? (
        <CodeBlock label={`${label} output`} className="max-h-64 bg-card"
          text={[...result.entries].reverse().map(entry => `${entry.timestamp} [${entry.severity}] ${entry.message}`).join('\n')} />
      ) : null}
      {result?.truncated && <p className="text-xs text-muted-foreground">More output may be available in Google Cloud.</p>}
    </div>
  );
}

export function DeploymentDiagnosticsPanel({ deploymentId }: { deploymentId: string }) {
  return (
    <section aria-label="Provider output" className="grid min-w-0 gap-2">
      <ProviderOutput key={`${deploymentId}/build`} deploymentId={deploymentId} phase="build" />
      <ProviderOutput key={`${deploymentId}/migration`} deploymentId={deploymentId} phase="migration" />
    </section>
  );
}
