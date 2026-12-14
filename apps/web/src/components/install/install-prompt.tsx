'use client';

import { useEffect, useState } from 'react';
import { useRouter } from 'next/navigation';
import { DatabaseBackup, X } from 'lucide-react';
import type { InstallIdentitySummary } from '@soldeck/core';
import { Sensitive } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { InlineAlert } from '@/components/workspace/primitives';
import { fetchWhenFree } from '@/lib/change-queue';
import { formatExact, formatRelative } from '@/lib/time';
import {
  candidateEnvironmentCount, InstallTakeOverChoice, installSummary, TakeOverCandidateList, TAKE_OVER_QUESTION,
  type InstallSummaryWithNotice, type RecentInstallTakeOver,
} from './install-take-over-choice';
import { RecordsCopyHolds } from './records-copy-holds';

/**
 * Closes the notice for the signed-in account, on the server: it is not shown to this account
 * again, in this browser or another. Answers the install summary without it.
 */
async function closeNotice(notice: RecentInstallTakeOver): Promise<InstallSummaryWithNotice | null> {
  const response = await fetchWhenFree('/api/install/take-over-notice', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json' },
    body: JSON.stringify({ event: notice.event }),
  });
  return response.ok ? installSummary(await response.json()) : null;
}

/**
 * Shown at the top of every page after Soldeck found that this database was restored or copied,
 * until the user answers (round 15). Taking over is the recommended answer. Without an answer,
 * changes to the affected environments still work: each one asks "Are you sure?" first.
 */
/**
 * `account` is the signed-in Google account, or null while nobody is signed in. The install summary
 * is only for a signed-in account (it names environments and who took them over), so it is not
 * asked for before the sign-in: that request could only answer "sign in first".
 */
export function InstallPrompt({ pathname, account }: { pathname: string; account: string | null }) {
  const [install, setInstall] = useState<InstallSummaryWithNotice | null>(null);
  const [done, setDone] = useState<string | null>(null);
  // The notice being closed: hidden at once, and for good when the server has recorded it.
  const [closing, setClosing] = useState<string | null>(null);

  useEffect(() => {
    if (!account) {
      setInstall(null);
      return;
    }
    const controller = new AbortController();
    void fetchWhenFree('/api/install', { cache: 'no-store', signal: controller.signal })
      .then(async response => (response.ok ? installSummary(await response.json()) : null))
      .then(summary => { if (!controller.signal.aborted) setInstall(summary); })
      .catch(() => {});
    return () => controller.abort();
  }, [pathname, account]);

  // Environments held by their records copy come first, on every page (Settings too): nothing in
  // them changes until the user answers.
  const holds = install && (install.recordsCopyHolds?.length ?? 0) > 0
    ? <RecordsCopyHolds install={install} onChanged={next => setInstall(current => ({ ...next, recentTakeOver: current?.recentTakeOver ?? null }))} />
    : null;
  const rest = renderRest();
  return holds ? <>{holds}{rest}</> : rest;

  function renderRest() {
    if (done) {
      return (
        <div className="install-prompt border-b border-border px-4 py-3 sm:px-7">
          <div className="flex items-start gap-2">
            <InlineAlert tone="success" className="flex-1">{done}</InlineAlert>
            <Button type="button" variant="ghost" size="icon-sm" aria-label="Close" onClick={() => setDone(null)}>
              <X aria-hidden="true" />
            </Button>
          </div>
        </div>
      );
    }
    // The server decides whether this account has a notice (none while the question is open, none once closed).
    const notice = install?.recentTakeOver ?? null;
    if (notice && closing !== notice.event) {
      return (
        <div className="install-prompt border-b border-border px-4 py-3 sm:px-7" data-testid="install-take-over-notice">
          <div className="flex items-start gap-2">
            <InlineAlert tone={notice.overrodeCopyAnswer ? 'warning' : 'info'} className="flex-1">
              {notice.actor.includes('@') ? <Sensitive value={notice.actor} what="email address" /> : notice.actor}{' '}
              took over install <code className="font-mono"><Sensitive value={notice.shortId} what="install ID" /></code> (
              <time dateTime={notice.occurredAt} title={formatExact(notice.occurredAt)}>{formatRelative(notice.occurredAt)}</time>
              ), which also covered environments in your projects
              {notice.overrodeCopyAnswer
                ? ' and ended the earlier "No, this is a copy" answer. Changes to them no longer ask you to confirm first.'
                : '.'}{' '}
              Recorded in Activity.
            </InlineAlert>
            <Button
              type="button"
              variant="ghost"
              size="icon-sm"
              aria-label="Close"
              onClick={() => {
                setClosing(notice.event);
                void closeNotice(notice)
                  .then(next => { if (next) setInstall(next); else setClosing(null); })
                  .catch(() => setClosing(null));
              }}
            >
              <X aria-hidden="true" />
            </Button>
          </div>
        </div>
      );
    }
    // The Settings page carries the same question in its Install section.
    if (!install?.askTakeOver || pathname === '/settings') return null;

    return <InstallPromptPanel install={install} onChanged={setInstall} onDone={setDone} />;
  }
}

/** The question itself (only rendered when there is something to decide, so pages without it need no router). */
function InstallPromptPanel({ install, onChanged, onDone }: {
  install: InstallIdentitySummary;
  onChanged: (next: InstallIdentitySummary) => void;
  onDone: (message: string) => void;
}) {
  const router = useRouter();
  const total = candidateEnvironmentCount(install);
  return (
    <section
      aria-labelledby="install-prompt-title"
      className="install-prompt border-b border-warning/40 bg-warning/[0.07] px-4 py-4 sm:px-7"
      data-testid="install-prompt"
    >
      <div className="grid max-w-3xl gap-3">
        <h2 id="install-prompt-title" className="flex items-start gap-2 text-[15px] font-semibold leading-snug text-foreground">
          <DatabaseBackup size={17} className="mt-0.5 shrink-0 text-warning" aria-hidden="true" />
          {TAKE_OVER_QUESTION}
        </h2>
        <p className="text-[13px] leading-relaxed text-muted-foreground">
          {total === 1 ? 'One environment was' : `${total} environments were`} created by an earlier install and{' '}
          {total === 1 ? 'is' : 'are'} marked as copied until you decide. Until then, every change to {total === 1 ? 'it' : 'them'} asks you to confirm first.
        </p>
        <TakeOverCandidateList install={install} limit={4} />
        <InstallTakeOverChoice
          install={install}
          place="prompt"
          onChanged={(next, outcome) => {
            onChanged(next);
            if (outcome === 'taken_over') {
              onDone(total === 1
                ? 'This install manages that environment again. Recorded in Activity.'
                : `This install manages those ${total} environments again. Recorded in Activity.`);
            } else if (outcome === 'copy') {
              onDone('Kept as copied: every change to them asks you to confirm first. You can still take them over in Settings, under Install.');
            }
            router.refresh();
          }}
        />
      </div>
    </section>
  );
}
