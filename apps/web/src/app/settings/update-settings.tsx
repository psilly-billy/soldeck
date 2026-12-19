'use client';

import { useCallback, useEffect, useState } from 'react';
import { ArrowDownToLine, CircleCheck, ExternalLink, LoaderCircle, RefreshCw } from 'lucide-react';
import { RelativeTime } from '@/components/relative-time';
import { ReleaseNotes, safeHttpsUrl } from '@/components/release-notes';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { CodeBlock, InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';
import { errorMessage, fetchJson, sendJson } from '@/lib/api';
import { fetchWhenFree } from '@/lib/change-queue';
import { formatExact, parseTimestamp } from '@/lib/time';
import type { UpdateStatus } from '../../../../../scripts/soldeck/update-check';
import {
  PHASE_LABELS,
  PHASE_STEPS,
  isActivePhase,
  isCancellablePhase,
  isFinalPhase,
  type UpdatePhase,
  type UpdateState,
} from '../../../../../scripts/soldeck/updater/phase-labels.mjs';

const UPGRADING_GUIDE_PATH = 'docs/upgrading.md';
const UPGRADING_GUIDE_URL = 'https://github.com/psilly-billy/soldeck/blob/main/docs/upgrading.md';
const UPGRADING_ROLLBACK_URL = `${UPGRADING_GUIDE_URL}#if-something-goes-wrong-roll-back`;

/** How often Settings → Updates polls `/api/update/status` while an update is running. */
export const UPDATE_STATUS_POLL_INTERVAL_MS = 1_500;

const CHANNEL_LABEL: Record<UpdateStatus['channel'], string> = {
  stable: 'Stable',
  prerelease: 'Prerelease',
};

function formatReleaseDate(value: string): string | null {
  const date = parseTimestamp(value);
  if (!date) return null;
  return date.toLocaleDateString(undefined, { day: 'numeric', month: 'short', year: 'numeric' });
}

function stringList(value: unknown): string[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const items = value.filter((item): item is string => typeof item === 'string' && item.trim().length > 0);
  return items.length > 0 ? items : undefined;
}

function parseUpdateState(value: unknown): UpdateState | null {
  if (!value || typeof value !== 'object') return null;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.phase !== 'string' || !(candidate.phase in PHASE_LABELS)) return null;
  if (typeof candidate.id !== 'string' || typeof candidate.from !== 'string' || typeof candidate.to !== 'string') return null;
  const waitingFor = stringList(candidate.waitingFor);
  const repair = stringList(candidate.repair);
  return {
    id: candidate.id,
    phase: candidate.phase as UpdatePhase,
    from: candidate.from,
    to: candidate.to,
    startedAt: typeof candidate.startedAt === 'string' ? candidate.startedAt : '',
    updatedAt: typeof candidate.updatedAt === 'string' ? candidate.updatedAt : '',
    ...(typeof candidate.message === 'string' && candidate.message.trim() ? { message: candidate.message.trim() } : {}),
    ...(waitingFor ? { waitingFor } : {}),
    ...(typeof candidate.backupFile === 'string' && candidate.backupFile.trim() ? { backupFile: candidate.backupFile.trim() } : {}),
    ...(repair ? { repair } : {}),
    ...(typeof candidate.finishedAt === 'string' && candidate.finishedAt.trim() ? { finishedAt: candidate.finishedAt.trim() } : {}),
  };
}

