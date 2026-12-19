'use client';

import { useCallback, useEffect, useState } from 'react';
import { ArrowRightLeft, Database, LoaderCircle } from 'lucide-react';
import type { CloudTargetStateLocation } from '@soldeck/core';
import { useProjectAccess } from '@/components/project-access';
import { Sensitive, SensitiveProjectText } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { GatedButton } from '@/components/ui/gated-button';
import { errorMessage, fetchJson, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { newIamRequestId } from './iam-model';
import { InlineAlert, Panel } from './primitives';

const ACTIVE_MOVE = new Set(['awaiting_confirmation', 'queued', 'running']);
const POLL_MS = 3_000;

export const ORIGINALS_KEPT_NOTE =
  'Soldeck copies the files and keeps the originals in the shared bucket. It never deletes or changes them.';

/**
 * "In this project: gs://…", "Shared legacy bucket gs://…", or "Not used yet": Soldeck learns the
 * bucket with the first change it applies (it may already exist), so it never says there is none.
 */
export function stateLocationText(location: Pick<CloudTargetStateLocation, 'bucket' | 'source'>): string {
  if (!location.bucket) return 'Not used yet';
  return location.source === 'project'
    ? `In this project: gs://${location.bucket}`
    : `Shared legacy bucket gs://${location.bucket}`;
}

/**
 * Where this project's OpenTofu state, locks and saved plans are kept (shown as "Soldeck's records
 * bucket"), with "Move records to this project" for projects still on the shared legacy bucket.
 * The move creates a bucket in the project as the signed-in Google account, so it needs
 * `storage.buckets.create` there.
 */
export function StateLocationPanel({
  targetId,
  projectId,
  disconnected,
}: {
  targetId: string;
  projectId: string;
  disconnected: boolean;
}) {
  const { gate } = useProjectAccess();
  const [location, setLocation] = useState<CloudTargetStateLocation | null>(null);
  const [loadError, setLoadError] = useState('');
  const [confirmOpen, setConfirmOpen] = useState(false);
  const [moveRequestId, setMoveRequestId] = useState('');
  const [moving, setMoving] = useState(false);
  const [moveError, setMoveError] = useState('');

  const url = `/api/cloud-targets/${encodeURIComponent(targetId)}/state-location`;
  const load = useCallback(async () => {
    try {
      setLocation(await fetchJson<CloudTargetStateLocation>(url));
      setLoadError('');
    } catch (failure) {
      setLoadError(errorMessage(failure, 'Could not load where Soldeck keeps its records for this project.'));
    }
  }, [url]);

  useEffect(() => { void load(); }, [load]);

  const moveActive = Boolean(location?.move && ACTIVE_MOVE.has(location.move.status));
  useEffect(() => {
    if (!moveActive) return;
    const timer = setInterval(() => void load(), POLL_MS);
    return () => clearInterval(timer);
  }, [load, moveActive]);

  const moveReason = disconnected ? 'Reconnect this project first.' : gate('storage.buckets.create');

  async function startMove() {
    if (moving) return;
    setMoving(true);
    setMoveError('');
    try {
      setLocation(await sendWithOverrides<CloudTargetStateLocation>(`${url}/move`, { requestId: moveRequestId }));
      setConfirmOpen(false);
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setMoveError(errorMessage(failure, 'Could not start the move. Try again.'));
    } finally {
      setMoving(false);
    }
  }

  return (
    <Panel className="overflow-hidden">
      <div className="grid gap-3 p-4">
        <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-3">
          <div className="min-w-0 flex-1 basis-64">
            <p className="flex items-center gap-1.5 text-[13px] font-medium text-foreground">
              <Database className="size-3.5 text-muted-foreground" aria-hidden="true" />
              Soldeck&apos;s records bucket
            </p>
            <p className="mt-1 text-xs text-muted-foreground">
              The storage bucket where Soldeck keeps its records of this project&apos;s resources and the change previews waiting for approval.
            </p>
            {location && (
              <p className="mt-2 break-all font-mono text-xs text-foreground"><SensitiveProjectText text={stateLocationText(location)} projectId={projectId} /></p>
            )}
            {location?.source === 'legacy' && (
              <p className="mt-1 text-xs text-muted-foreground">
                This project still uses the shared bucket set by SOLDECK_STATE_BUCKET. Move its records into a private
                bucket inside <Sensitive value={projectId} what="project ID" kind="project-id" />. {ORIGINALS_KEPT_NOTE}
              </p>
            )}
            {location?.source === 'project' && location.previousBucket && (
              <p className="mt-1 text-xs text-muted-foreground">
                Moved from gs://{location.previousBucket}. The originals there were kept and never deleted.
              </p>
            )}
            {location && !location.bucket && (
              <p className="mt-1 text-xs text-muted-foreground">
                {plainMessage(location.error?.message)
                  ?? "The first time a change needs it, Soldeck uses this project's records bucket, or creates a private one inside this project as your Google account if there is none."}
              </p>
            )}
          </div>
          {location?.source === 'legacy' && (
            <GatedButton
              type="button"
              size="sm"
              variant="outline"
              reason={moveReason ?? (moveActive ? 'Soldeck is moving its records now.' : null)}
              disabled={moveActive}
              aria-busy={moveActive || undefined}
              onClick={() => { setMoveRequestId(newIamRequestId()); setMoveError(''); setConfirmOpen(true); }}
            >
              {moveActive
                ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                : <ArrowRightLeft className="size-3.5" aria-hidden="true" />}
              {moveActive ? 'Moving records…' : 'Move records to this project'}
            </GatedButton>
          )}
        </div>

        {moveActive && (
          <InlineAlert tone="info" title="Moving records">
            Soldeck is copying and checking each file. Changes, deploys and operations in this project wait until it finishes.
          </InlineAlert>
        )}
        {!moveActive && location?.move?.status === 'failed' && location.source === 'legacy' && (
          <InlineAlert tone="warning" title="The last move did not finish">
            {location.move.errorMessage ?? 'Soldeck still uses the shared bucket. Nothing in it was changed or deleted.'}
          </InlineAlert>
        )}
        {loadError && <InlineAlert>{loadError}</InlineAlert>}
      </div>

      <Dialog open={confirmOpen} onOpenChange={next => { if (!moving) setConfirmOpen(next); }}>
        <DialogContent className="max-w-lg">
          <DialogHeader>
            <DialogTitle>Move records to this project</DialogTitle>
            <DialogDescription>
              Copies Soldeck&apos;s records for this project, and any change previews waiting for approval, from the shared bucket into a private bucket inside{' '}
              <code className="font-mono text-foreground"><Sensitive value={projectId} what="project ID" kind="project-id" /></code>.
            </DialogDescription>
          </DialogHeader>
          <ul className="grid list-disc gap-1.5 pl-4 text-xs text-muted-foreground">
            <li>Each copy is checked (size and checksums) before Soldeck switches to the new bucket. If anything does not match, nothing is switched.</li>
            <li>{ORIGINALS_KEPT_NOTE}</li>
            <li>Change previews made before the move can&apos;t be applied afterwards. Start those changes again.</li>
            <li>Nothing else can run in this project&apos;s environments while the records move.</li>
          </ul>
          {moveError && <InlineAlert title="Move not started">{moveError}</InlineAlert>}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={moving} onClick={() => setConfirmOpen(false)}>Cancel</Button>
            <Button type="button" disabled={moving || !moveRequestId} onClick={() => void startMove()}>
              {moving && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
              Move records
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </Panel>
  );
}
