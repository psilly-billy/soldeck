'use client';

import { useCallback, useEffect, useState } from 'react';
import { Copy, Fingerprint } from 'lucide-react';
import type { InstallIdentitySummary } from '@soldeck/core';
import {
  InstallTakeOverChoice, installSummary, TakeOverCandidateList,
} from '@/components/install/install-take-over-choice';
import { Sensitive } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { errorMessage, fetchJson } from '@/lib/api';
import { formatExact, formatRelative } from '@/lib/time';
import { InlineAlert, Panel } from './primitives';

export const EXISTING_RESOURCES_NOTE = 'Resources created before Soldeck had install ids do not get the install label. '
  + 'This is by design: Soldeck recognises them by their environment instead.';

/**
 * Settings → Install (install-wide, round 15): this install's id, when it was created, and
 * environments that came from a copy of another install's database. Every earlier install they came
 * from is listed with its environments. You can take them over ("This install replaces the
 * original") or answer that this database is a copy: database only, no GCP calls, never gated.
 */
export function InstallPanel({ onChanged }: {
  /** Called after a take-over or an answer, so the page reloads its data. */
  onChanged?: () => void;
}) {
  const [install, setInstall] = useState<InstallIdentitySummary | null>(null);
  const [loadError, setLoadError] = useState('');
  const [copied, setCopied] = useState(false);
  const [notice, setNotice] = useState('');

  const load = useCallback(async () => {
    try {
      setInstall(installSummary(await fetchJson<unknown>('/api/install')));
      setLoadError('');
    } catch (failure) {
      setLoadError(errorMessage(failure, 'Could not load this install\'s id.'));
    }
  }, []);
  useEffect(() => { void load(); }, [load]);

  async function copy() {
    if (!install) return;
    try {
      await navigator.clipboard.writeText(install.installId);
      setCopied(true);
      setTimeout(() => setCopied(false), 1500);
    } catch {
      // Clipboard unavailable: the id is selectable text.
    }
  }

  const otherConflicts = install?.conflicts.filter(conflict => conflict.kind !== 'copied_database') ?? [];

  return (
    <Panel className="overflow-hidden">
      <div className="grid gap-4 p-4">
        <div className="min-w-0">
          <p className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
            <Fingerprint className="size-3.5 text-muted-foreground" aria-hidden="true" />
            Install id
          </p>
          <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
            The id of this Soldeck install. Every resource Soldeck creates is labelled with it, so a copy of this database
            can tell its resources apart from the original&apos;s. {EXISTING_RESOURCES_NOTE}
          </p>
          {install && (
            <div className="mt-2 flex flex-wrap items-center gap-2">
              <code className="min-w-0 break-all font-mono text-xs text-foreground" data-testid="install-id">
                <Sensitive value={install.installId} what="install ID" className="break-all" />
              </code>
              <Button type="button" size="xs" variant="outline" onClick={() => void copy()} aria-label="Copy install id">
                <Copy size={12} aria-hidden="true" />
                {copied ? 'Copied' : 'Copy'}
              </Button>
            </div>
          )}
          {install && (
            <p className="mt-1 text-xs text-muted-foreground">
              {install.createdAt && (
                <>Created <time dateTime={install.createdAt} title={formatExact(install.createdAt)} className="font-sans">{formatRelative(install.createdAt)}</time>.</>
              )}
              {!install.fingerprintKnown && ' Soldeck cannot read this database\'s fingerprint, so it cannot tell when it runs from a copy.'}
            </p>
          )}
        </div>

        {install && install.takeOverCandidates.length > 0 && (
          <section className="grid gap-3 border-t border-border pt-4" aria-label="Restored or copied database">
            <div>
              <p className="text-[13px] font-medium text-foreground">This database was restored or copied</p>
              <p className="mt-1 text-xs leading-relaxed text-muted-foreground">
                These environments were created by an earlier install. Until you decide whether this install replaces the original,
                Soldeck asks you to confirm every change to them, because the original install may still change the same resources.
              </p>
            </div>
            <TakeOverCandidateList install={install} limit={20} />
            <InstallTakeOverChoice
              install={install}
              place="settings"
              onChanged={(next, outcome) => {
                setInstall(next);
                setNotice(outcome === 'taken_over' ? 'Taken over. This install manages those environments again.' : '');
                onChanged?.();
              }}
            />
          </section>
        )}
        {notice && <InlineAlert tone="success">{notice}</InlineAlert>}

        {otherConflicts.length > 0 && (
          <InlineAlert tone="warning" title="Environments another install also runs">
            <p>{otherConflicts[0].reason}</p>
            <ul className="mt-1 list-disc pl-4">
              {otherConflicts.map(conflict => (
                <li key={conflict.environmentId}>
                  {conflict.environmentName} in <Sensitive value={conflict.projectId} what="project ID" kind="project-id" /> (install{' '}
                  <Sensitive value={conflict.otherInstallShortId} what="install ID" />)
                </li>
              ))}
            </ul>
          </InlineAlert>
        )}

        {install && install.history.length > 0 && (
          <details className="text-xs text-muted-foreground">
            <summary className="cursor-pointer">Earlier install ids</summary>
            <ul className="mt-1 grid gap-0.5">
              {install.history.map(entry => (
                <li key={`${entry.installId}-${entry.until}`} className="break-all">
                  <code className="font-mono"><Sensitive value={entry.installId} what="install ID" className="break-all" /></code>{' '}
                  {entry.reason === 'database_copied' ? '(this database was copied from it' : '(given up in a take-over'},{' '}
                  <time dateTime={entry.until} title={formatExact(entry.until)}>{formatRelative(entry.until)}</time>)
                </li>
              ))}
            </ul>
          </details>
        )}
        {loadError && <InlineAlert>{loadError}</InlineAlert>}
      </div>
    </Panel>
  );
}
