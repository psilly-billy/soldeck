'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { History, LoaderCircle, RefreshCw } from 'lucide-react';
import {
  otherProjectCopiesText, READ_RECORDS_LABEL, REBUILD_EXPLANATION, REBUILD_LABEL, REBUILD_NEXT_STEP, RECORDS_PANEL_TITLE,
  recordsCopyLivenessText,
  type RebuildResult, type RecordsCopyEntry, type RecordsCopyListing,
} from '../../../../../packages/core/src/records-rebuild';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { GatedButton } from '@/components/ui/gated-button';
import { errorMessage, fetchJson } from '@/lib/api';
import { InlineAlert, Panel } from './primitives';

const POLL_MS = 1_500;
/** How long the page waits for the worker before it says so. */
const WAIT_MS = 3 * 60_000;

type JobState<T> = { status: 'running' } | { status: 'succeeded'; result: T } | { status: 'refused' | 'failed'; message: string };

function when(value: string): string {
  const parsed = new Date(value);
  return Number.isNaN(parsed.getTime()) ? value : parsed.toLocaleString();
}

/** Asks for a job's answer until the worker has it. */
async function waitForJob<T>(url: string, signal: { cancelled: boolean }): Promise<JobState<T>> {
  const until = Date.now() + WAIT_MS;
  for (;;) {
    const state = await fetchJson<JobState<T>>(url);
    if (state.status !== 'running' || signal.cancelled) return state;
    if (Date.now() > until) {
      return { status: 'failed', message: 'The worker has not answered yet. Check that the Soldeck worker is running, then try again.' };
    }
    await new Promise(resolve => setTimeout(resolve, POLL_MS));
  }
}

async function postJson<T>(url: string, body: unknown): Promise<T> {
  return fetchJson<T>(url, { method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body) });
}

/**
 * "Records from another install": the records copies in this project's records buckets for
 * environments this install does not have (for example after its database was lost), each with
 * "Rebuild this environment here". Read on demand, never on page load.
 */
