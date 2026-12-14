'use client';

import { useEffect, useState, type ReactNode } from 'react';
import { Copy } from 'lucide-react';
import type { DatabaseDetails, DatabaseTarget, OperationType } from '@soldeck/core';
import type { AdminMutationResult } from '../../../../../packages/core/src/database-admin';
import { Sensitive, SensitiveServiceAccount } from '@/components/sensitive';
import { DetailErrorState, DetailLoadingState } from '@/components/resource-detail/detail-states';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { errorMessage, fetchJson } from '@/lib/api';
import { Field, InlineAlert } from './primitives';

export type InstanceDetails = DatabaseDetails & Pick<DatabaseTarget, 'projectId' | 'environmentName' | 'protectionTier'>;

export type QueueOperation = (operationType: OperationType, fields?: Record<string, unknown>) => Promise<boolean>;
export type Mutate = (action: () => Promise<void>) => Promise<boolean>;
export type ReportAdminResult = (result: AdminMutationResult) => void;

export function useDatabaseRead<T>(url: string | null, revision: string) {
  const [result, setResult] = useState<{ url: string; data: T | null; error: string } | null>(null);
  useEffect(() => {
    if (!url) return;
    const controller = new AbortController();
    void fetchJson<T>(url, { signal: controller.signal }).then(
      data => { if (!controller.signal.aborted) setResult({ url, data, error: '' }); },
      error => {
        if (!controller.signal.aborted) {
          setResult(previous => ({
            url, data: previous?.url === url ? previous.data : null,
            error: errorMessage(error, 'Cloud SQL data could not be loaded.'),
          }));
        }
      },
    );
    return () => controller.abort();
  }, [url, revision]);
  return result && result.url === url ? result : null;
}

/** One Cloud SQL read: the shared loading line, the shared error state with "Try again", or the content. */
export function ReadState<T>({ result, children, onRetry, what = 'Cloud SQL data' }: {
  result: { data: T | null; error: string } | null;
  children: (data: T) => ReactNode;
  onRetry?: () => void;
  /** What the read returns, for the loading and error messages. */
  what?: string;
}) {
  if (!result) return <DetailLoadingState>Loading {what}…</DetailLoadingState>;
  if (!result.data) {
    return <DetailErrorState title={`Could not load ${what}`} cause={result.error || undefined} onRetry={onRetry} />;
  }
  return <>
    {result.error && <InlineAlert tone="warning" title="Could not refresh">{result.error}</InlineAlert>}
    {children(result.data)}
  </>;
}

export function Section({ title, children, status }: { title: string; children: ReactNode; status?: ReactNode }) {
  return (
    <section className="grid gap-3 rounded-lg border border-border bg-card p-4">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <h3 className="font-semibold tracking-tight text-foreground">{title}</h3>
        {status}
      </div>
      {children}
    </section>
  );
}

export function CopyValue({ label, value, sensitive, serviceAccount }: {
  label: string; value: string; sensitive?: string; serviceAccount?: boolean;
}) {
  const [status, setStatus] = useState('');
  async function copy() {
    try {
      await navigator.clipboard.writeText(value);
      setStatus('Copied');
    } catch {
      setStatus('Select the text to copy it.');
    }
  }
  return (
    <div className="grid gap-1.5">
      <span className="text-xs font-medium text-muted-foreground">{label}</span>
      <div className="flex items-start gap-2 rounded-md border border-border bg-background p-2">
        <code className="flex-1 whitespace-pre-wrap break-all text-xs">
          {serviceAccount
            ? <SensitiveServiceAccount email={value} className="break-all" />
            : sensitive
              ? <Sensitive value={value} what={sensitive} className="break-all" />
              : value}
        </code>
        <Button type="button" size="icon-sm" variant="ghost" aria-label={`Copy ${label}`} onClick={() => void copy()}><Copy size={14} /></Button>
      </div>
      {status && <span role="status" className="text-xs text-muted-foreground">{status}</span>}
    </div>
  );
}

export function DeletePrompt({ label, environmentName, busy, cancel, remove }: {
  label: string; environmentName?: string; busy: boolean; cancel: () => void; remove: (confirmation: string) => void;
}) {
  const [confirmation, setConfirmation] = useState('');
  return <form className="grid gap-3 rounded-md border border-destructive/25 p-3" onSubmit={event => {
    event.preventDefault();
    if (!environmentName || confirmation === environmentName) remove(confirmation);
  }}>
    <p>Delete <span className="font-mono">{label}</span>? This cannot be undone.</p>
    {environmentName && <Field label={`Type ${environmentName} to confirm`}>
      <Input value={confirmation} onChange={event => setConfirmation(event.target.value)} required autoComplete="off" />
    </Field>}
    <div className="flex gap-2">
      <Button type="submit" size="sm" variant="destructive" disabled={busy || (!!environmentName && confirmation !== environmentName)}>Delete</Button>
      <Button type="button" size="sm" variant="outline" onClick={cancel}>Cancel</Button>
    </div>
  </form>;
}
