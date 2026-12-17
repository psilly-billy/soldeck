'use client';

import { useEffect, useState } from 'react';
import Link from 'next/link';
import { fetchWhenFree } from '@/lib/change-queue';
import type { UpdateStatus } from '../../../../scripts/soldeck/update-check';
import { isActivePhase } from '../../../../scripts/soldeck/updater/phase-labels.mjs';

/** How often the sidebar chip asks `/api/update/status` (the server caches the GitHub check). */
export const UPDATE_NOTICE_POLL_INTERVAL_MS = 6 * 60 * 60 * 1000;
/**
 * When the first answer has no check yet, or an old one, the server has just started a look at GitHub
 * that it did not wait for: ask once more after this long, so the chip shows without a six-hour wait.
 */
export const UPDATE_NOTICE_RECHECK_MS = 5_000;
/** While an update is running, re-check frequently so the chip clears once the restart finishes. */
const ACTIVE_UPDATE_POLL_MS = 1_500;
const STALE_AFTER_MS = 24 * 60 * 60 * 1000;

/** No check that worked yet, or the last one is more than a day old. */
function waitingForCheck(status: UpdateStatus): boolean {
  if (!status.enabled) return false;
  const checked = status.checkedAt ? Date.parse(status.checkedAt) : Number.NaN;
  return Number.isNaN(checked) || Date.now() - checked >= STALE_AFTER_MS;
}

function isUpdateStatus(value: unknown): value is UpdateStatus {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Partial<UpdateStatus>;
  if (typeof candidate.enabled !== 'boolean') return false;
  if (typeof candidate.current !== 'string') return false;
  if (candidate.channel !== 'stable' && candidate.channel !== 'prerelease') return false;
  if (!candidate.canUpdate || typeof candidate.canUpdate !== 'object' || typeof candidate.canUpdate.ok !== 'boolean') {
    return false;
  }
  return true;
}

function hasActiveUpdate(value: unknown): boolean {
  if (!value || typeof value !== 'object') return false;
  const state = (value as { state?: unknown }).state;
  if (!state || typeof state !== 'object') return false;
  return isActivePhase((state as { phase?: unknown }).phase);
}

/**
 * Unobtrusive sidebar chip shown when an update is running ("Updating…") or a newer Soldeck
 * release is available. Hidden when update checks are disabled, up to date, or the status check fails.
 */
export function UpdateNotice() {
  const [latestVersion, setLatestVersion] = useState<string | null>(null);
  const [updating, setUpdating] = useState(false);

  useEffect(() => {
    const controller = new AbortController();
    let recheck: ReturnType<typeof setTimeout> | undefined;
    let activePoll: ReturnType<typeof setTimeout> | undefined;
    let first = true;
    let wasUpdating = false;

    const load = async () => {
      clearTimeout(activePoll);
      const isFirst = first;
      first = false;
      try {
        const response = await fetchWhenFree('/api/update/status', { cache: 'no-store', signal: controller.signal });
        if (controller.signal.aborted) return;
        if (!response.ok) {
          if (wasUpdating) {
            activePoll = setTimeout(() => void load(), ACTIVE_UPDATE_POLL_MS);
            return;
          }
          setLatestVersion(prev => (prev === null ? prev : null));
          setUpdating(false);
          return;
        }
        const body: unknown = await response.json().catch(() => null);
        if (controller.signal.aborted) return;
        const isUpdatingNow = hasActiveUpdate(body);
        wasUpdating = isUpdatingNow;
        setUpdating(prev => (prev === isUpdatingNow ? prev : isUpdatingNow));
        if (isUpdatingNow) {
          activePoll = setTimeout(() => void load(), ACTIVE_UPDATE_POLL_MS);
        }
        if (isFirst && isUpdateStatus(body) && waitingForCheck(body)) {
          recheck = setTimeout(() => void load(), UPDATE_NOTICE_RECHECK_MS);
        }
        const nextVersion = isUpdateStatus(body) && body.enabled && body.latest && typeof body.latest.version === 'string' && body.latest.version.trim()
          ? body.latest.version.trim()
          : null;
        setLatestVersion(prev => (prev === nextVersion ? prev : nextVersion));
      } catch {
        if (!controller.signal.aborted) {
          if (wasUpdating) {
            activePoll = setTimeout(() => void load(), ACTIVE_UPDATE_POLL_MS);
            return;
          }
          setLatestVersion(prev => (prev === null ? prev : null));
          setUpdating(false);
        }
      }
    };

    void load();
    const interval = setInterval(() => void load(), UPDATE_NOTICE_POLL_INTERVAL_MS);
    return () => {
      clearInterval(interval);
      clearTimeout(recheck);
      clearTimeout(activePoll);
      controller.abort();
    };
  }, []);

  if (updating) {
    return (
      <Link
        href="/settings#updates"
        data-testid="update-notice"
        title="Soldeck is updating"
        className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-primary/25 bg-primary/[0.08] px-2.5 py-1 text-[11px] font-medium leading-none text-primary transition-colors hover:bg-primary/[0.14]"
      >
        <span className="size-1.5 shrink-0 animate-pulse rounded-full bg-primary" aria-hidden="true" />
        <span className="truncate">Updating…</span>
      </Link>
    );
  }

  if (!latestVersion) return null;

  return (
    <Link
      href="/settings#updates"
      data-testid="update-notice"
      title={`Update available: ${latestVersion}`}
      className="inline-flex max-w-full items-center gap-1.5 rounded-full border border-primary/25 bg-primary/[0.08] px-2.5 py-1 text-[11px] font-medium leading-none text-primary transition-colors hover:bg-primary/[0.14]"
    >
      <span className="size-1.5 shrink-0 rounded-full bg-primary" aria-hidden="true" />
      <span className="truncate">Update available: {latestVersion}</span>
    </Link>
  );
}
