'use client';

import { useId, useState } from 'react';
import { LoaderCircle, ShieldAlert } from 'lucide-react';
import {
  OTHER_COPY_STOPPED_LABEL, RECORDS_COPY_REPLACE_LABEL, type InstallIdentitySummary, type RecordsCopyHold,
} from '@soldeck/core';
import { Sensitive } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { InlineAlert } from '@/components/workspace/primitives';
import { errorMessage, fetchJson } from '@/lib/api';
import { formatExact, formatRelative } from '@/lib/time';
import { installSummary } from './install-take-over-choice';

async function post(url: string, body: unknown): Promise<InstallIdentitySummary | null> {
  return installSummary(await fetchJson<unknown>(url, {
    method: 'POST', headers: { 'Content-Type': 'application/json' }, body: JSON.stringify(body),
  }));
}

function When({ at }: { at: string }) {
  return <time dateTime={at} title={formatExact(at)}>{formatRelative(at).toLowerCase()}</time>;
}

/** "Replace the copy in the bucket with this database" for one environment: its name typed to confirm. */
function ReplaceCopy({ hold, onChanged }: { hold: RecordsCopyHold; onChanged: (next: InstallIdentitySummary) => void }) {
  const inputId = useId();
  const [open, setOpen] = useState(false);
  const [typed, setTyped] = useState('');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  if (!open) {
    return (
      <div>
        <Button type="button" size="sm" variant="outline" onClick={() => setOpen(true)}>{RECORDS_COPY_REPLACE_LABEL}…</Button>
      </div>
    );
  }
  async function send() {
    setPending(true);
    setError('');
    try {
      const next = await post('/api/install/records-copy/replace', {
        environmentId: hold.environmentId, bucketGeneration: hold.bucketGeneration, confirmation: typed,
      });
      if (next) onChanged(next);
    } catch (failure) {
      setError(errorMessage(failure, 'That did not work. Try again.'));
    } finally {
      setPending(false);
    }
  }
  return (
    <form className="grid gap-1.5" onSubmit={event => { event.preventDefault(); if (typed.trim()) void send(); }}>
      <p className="text-xs leading-relaxed text-muted-foreground">
        Do this only when you are sure this database is the one to keep. Whatever was made in this environment since this
        database&apos;s backup is then in no record: the next change could delete it, so that change waits for your approval and
        names every delete. If you have a newer backup, restore that one instead.
      </p>
      <label htmlFor={inputId} className="text-xs font-medium text-muted-foreground">
        Type the environment&apos;s name (<span className="text-foreground">{hold.environmentName}</span>) to confirm
      </label>
      <div className="flex flex-wrap items-center gap-2">
        <Input id={inputId} value={typed} onChange={event => setTyped(event.target.value)} autoComplete="off" spellCheck={false}
          className="min-w-0 flex-1 basis-40 border-input bg-background md:text-[13px]" disabled={pending} />
        <Button type="submit" variant="destructive" disabled={pending || !typed.trim()}>
          {pending && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
          Replace the copy
        </Button>
        <Button type="button" variant="ghost" disabled={pending} onClick={() => { setOpen(false); setTyped(''); setError(''); }}>Cancel</Button>
      </div>
      {error && <InlineAlert title="Nothing changed">{error}</InlineAlert>}
    </form>
  );
}

/** "The other copy is stopped for good": one answer for this install, after a checkbox. */
function OtherCopyStopped({ onChanged }: { onChanged: (next: InstallIdentitySummary) => void }) {
  const [sure, setSure] = useState(false);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  async function send() {
    setPending(true);
    setError('');
    try {
      const next = await post('/api/install/records-copy/other-stopped', {});
      if (next) onChanged(next);
    } catch (failure) {
      setError(errorMessage(failure, 'That did not work. Try again.'));
    } finally {
      setPending(false);
    }
  }
  return (
    <div className="grid gap-1.5">
      <p className="text-xs leading-relaxed text-muted-foreground">
        Two databases are running with this install&apos;s id, for example a copied data folder or a take-over while the original still
        ran. Stop the other one (its <code className="font-mono">pnpm start</code>, or its computer) or, if this one is the copy,
        stop this one instead. Then say so here.
      </p>
      <label className="flex items-start gap-2 text-xs text-foreground">
        <input type="checkbox" className="mt-0.5" checked={sure} onChange={event => setSure(event.target.checked)} disabled={pending} />
        <span>The other copy is stopped and will not be started again with its database.</span>
      </label>
      <div>
        <Button type="button" size="sm" variant="destructive" disabled={pending || !sure} onClick={() => void send()}>
          {pending && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
          {OTHER_COPY_STOPPED_LABEL}
        </Button>
      </div>
      {error && <InlineAlert title="Nothing changed">{error}</InlineAlert>}
    </div>
  );
}

/**
 * Shown at the top of every page while an environment's changes are held because of its records
 * copy: the copy in the bucket is newer than this database (a restore), or another running copy
 * of this install writes it. Nothing in those environments changes until the user answers here.
 */
export function RecordsCopyHolds({ install, onChanged }: { install: InstallIdentitySummary; onChanged: (next: InstallIdentitySummary) => void }) {
  const holds = install.recordsCopyHolds ?? [];
  if (!holds.length) return null;
  const newer = holds.filter(hold => hold.kind === 'records_copy_newer');
  const running = holds.filter(hold => hold.kind === 'another_running_copy');
  return (
    <section aria-labelledby="records-copy-holds-title" data-testid="records-copy-holds"
      className="install-prompt border-b border-destructive/40 bg-destructive/[0.06] px-4 py-4 sm:px-7">
      <div className="grid max-w-3xl gap-3">
        <h2 id="records-copy-holds-title" className="flex items-start gap-2 text-[15px] font-semibold leading-snug text-foreground">
          <ShieldAlert size={17} className="mt-0.5 shrink-0 text-destructive" aria-hidden="true" />
          {holds.length === 1 ? 'Soldeck stopped changing one environment' : `Soldeck stopped changing ${holds.length} environments`} until you decide
        </h2>
        {running.length > 0 && (
          <div className="grid gap-2" data-testid="records-copy-holds-running">
            <p className="text-[13px] leading-relaxed text-foreground">{running[0].message}</p>
            <ul className="grid gap-1 text-[13px]">
              {running.map(hold => (
                <li key={hold.environmentId}>
                  <span className="text-foreground">{hold.environmentName}</span>
                  <span className="text-muted-foreground"> in <Sensitive value={hold.projectId} what="project ID" kind="project-id" /></span>
                  {hold.seenAt && <span className="text-muted-foreground"> (written by the other copy <When at={hold.seenAt} />)</span>}
                </li>
              ))}
            </ul>
            <OtherCopyStopped onChanged={onChanged} />
          </div>
        )}
        {newer.map(hold => (
          <div key={hold.environmentId} className="grid gap-2" data-testid="records-copy-holds-newer">
            <p className="text-[13px] leading-relaxed">
              <span className="font-medium text-foreground">{hold.environmentName}</span>
              <span className="text-muted-foreground"> in <Sensitive value={hold.projectId} what="project ID" kind="project-id" /></span>
              {hold.bucketWrittenAt && <span className="text-muted-foreground"> (copy in the bucket written <When at={hold.bucketWrittenAt} />)</span>}
            </p>
            <p className="text-[13px] leading-relaxed text-foreground">{hold.message}</p>
            <ReplaceCopy hold={hold} onChanged={onChanged} />
          </div>
        ))}
      </div>
    </section>
  );
}
