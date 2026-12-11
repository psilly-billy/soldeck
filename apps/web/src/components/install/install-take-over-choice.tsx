'use client';

import { useId, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { InstallIdentitySummary } from '@soldeck/core';
import { Sensitive } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { InlineAlert } from '@/components/workspace/primitives';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { formatExact, formatRelative } from '@/lib/time';

export const TAKE_OVER_QUESTION = 'This database was restored or copied. Is this install replacing the original?';
export const TAKE_OVER_YES = 'Yes, this install replaces the original';
export const TAKE_OVER_NO = 'No, this is a copy';
export const COPY_EXPLANATION = 'Every change to them from here then asks you to confirm first, because the original install may still change the same resources. You can still take them over later in Settings.';

const pluralEnvironments = (count: number) => (count === 1 ? '1 environment' : `${count} environments`);

export interface RecentInstallTakeOver {
  /** Names the take-over. Sent back to close the notice for this account. */
  event: string;
  actor: string;
  occurredAt: string;
  installId: string;
  shortId: string;
  overrodeCopyAnswer: boolean;
}

export type InstallSummaryWithNotice = InstallIdentitySummary & {
  recentTakeOver?: RecentInstallTakeOver | null;
};

/** The API's answer, or null when it is not an install summary (older server, test double). */
export function installSummary(value: unknown): InstallSummaryWithNotice | null {
  const body = value as Partial<InstallSummaryWithNotice> | null;
  if (!body || typeof body.installId !== 'string') return null;
  const rawNotice = body.recentTakeOver;
  const recentTakeOver: RecentInstallTakeOver | null = rawNotice && typeof rawNotice === 'object'
    && typeof rawNotice.event === 'string' && typeof rawNotice.actor === 'string'
    && typeof rawNotice.occurredAt === 'string' && typeof rawNotice.installId === 'string'
    ? {
      event: rawNotice.event,
      actor: rawNotice.actor,
      occurredAt: rawNotice.occurredAt,
      installId: rawNotice.installId,
      shortId: typeof rawNotice.shortId === 'string' ? rawNotice.shortId : rawNotice.installId.slice(0, 8),
      overrodeCopyAnswer: rawNotice.overrodeCopyAnswer === true,
    }
    : null;
  return {
    installId: body.installId,
    shortId: typeof body.shortId === 'string' ? body.shortId : body.installId.slice(0, 8),
    createdAt: typeof body.createdAt === 'string' ? body.createdAt : '',
    fingerprintKnown: body.fingerprintKnown !== false,
    history: Array.isArray(body.history) ? body.history : [],
    conflicts: Array.isArray(body.conflicts) ? body.conflicts : [],
    takeOverCandidates: Array.isArray(body.takeOverCandidates)
      ? body.takeOverCandidates.map(candidate => ({ ...candidate, environments: Array.isArray(candidate.environments) ? candidate.environments : [] }))
      : [],
    liveInstall: body.liveInstall ?? null,
    recordsCopyHolds: Array.isArray(body.recordsCopyHolds) ? body.recordsCopyHolds : [],
    copyAnswer: body.copyAnswer ?? null,
    askTakeOver: body.askTakeOver === true,
    ...(recentTakeOver ? { recentTakeOver } : {}),
  };
}

export function candidateEnvironmentCount(install: InstallIdentitySummary): number {
  return install.takeOverCandidates.reduce((sum, candidate) => sum + candidate.environmentCount, 0);
}

/** Every earlier install with its environments, by name. */
export function TakeOverCandidateList({ install, limit = 6 }: { install: InstallIdentitySummary; limit?: number }) {
  return (
    <ul className="grid gap-1.5" data-testid="take-over-candidates">
      {install.takeOverCandidates.map(candidate => {
        const shown = candidate.environments.slice(0, limit);
        const more = candidate.environments.length - shown.length;
        return (
          <li key={candidate.installId} className="min-w-0 break-words text-[13px] leading-relaxed">
            <span className="font-medium text-foreground">{pluralEnvironments(candidate.environmentCount)}</span>
            {' '}created by install <code className="font-mono text-foreground"><Sensitive value={candidate.shortId} what="install ID" /></code>:{' '}
            {shown.map((environment, index) => (
              <span key={environment.environmentId}>
                {index > 0 && ', '}
                <span className="text-foreground">{environment.environmentName}</span>
                <span className="text-muted-foreground"> in <Sensitive value={environment.projectId} what="project ID" kind="project-id" /></span>
              </span>
            ))}
            {more > 0 && <span className="text-muted-foreground">{`, and ${more} more`}</span>}
          </li>
        );
      })}
    </ul>
  );
}

/**
 * The user's choice after a restore or copy: "Yes, this install replaces the original" (one click)
 * or "No, this is a copy". When another install was seen recently, the one-click button is replaced
 * by typing the previous install id (the server refuses the one-click request then as well).
 */
export function InstallTakeOverChoice({ install, onChanged, place }: {
  install: InstallIdentitySummary;
  onChanged: (next: InstallIdentitySummary, outcome: 'taken_over' | 'copy' | 'ask_again') => void;
  /** `prompt`: the question at the top of every page; `settings`: the Install section. */
  place: 'prompt' | 'settings';
}) {
  const inputId = useId();
  const [pending, setPending] = useState<'yes' | 'no' | 'typed' | 'again' | null>(null);
  const [error, setError] = useState('');
  const [typed, setTyped] = useState('');
  const total = candidateEnvironmentCount(install);
  if (!install.takeOverCandidates.length) return null;

  async function send(kind: 'yes' | 'no' | 'typed' | 'again') {
    if (pending) return;
    setPending(kind);
    setError('');
    try {
      const next = kind === 'yes'
        ? await sendWithOverrides<unknown>('/api/install/take-over', {
          all: true, expectedInstallIds: install.takeOverCandidates.map(candidate => candidate.installId),
        })
        : kind === 'typed'
          ? await sendWithOverrides<unknown>('/api/install/take-over', { previousInstallId: typed })
          : await sendWithOverrides<unknown>('/api/install/copy-answer', { answer: kind === 'no' ? 'copy' : 'ask_again' });
      const summary = installSummary(next);
      if (summary) onChanged(summary, kind === 'no' ? 'copy' : kind === 'again' ? 'ask_again' : 'taken_over');
      setTyped('');
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'That did not work. Try again.'));
    } finally {
      setPending(null);
    }
  }

  const spinner = (kind: typeof pending) => pending === kind && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />;
  const live = install.liveInstall;

  return (
    <div className="grid gap-3" data-install-choice={place}>
      {live ? (
        <>
          <InlineAlert tone="warning" title="Another Soldeck install appears to be running">
            It was seen running on {live.environmentCount === 1 ? 'one of these environments' : `${live.environmentCount} of these environments`}{' '}
            <time dateTime={live.lastSeenAt} title={formatExact(live.lastSeenAt)} className="font-sans">{formatRelative(live.lastSeenAt).toLowerCase()}</time>{' '}
            (within the last {live.windowHours} hours: its lock, its install marker or its records in the state bucket were written then).
            Take over only if you are sure it has stopped for good.
          </InlineAlert>
          <form
            className="grid gap-1.5"
            onSubmit={event => { event.preventDefault(); if (typed.trim()) void send('typed'); }}
          >
            <label htmlFor={inputId} className="text-xs font-medium text-muted-foreground">
              <span>
                Type the previous install id (
                <span className="font-mono text-foreground">
                  {install.takeOverCandidates.map((candidate, index) => (
                    <span key={candidate.installId}>
                      {index > 0 && ' or '}
                      <Sensitive value={candidate.shortId} what="install ID" />
                    </span>
                  ))}
                </span>
                ) to confirm
              </span>
            </label>
            <div className="flex flex-wrap items-center gap-2">
              <Input id={inputId} value={typed} onChange={event => setTyped(event.target.value)} autoComplete="off"
                spellCheck={false} className="min-w-0 flex-1 basis-40 border-input bg-background font-mono md:text-[13px]" disabled={Boolean(pending)} />
              <Button type="submit" variant="destructive" disabled={Boolean(pending) || !typed.trim()}>
                {spinner('typed')}
                Take over
              </Button>
            </div>
          </form>
        </>
      ) : (
        <div className="grid gap-1.5">
          <div>
            <Button type="button" onClick={() => void send('yes')} disabled={Boolean(pending)}
              className="h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left">
              {spinner('yes')}
              {TAKE_OVER_YES}
            </Button>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">
            {total === 1 ? 'This install will manage this environment again.' : `This install will manage these ${total} environments again.`}{' '}
            Only do this if the original install is no longer running, because two installs managing the same cloud resources will undo
            each other&apos;s changes.
          </p>
        </div>
      )}

      {place === 'settings' && install.copyAnswer ? (
        <div className="grid gap-1.5">
          <p className="text-xs leading-relaxed text-muted-foreground">
            {install.copyAnswer.actor.includes('@')
              ? <Sensitive value={install.copyAnswer.actor} what="email address" />
              : install.copyAnswer.actor}{' '}
            answered &ldquo;{TAKE_OVER_NO}&rdquo; (
            <time dateTime={install.copyAnswer.answeredAt} title={formatExact(install.copyAnswer.answeredAt)}>
              {formatRelative(install.copyAnswer.answeredAt)}
            </time>
            ), so this question is not shown on every page. Changes to the environments ask you to confirm first until someone takes them over.
          </p>
          <div>
            <Button type="button" variant="outline" size="sm" onClick={() => void send('again')} disabled={Boolean(pending)}>
              {spinner('again')}
              Ask again on every page
            </Button>
          </div>
        </div>
      ) : !install.copyAnswer && (
        <div className="grid gap-1.5">
          <div>
            <Button type="button" variant="outline" onClick={() => void send('no')} disabled={Boolean(pending)}
              className="h-auto min-h-8 max-w-full whitespace-normal py-1.5 text-left">
              {spinner('no')}
              {TAKE_OVER_NO}
            </Button>
          </div>
          <p className="text-xs leading-relaxed text-muted-foreground">{COPY_EXPLANATION}</p>
        </div>
      )}

      {error && <InlineAlert title="Nothing changed">{error}</InlineAlert>}
    </div>
  );
}
