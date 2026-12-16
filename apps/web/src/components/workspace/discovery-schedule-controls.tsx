'use client';

import { useCallback, useEffect, useState } from 'react';
import { Clock, LoaderCircle, Pause, Play } from 'lucide-react';
import type { DiscoverySchedule } from '@soldeck/core';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { errorMessage, fetchJson, isAbortError, sendJson } from '@/lib/api';
import { VERBS } from '@/lib/ui-labels';
import { formatScheduleInterval, SCHEDULE_INTERVAL_OPTIONS } from './drift-review-model';
import { InlineAlert, Panel, SectionHeader, StatusPill } from './primitives';
import { useWorkspace } from './workspace-context';

export function DiscoveryScheduleControls({ disconnected = false }: { disconnected?: boolean }) {
  const { target, notify } = useWorkspace();
  const [schedule, setSchedule] = useState<DiscoverySchedule | null>(null);
  const [intervalMinutes, setIntervalMinutes] = useState<number>(1440);
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');

  // Only Soldeck's own schedule changes here: never gated on a Google permission.
  const canMutate = !disconnected;

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    setError('');
    try {
      const data = await fetchJson<DiscoverySchedule>(
        `/api/cloud-targets/${encodeURIComponent(target.id)}/discovery-schedule`,
        { signal },
      );
      if (signal?.aborted) return;
      setSchedule(data);
      setIntervalMinutes(data.intervalMinutes);
    } catch (loadErr) {
      if (!signal?.aborted && !isAbortError(loadErr)) {
        setError(errorMessage(loadErr, 'Could not load sync schedule.'));
      }
    } finally {
      if (!signal?.aborted) setLoading(false);
    }
  }, [target.id]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  async function patchSchedule(payload: { enabled?: boolean; intervalMinutes?: number }, successTitle: string) {
    if (!canMutate || saving) return;
    setSaving(true);
    setError('');
    try {
      const updated = await sendJson<DiscoverySchedule>(
        `/api/cloud-targets/${encodeURIComponent(target.id)}/discovery-schedule`,
        payload,
        { method: 'PATCH' },
      );
      setSchedule(updated);
      setIntervalMinutes(updated.intervalMinutes);
      notify({
        tone: 'success',
        title: successTitle,
        description: updated.enabled
          ? `Runs ${formatScheduleInterval(updated.intervalMinutes).toLowerCase()}.`
          : 'The sync schedule is paused.',
      });
    } catch (saveErr) {
      setError(errorMessage(saveErr, 'Could not update sync schedule.'));
    } finally {
      setSaving(false);
    }
  }

  return (
    <section className="grid gap-3" aria-label="Sync schedule and outside-change checks">
      <SectionHeader
        title={VERBS.scheduledSync}
        description="Run recurring syncs on this project so changes detected outside Soldeck surface automatically in the Map tab."
      />
      <Panel className="grid gap-4 p-4">
        {loading ? (
          <div className="flex items-center gap-2 text-xs text-muted-foreground" aria-busy="true">
            <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
            Loading sync schedule…
          </div>
        ) : (
          <>
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex flex-wrap items-center gap-2 text-xs">
                <Clock className="size-4 text-muted-foreground" aria-hidden="true" />
                <StatusPill tone={schedule?.enabled ? 'success' : 'neutral'}>
                  {schedule?.enabled ? 'Enabled' : 'Paused'}
                </StatusPill>
                {schedule?.enabled && schedule.nextRunAt && (
                  <span className="text-muted-foreground">
                    Next sync <RelativeTime value={schedule.nextRunAt} />
                  </span>
                )}
                {!schedule?.enabled && schedule?.pausedAt && (
                  <span className="text-muted-foreground" data-testid="schedule-paused-at">
                    since <RelativeTime value={schedule.pausedAt} />
                    {schedule.pausedBy && schedule.pausedBy !== 'system'
                      ? <> (<Sensitive value={schedule.pausedBy} what="email address" />)</> : ''}
                  </span>
                )}
                <span className="text-muted-foreground">
                  · {schedule?.lastEnqueuedAt
                    ? <>Last scheduled sync <RelativeTime value={schedule.lastEnqueuedAt} /></>
                    : 'No scheduled sync has run yet'}
                </span>
              </div>

              <Button
                type="button"
                size="sm"
                variant="outline"
                disabled={!canMutate || saving || !schedule}
                onClick={() => void patchSchedule(
                  { enabled: !schedule?.enabled },
                  schedule?.enabled ? 'Sync schedule paused' : 'Sync schedule resumed',
                )}
              >
                {schedule?.enabled
                  ? <><Pause className="size-3.5" aria-hidden="true" />Pause schedule</>
                  : <><Play className="size-3.5" aria-hidden="true" />Enable schedule</>}
              </Button>
            </div>

            <div className="flex flex-wrap items-end gap-3">
              <label className="grid gap-1.5 text-xs font-medium text-foreground">
                Sync interval
                <NativeSelect
                  aria-label="Sync interval"
                  value={String(intervalMinutes)}
                  disabled={!canMutate || saving}
                  onChange={event => setIntervalMinutes(Number(event.target.value))}
                >
                  {SCHEDULE_INTERVAL_OPTIONS.map(option => (
                    <NativeSelectOption key={option.minutes} value={String(option.minutes)}>
                      {option.label}
                    </NativeSelectOption>
                  ))}
                </NativeSelect>
              </label>

              <Button
                type="button"
                size="sm"
                disabled={!canMutate || saving || !schedule || intervalMinutes === schedule.intervalMinutes}
                onClick={() => void patchSchedule({ intervalMinutes }, 'Sync interval updated')}
              >
                {saving ? 'Saving…' : 'Save interval'}
              </Button>
            </div>

            {!canMutate && (
              <p className="text-xs text-muted-foreground">
                Reconnect this project to change its sync schedule.
              </p>
            )}
          </>
        )}

        {error && <InlineAlert tone="danger">{error}</InlineAlert>}
      </Panel>
    </section>
  );
}