function UpdateResultBanner({ state }: { state: UpdateState }) {
  const rollbackGuideLink = (
    <a
      href={UPGRADING_ROLLBACK_URL}
      target="_blank"
      rel="noopener noreferrer"
      className="inline-flex items-center gap-1 font-medium text-primary underline underline-offset-2 hover:text-primary/80"
    >
      {UPGRADING_GUIDE_PATH} — If something goes wrong
      <ExternalLink size={12} aria-hidden="true" />
    </a>
  );

  if (state.phase === 'done') {
    return (
      <div data-testid="update-result" data-update-phase={state.phase}>
        <InlineAlert tone="success" title={`Updated to ${state.to}`}>
          <p>{state.message ?? `Soldeck updated from ${state.from} to ${state.to}.`}</p>
        </InlineAlert>
      </div>
    );
  }

  if (state.phase === 'rolled_back') {
    return (
      <div data-testid="update-result" data-update-phase={state.phase}>
        <InlineAlert tone="warning" title={`The update did not finish; Soldeck is back on ${state.from}`}>
          <p>{state.message ?? 'Soldeck returned to the previous version.'}</p>
        </InlineAlert>
      </div>
    );
  }

  if (state.phase === 'failed_before_stop') {
    return (
      <div data-testid="update-result" data-update-phase={state.phase}>
        <InlineAlert tone="danger" title="Update did not start">
          <div className="grid gap-1">
            {state.message && <p>{state.message}</p>}
            <p className="text-xs text-muted-foreground">Nothing changed; Soldeck is still on {state.from}.</p>
          </div>
        </InlineAlert>
      </div>
    );
  }

  if (state.phase === 'failed_after_migration') {
    return (
      <div data-testid="update-result" data-update-phase={state.phase}>
        <InlineAlert tone="danger" title="Update failed after upgrading the database">
          <div className="grid gap-2">
            {state.message && <p>{state.message}</p>}
            {state.backupFile && (
              <p className="text-xs">
                Database backup: <code className="font-mono text-foreground">{state.backupFile}</code>
              </p>
            )}
            {state.repair && state.repair.length > 0 && (
              <div className="grid gap-1">
                <p className="text-xs font-medium text-foreground">Run these commands in the Soldeck folder:</p>
                <CodeBlock text={state.repair.join('\n')} label="Repair commands" />
              </div>
            )}
            <p className="text-xs">
              Full recovery steps: {rollbackGuideLink}
            </p>
          </div>
        </InlineAlert>
      </div>
    );
  }

  if (state.phase === 'needs_manual_repair') {
    return (
      <div data-testid="update-result" data-update-phase={state.phase}>
        <InlineAlert tone="danger" title="Update needs manual repair">
          <div className="grid gap-2">
            {state.message && <p>{state.message}</p>}
            {state.backupFile && (
              <p className="text-xs">
                Database backup: <code className="font-mono text-foreground">{state.backupFile}</code>
              </p>
            )}
            {state.repair && state.repair.length > 0 && (
              <div className="grid gap-1">
                <p className="text-xs font-medium text-foreground">Run these commands in the Soldeck folder:</p>
                <CodeBlock text={state.repair.join('\n')} label="Repair commands" />
              </div>
            )}
            <p className="text-xs">
              Recovery guide: {rollbackGuideLink}
            </p>
          </div>
        </InlineAlert>
      </div>
    );
  }

  return (
    <div data-testid="update-result" data-update-phase={state.phase}>
      <InlineAlert tone="info" title="Update cancelled">
        <p>{state.message ?? `Nothing changed; Soldeck is still on ${state.from}.`}</p>
      </InlineAlert>
    </div>
  );
}

/**
 * Settings → Updates: installed version, update channel, latest release with safe release notes,
 * in-app update button with confirmation and live progress, manual check, and manual upgrade guide.
 */