export function RecordsCopiesPanel({ targetId, disconnected }: { targetId: string; disconnected: boolean }) {
  const router = useRouter();
  const base = `/api/cloud-targets/${encodeURIComponent(targetId)}/records-copies`;
  const [reading, setReading] = useState(false);
  const [listing, setListing] = useState<RecordsCopyListing | null>(null);
  const [readError, setReadError] = useState('');
  const [chosen, setChosen] = useState<RecordsCopyEntry | null>(null);
  const [rebuilding, setRebuilding] = useState(false);
  const [rebuildError, setRebuildError] = useState('');
  const [rebuilt, setRebuilt] = useState<RebuildResult | null>(null);
  const [confirmed, setConfirmed] = useState(false);
  const cancel = useRef({ cancelled: false });

  useEffect(() => {
    const signal = cancel.current;
    return () => { signal.cancelled = true; };
  }, []);

  const read = useCallback(async () => {
    setReading(true);
    setReadError('');
    try {
      const { jobId } = await postJson<{ jobId: string }>(base, {});
      const state = await waitForJob<RecordsCopyListing>(`${base}?job=${encodeURIComponent(jobId)}`, cancel.current);
      if (state.status === 'succeeded') setListing(state.result);
      else if (state.status !== 'running') setReadError(state.message);
    } catch (failure) {
      setReadError(errorMessage(failure, 'Could not read this project\'s records bucket. Try again.'));
    } finally {
      setReading(false);
    }
  }, [base]);

  async function rebuild() {
    if (!chosen || rebuilding) return;
    setRebuilding(true);
    setRebuildError('');
    try {
      const { jobId } = await postJson<{ jobId: string }>(`${base}/rebuild`,
        { bucket: chosen.bucket, key: chosen.key, generation: chosen.generation, ...(chosen.confirmation ? { confirmStateChanged: confirmed } : {}) });
      const state = await waitForJob<RebuildResult>(`${base}/rebuild?job=${encodeURIComponent(jobId)}`, cancel.current);
      if (state.status === 'succeeded') {
        setRebuilt(state.result);
        setChosen(null);
        setListing(current => current && { ...current, copies: current.copies.filter(copy => copy.environmentId !== state.result.environmentId) });
        router.refresh();
      } else if (state.status !== 'running') {
        setRebuildError(state.message);
      }
    } catch (failure) {
      setRebuildError(errorMessage(failure, 'Could not rebuild this environment. Try again.'));
    } finally {
      setRebuilding(false);
    }
  }

  const disabledReason = disconnected ? 'Reconnect this project first.' : null;

  return (
    <Panel className="overflow-hidden">
      <div className="grid gap-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className="min-w-0 flex-1 basis-64">
            <p className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
              <History className="size-3.5 text-muted-foreground" aria-hidden="true" />
              {RECORDS_PANEL_TITLE}
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              Every install keeps a copy of each environment&apos;s records next to its state in the records bucket. If this
              install lost its database, or another install is gone for good, rebuild its environments here from those copies.
            </p>
          </div>
          <GatedButton type="button" size="sm" variant="outline" reason={disabledReason} disabled={reading}
            aria-busy={reading || undefined} onClick={() => void read()}>
            {reading ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
            {reading ? 'Reading…' : READ_RECORDS_LABEL}
          </GatedButton>
        </div>

        {readError && <InlineAlert>{readError}</InlineAlert>}
        {listing?.error && <InlineAlert tone="warning">{listing.error}</InlineAlert>}
        {listing && listing.otherProjectCopies > 0 && (
          <p className="text-xs text-muted-foreground">{otherProjectCopiesText(listing.otherProjectCopies)}</p>
        )}
        {rebuilt && (
          <InlineAlert tone="info" title={`Rebuilt "${rebuilt.environmentName}"`}>
            <span className="grid gap-1">
              <span>
                {rebuilt.resourceCount} resource{rebuilt.resourceCount === 1 ? '' : 's'} and {rebuilt.deploymentSourceCount} deployment
                source{rebuilt.deploymentSourceCount === 1 ? '' : 's'} were recreated
                {rebuilt.applicationReused ? ` in the existing application "${rebuilt.applicationName}"` : ''}. Nothing changed in Google Cloud.
              </span>
              {rebuilt.notes.map(note => <span key={note}>{note}</span>)}
              <span>
                {REBUILD_NEXT_STEP}{' '}
                <Link href="/settings#install" className="font-medium text-foreground underline underline-offset-2">Open Soldeck settings → Install</Link>
              </span>
            </span>
          </InlineAlert>
        )}

        {listing && (
          listing.copies.length === 0 ? (
            <p className="text-xs text-muted-foreground">
              No records copies of environments this install does not have
              {listing.bucketsChecked.length ? ` in ${listing.bucketsChecked.map(bucket => `gs://${bucket}`).join(', ')}` : ' (Soldeck found no records bucket in this project)'}.
            </p>
          ) : (
            <ul className="grid gap-2" aria-label={RECORDS_PANEL_TITLE}>
              {listing.copies.map(copy => (
                <li key={`${copy.bucket}/${copy.key}`} className="grid gap-1 rounded-md border border-border p-3 text-xs">
                  <div className="flex flex-wrap items-start justify-between gap-2">
                    <div className="min-w-0">
                      <p className="font-medium text-foreground">{copy.applicationName} / {copy.environmentName}</p>
                      <p className="text-muted-foreground">
                        {copy.region} · {copy.resourceCount} resource{copy.resourceCount === 1 ? '' : 's'} · written by install{' '}
                        <span className="font-mono">{copy.installShortId}</span> on {when(copy.writtenAt)}
                      </p>
                    </div>
                    <GatedButton type="button" size="xs" variant="outline" reason={disabledReason ?? copy.refusal}
                      onClick={() => { setRebuildError(''); setConfirmed(false); setChosen(copy); }}>
                      {REBUILD_LABEL}
                    </GatedButton>
                  </div>
                  <p className={copy.live.looksLive ? 'text-amber-700 dark:text-amber-400' : 'text-muted-foreground'}>
                    {recordsCopyLivenessText(copy.live, copy.installId, when)}
                  </p>
                  {!copy.stateFound && !copy.refusal && (
                    <p className="text-muted-foreground">No applied records were found next to this copy: Soldeck has not applied anything in it yet.</p>
                  )}
                  {copy.alsoIn.length > 0 && (
                    <p className="text-muted-foreground">
                      An older copy of this environment is also in {copy.alsoIn.map(name => `gs://${name}`).join(', ')}. This list shows the newest.
                    </p>
                  )}
                  {copy.confirmation && <p className="text-amber-700 dark:text-amber-400">{copy.confirmation}</p>}
                  {copy.refusal && <p className="text-muted-foreground">{copy.refusal}</p>}
                </li>
              ))}
            </ul>
          )
        )}
        {listing?.problems.map(problem => (
          <p key={`${problem.bucket}/${problem.key}`} className="text-xs text-muted-foreground">
            gs://{problem.bucket}/{problem.key}: {problem.message}
          </p>
        ))}
      </div>

      <Dialog open={chosen !== null} onOpenChange={next => { if (!next && !rebuilding) setChosen(null); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>{REBUILD_LABEL}</DialogTitle>
            <DialogDescription>
              {chosen ? `${chosen.applicationName} / ${chosen.environmentName}, written by install ${chosen.installShortId}.` : ''}
            </DialogDescription>
          </DialogHeader>
          <ul className="grid list-disc gap-1.5 pl-4 text-xs text-muted-foreground">
            <li>{REBUILD_EXPLANATION}</li>
            <li>{REBUILD_NEXT_STEP}</li>
            {chosen?.live.looksLive && <li>{recordsCopyLivenessText(chosen.live, chosen.installId, when)}</li>}
          </ul>
          {chosen?.confirmation && (
            <label className="flex items-start gap-2 text-xs text-foreground">
              <input type="checkbox" className="mt-0.5" checked={confirmed} onChange={event => setConfirmed(event.target.checked)} />
              <span>{chosen.confirmation} Rebuild it anyway.</span>
            </label>
          )}
          {rebuildError && <InlineAlert title="Not rebuilt">{rebuildError}</InlineAlert>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={rebuilding} onClick={() => setChosen(null)}>Cancel</Button>
            <Button type="button" disabled={rebuilding || Boolean(chosen?.confirmation && !confirmed)} onClick={() => void rebuild()}>
              {rebuilding && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
              Rebuild
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Panel>
  );
}