export function UpdateSettings() {
  const [status, setStatus] = useState<UpdateStatus | null>(null);
  const [loading, setLoading] = useState(true);
  const [checking, setChecking] = useState(false);
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [starting, setStarting] = useState(false);
  const [applyError, setApplyError] = useState('');
  const [cancelling, setCancelling] = useState(false);
  const [reconnecting, setReconnecting] = useState(false);
  const [requestError, setRequestError] = useState('');

  const load = useCallback(async () => {
    setLoading(true);
    setRequestError('');
    try {
      const next = await fetchJson<UpdateStatus>('/api/update/status');
      setStatus(next);
    } catch (err) {
      setRequestError(errorMessage(err, 'Could not load update status. Try again.'));
    } finally {
      setLoading(false);
    }
  }, []);

  useEffect(() => {
    void load();
  }, [load]);

  const updateState = parseUpdateState(status?.state);
  const activeUpdate = updateState !== null && isActivePhase(updateState.phase);
  const finalUpdate = updateState !== null && isFinalPhase(updateState.phase);
  const canCancel = updateState !== null && isCancellablePhase(updateState.phase);

  useEffect(() => {
    if (!activeUpdate) {
      setReconnecting(false);
      return;
    }
    const controller = new AbortController();
    let timer: ReturnType<typeof setTimeout> | undefined;

    const poll = async () => {
      try {
        const response = await fetchWhenFree('/api/update/status', {
          cache: 'no-store',
          signal: controller.signal,
        });
        if (controller.signal.aborted) return;
        if (!response.ok) {
          setReconnecting(true);
          timer = setTimeout(() => void poll(), UPDATE_STATUS_POLL_INTERVAL_MS);
          return;
        }
        const next: unknown = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        if (next && typeof next === 'object') {
          setReconnecting(false);
          setStatus(next as UpdateStatus);
          const nextState = parseUpdateState((next as UpdateStatus).state);
          if (nextState && isActivePhase(nextState.phase)) {
            timer = setTimeout(() => void poll(), UPDATE_STATUS_POLL_INTERVAL_MS);
          } else if (nextState && isFinalPhase(nextState.phase)) {
            // The update this page watched has ended: load the page again, so the sidebar and every part of the page
            // come from the version that runs now. The result stays on the page (the status keeps it for a day).
            window.location.reload();
          }
          return;
        }
        setReconnecting(true);
      } catch {
        if (controller.signal.aborted) return;
        setReconnecting(true);
      }
      timer = setTimeout(() => void poll(), UPDATE_STATUS_POLL_INTERVAL_MS);
    };

    timer = setTimeout(() => void poll(), UPDATE_STATUS_POLL_INTERVAL_MS);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [activeUpdate]);

  async function checkNow() {
    if (checking || activeUpdate) return;
    setChecking(true);
    setRequestError('');
    try {
      const next = await sendJson<UpdateStatus>('/api/update/check', {});
      setStatus(next);
    } catch (err) {
      setRequestError(errorMessage(err, 'Could not check for updates. Try again.'));
    } finally {
      setChecking(false);
    }
  }

  async function startUpdate() {
    if (!latest || starting || activeUpdate) return;
    setStarting(true);
    setApplyError('');
    setRequestError('');
    try {
      const result = await sendJson<{ state?: unknown }>('/api/update/apply', { version: latest.version });
      const nextState = parseUpdateState(result.state);
      setConfirmOpen(false);
      if (nextState) {
        setStatus(prev => (prev ? { ...prev, state: nextState } : prev));
      } else {
        await load();
      }
    } catch (err) {
      setApplyError(errorMessage(err, 'Could not start the update. Try again.'));
    } finally {
      setStarting(false);
    }
  }

  async function cancelUpdate() {
    if (cancelling || !canCancel) return;
    setCancelling(true);
    setRequestError('');
    try {
      const result = await sendJson<{ state?: unknown }>('/api/update/cancel', {});
      const nextState = parseUpdateState(result.state);
      if (nextState) {
        setStatus(prev => (prev ? { ...prev, state: nextState } : prev));
      } else {
        await load();
      }
    } catch (err) {
      setRequestError(errorMessage(err, 'Could not cancel the update.'));
    } finally {
      setCancelling(false);
    }
  }

  const latest = status?.enabled ? status.latest : undefined;
  const releaseUrl = latest ? safeHttpsUrl(latest.url) : null;
  const publishedDate = latest ? formatReleaseDate(latest.publishedAt) : null;
  const currentStepIndex = updateState ? PHASE_STEPS.findIndex(step => step.phases.includes(updateState.phase)) : -1;

  return (
    <Panel className="grid gap-4 p-4 sm:p-5" data-testid="update-settings">
      {loading && !status && (
        <p className="text-xs text-muted-foreground" role="status">Loading update status…</p>
      )}

      {status && (
        <>
          <div className="flex flex-wrap items-start justify-between gap-3">
            <dl className="flex flex-wrap gap-x-6 gap-y-2 text-sm">
              <div className="grid gap-0.5">
                <dt className="text-xs text-muted-foreground">Installed version</dt>
                <dd className="font-mono text-sm font-medium text-foreground" data-testid="installed-version">
                  {status.current}
                </dd>
              </div>
              <div className="grid gap-0.5">
                <dt className="text-xs text-muted-foreground">Release channel</dt>
                <dd className="text-sm font-medium text-foreground" data-testid="update-channel">
                  {CHANNEL_LABEL[status.channel]}
                </dd>
              </div>
              {status.enabled && (
                <div className="grid gap-0.5">
                  <dt className="text-xs text-muted-foreground">Last checked</dt>
                  <dd className="text-xs text-foreground" data-testid="last-checked">
                    {status.checkedAt ? <RelativeTime value={status.checkedAt} /> : 'Not checked yet'}
                  </dd>
                </div>
              )}
            </dl>
            <Button
              type="button"
              variant="outline"
              size="sm"
              disabled={checking || !status.enabled || activeUpdate}
              onClick={() => void checkNow()}
            >
              <RefreshCw size={13} className={checking ? 'animate-spin' : undefined} aria-hidden="true" />
              {checking ? 'Checking…' : 'Check now'}
            </Button>
          </div>

          {activeUpdate && updateState && (
            <div
              className="grid gap-3 rounded-xl border border-primary/25 bg-primary/[0.04] p-3.5"
              data-testid="update-progress"
              role="status"
              aria-live="polite"
            >
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill tone={updateState.phase === 'rolling_back' ? 'warning' : 'progress'}>
                    {updateState.phase === 'rolling_back' ? 'Rolling back' : 'Updating'}
                  </StatusPill>
                  <span className="font-mono text-xs font-medium text-foreground" data-testid="update-versions">
                    {updateState.from} → {updateState.to}
                  </span>
                </div>
                {canCancel && (
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={cancelling}
                    onClick={() => void cancelUpdate()}
                  >
                    {cancelling ? 'Cancelling…' : 'Cancel'}
                  </Button>
                )}
              </div>

              <div className="grid gap-1">
                <p className="text-sm font-medium text-foreground" data-testid="update-phase-label">
                  {PHASE_LABELS[updateState.phase]}
                </p>
                {updateState.message && (
                  <p className="text-xs leading-relaxed text-muted-foreground" data-testid="update-phase-message">
                    {updateState.message}
                  </p>
                )}
                {reconnecting && (
                  <p className="text-xs text-muted-foreground" data-testid="update-reconnecting">
                    Waiting for Soldeck to come back online…
                  </p>
                )}
              </div>

              {updateState.phase === 'waiting_for_work' && updateState.waitingFor && updateState.waitingFor.length > 0 && (
                <div className="grid gap-1.5 rounded-lg border border-border bg-card/80 p-2.5 text-xs" data-testid="update-waiting-for">
                  <p className="font-medium text-foreground">Waiting for Google Cloud work to finish:</p>
                  <ul className="grid list-disc gap-1 pl-4 text-muted-foreground">
                    {updateState.waitingFor.map((label, index) => (
                      <li key={`${label}-${index}`}>{label}</li>
                    ))}
                  </ul>
                </div>
              )}

              {updateState.phase === 'rolling_back' ? (
                <p className="text-xs text-warning">
                  Returning to {updateState.from}. Soldeck will restart on the previous version when this finishes.
                </p>
              ) : (
                <ol className="grid gap-1.5 text-xs" data-testid="update-steps">
                  {PHASE_STEPS.map((step, index) => {
                    const isDone = currentStepIndex !== -1 && index < currentStepIndex;
                    const isCurrent = index === currentStepIndex;
                    return (
                      <li
                        key={step.id}
                        aria-current={isCurrent ? 'step' : undefined}
                        className="flex items-center gap-2"
                      >
                        {isDone ? (
                          <CircleCheck size={14} className="shrink-0 text-success" aria-hidden="true" />
                        ) : isCurrent ? (
                          <LoaderCircle size={14} className="shrink-0 animate-spin text-primary" aria-hidden="true" />
                        ) : (
                          <span className="inline-block size-3.5 shrink-0 rounded-full border border-border" aria-hidden="true" />
                        )}
                        <span className={isCurrent ? 'font-medium text-foreground' : isDone ? 'text-foreground' : 'text-muted-foreground'}>
                          {step.label}
                        </span>
                      </li>
                    );
                  })}
                </ol>
              )}
            </div>
          )}

          {finalUpdate && updateState && <UpdateResultBanner state={updateState} />}

          {!status.enabled ? (
            <InlineAlert tone="info" title="Update checks are turned off">
              <p>
                <code className="font-mono">SOLDECK_UPDATE_CHECK=off</code> is set, so Soldeck does not contact GitHub to
                check for newer releases. Remove that setting from <code className="font-mono">.env</code> and restart
                Soldeck to turn checks back on.
              </p>
            </InlineAlert>
          ) : latest ? (
            <div className="grid gap-3 rounded-xl border border-primary/25 bg-primary/[0.04] p-3.5" data-testid="latest-release">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex flex-wrap items-center gap-2">
                  <StatusPill tone="progress">Update available</StatusPill>
                  <span className="font-mono text-sm font-semibold text-foreground">{latest.version}</span>
                  {publishedDate && (
                    <time
                      dateTime={latest.publishedAt}
                      title={formatExact(latest.publishedAt)}
                      className="font-sans text-xs text-muted-foreground"
                    >
                      Released {publishedDate}
                    </time>
                  )}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  {releaseUrl && (
                    <a
                      href={releaseUrl}
                      target="_blank"
                      rel="noopener noreferrer"
                      className="inline-flex items-center gap-1 text-xs font-medium text-primary underline underline-offset-2 hover:text-primary/80"
                    >
                      View release on GitHub
                      <ExternalLink size={12} aria-hidden="true" />
                    </a>
                  )}
                  <Button
                    type="button"
                    size="sm"
                    disabled={!status.canUpdate.ok || activeUpdate || starting}
                    onClick={() => {
                      setApplyError('');
                      setConfirmOpen(true);
                    }}
                  >
                    <ArrowDownToLine size={13} aria-hidden="true" />
                    Update to {latest.version}
                  </Button>
                </div>
              </div>
              <ReleaseNotes notes={latest.notes} releaseUrl={latest.url} />
            </div>
          ) : (
            <p className="text-sm text-foreground" data-testid="up-to-date">
              {/* "Latest" only after a check that worked: without one, nothing is known yet. */}
              {!status.checkedAt
                ? status.error ? 'Could not check for updates yet.' : 'Not checked yet.'
                : "You're on the latest version."}
            </p>
          )}

          {status.enabled && status.throttled && (
            <p className="text-xs text-muted-foreground" role="status" data-testid="check-throttled">
              Checked a moment ago. Soldeck asks GitHub at most once a minute.
            </p>
          )}

          {status.enabled && status.error && (
            <InlineAlert tone="warning">{status.error}</InlineAlert>
          )}

          {!status.canUpdate.ok && status.canUpdate.reason && (
            <p className="text-xs leading-relaxed text-muted-foreground" data-testid="can-update-reason">
              {status.canUpdate.reason}
            </p>
          )}
        </>
      )}

      {requestError && <InlineAlert tone="danger">{requestError}</InlineAlert>}

      <div className="grid gap-1.5 border-t border-border pt-3 text-xs leading-relaxed text-muted-foreground">
        <p>
          To update by hand, follow <code className="font-mono">{UPGRADING_GUIDE_PATH}</code> in the Soldeck folder (or{' '}
          <a
            href={UPGRADING_GUIDE_URL}
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-primary underline underline-offset-2 hover:text-primary/80"
          >
            read the upgrade guide on GitHub
          </a>
          ).
        </p>
        {status?.enabled !== false && (
          <p>
            To turn off update checks, add <code className="font-mono">SOLDECK_UPDATE_CHECK=off</code> to{' '}
            <code className="font-mono">.env</code> in the Soldeck folder and restart Soldeck.
          </p>
        )}
      </div>

      {latest && status && (
        <Dialog open={confirmOpen} onOpenChange={next => { if (!next && !starting) setConfirmOpen(false); }}>
          <DialogContent className="max-w-lg">
            <DialogHeader>
              <DialogTitle>Update Soldeck to {latest.version}?</DialogTitle>
              <DialogDescription>
                This copy is currently on {status.current}. Here is what happens next:
              </DialogDescription>
            </DialogHeader>
            <ul className="grid list-disc gap-1.5 pl-4 text-xs leading-relaxed text-foreground/90">
              <li>It waits for any running Google Cloud change to finish before stopping.</li>
              <li>Once stopped, Soldeck backs up its database before it changes anything.</li>
              <li>Soldeck is unavailable for a few minutes while it installs and restarts.</li>
              <li>Your Google Cloud resources are not touched.</li>
              <li>
                If something fails before the database upgrade, it goes back to{' '}
                <code className="font-mono">{status.current}</code> by itself.
              </li>
            </ul>
            {applyError && <InlineAlert tone="danger">{applyError}</InlineAlert>}
            <DialogFooter>
              <Button
                type="button"
                variant="outline"
                disabled={starting}
                onClick={() => setConfirmOpen(false)}
              >
                Cancel
              </Button>
              <Button
                type="button"
                disabled={starting}
                onClick={() => void startUpdate()}
              >
                {starting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                {starting ? 'Starting update…' : `Start update to ${latest.version}`}
              </Button>
            </DialogFooter>
          </DialogContent>
        </Dialog>
      )}
    </Panel>
  );
}
