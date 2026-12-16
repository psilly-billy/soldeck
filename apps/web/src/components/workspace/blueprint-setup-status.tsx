'use client';

/**
 * The database setup of each Blueprint launch in this environment that has not finished
 * (docs/blueprints.md): what happens next, in plain words, and "Try setup again" when it stopped,
 * waits after a failed try, or its follow-up change failed or was discarded. Reads
 * `GET /api/environments/{id}/blueprints/setup` again whenever the environment's changes move,
 * and every 15 seconds while a setup is still under way.
 */
import { useCallback, useEffect, useState } from 'react';
import { RotateCcw } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { errorMessage, fetchJson, sendWithOverrides } from '@/lib/api';
import type { BlueprintSetupStatus } from '../../../../../packages/core/src/blueprints';
import { InlineAlert } from './primitives';

const TITLES: Record<BlueprintSetupStatus['state'], string> = {
  waiting_for_launch: 'Database setup waits for the launch',
  pending: 'Setting up the database',
  retrying: 'Database setup will try again',
  held: 'Database setup waits for your decision',
  stopped: 'Database setup stopped',
  connecting: 'Connecting the service to its database',
  follow_up_stopped: 'Service not connected to its database',
  done: 'Database set up',
};

const UNDER_WAY: readonly BlueprintSetupStatus['state'][] = ['pending', 'retrying', 'connecting'];

/** The setups the page shows: every one that has not finished. */
export function shownSetups(setups: readonly BlueprintSetupStatus[]) {
  return setups.filter(setup => setup.state !== 'done');
}

export function BlueprintSetupStatusList({ environmentId, refreshKey, disconnected = false }: {
  environmentId: string;
  /** Changes when the environment's changes move: the list is read again. */
  refreshKey: string;
  disconnected?: boolean;
}) {
  const [setups, setSetups] = useState<BlueprintSetupStatus[]>([]);
  const [asking, setAsking] = useState<BlueprintSetupStatus | null>(null);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  const load = useCallback(async () => {
    try {
      const answer = await fetchJson<{ setups: BlueprintSetupStatus[] }>(
        `/api/environments/${encodeURIComponent(environmentId)}/blueprints/setup`);
      // An answer without the list (an older server, a proxy) shows nothing rather than breaking the tab.
      setSetups(Array.isArray(answer?.setups) ? answer.setups : []);
    } catch {
      // The rest of the page still works; the next change or poll reads it again.
    }
  }, [environmentId]);

  useEffect(() => { void load(); }, [load, refreshKey]);
  const underWay = setups.some(setup => UNDER_WAY.includes(setup.state));
  useEffect(() => {
    if (!underWay) return undefined;
    const timer = setInterval(() => void load(), 15_000);
    return () => clearInterval(timer);
  }, [load, underWay]);

  async function retry() {
    if (!asking || pending) return;
    setPending(true);
    setError('');
    try {
      const updated = await sendWithOverrides<BlueprintSetupStatus>(
        `/api/environments/${encodeURIComponent(environmentId)}/blueprints/setup`, { launchId: asking.launchId });
      setSetups(current => current.map(setup => setup.launchId === updated.launchId ? updated : setup));
      setAsking(null);
    } catch (failure) {
      setError(errorMessage(failure, 'Could not try the setup again. Try again.'));
    } finally {
      setPending(false);
    }
  }

  const shown = shownSetups(setups);
  if (!shown.length) return null;
  return (
    <div className="grid gap-2" data-testid="blueprint-setups">
      {shown.map(setup => (
        <InlineAlert key={setup.launchId}
          tone={setup.state === 'stopped' || setup.state === 'follow_up_stopped' ? 'danger' : setup.state === 'held' || setup.state === 'retrying' ? 'warning' : 'info'}
          title={`${TITLES[setup.state]}: ${setup.service}`}>
          <p>{setup.message}</p>
          {setup.canRetry && (
            <Button type="button" size="sm" variant="outline" className="mt-2" disabled={disconnected}
              title={disconnected ? 'Reconnect this GCP project from Projects first.' : undefined}
              onClick={() => { setError(''); setAsking(setup); }}>
              <RotateCcw className="size-3.5" aria-hidden="true" /> Try setup again
            </Button>
          )}
        </InlineAlert>
      ))}
      <Dialog open={asking !== null} onOpenChange={open => { if (!open && !pending) setAsking(null); }}>
        <DialogContent>
          {asking && (
            <>
              <DialogHeader>
                <DialogTitle>Try the database setup of {asking.service} again?</DialogTitle>
                <DialogDescription>
                  {asking.state === 'follow_up_stopped'
                    ? `Soldeck requests the change that connects ${asking.service} to ${asking.database} again, with the values already in its secrets`
                      + `${asking.imageWaiting ? ' and the launch\'s image, which deploys once the change is applied' : ''}. `
                      + 'Your approval of the launch covers it; it still waits if it would undo something changed outside Soldeck.'
                    : `Soldeck tries the setup now: it creates what is missing in ${asking.database}, sets the database user's password again, `
                      + `writes new values to the secrets it fills and connects ${asking.service}. Fix what stopped the last try first, `
                      + 'or it stops again.'}
                </DialogDescription>
              </DialogHeader>
              {error && <InlineAlert tone="danger">{error}</InlineAlert>}
              <DialogFooter>
                <Button type="button" variant="outline" disabled={pending} onClick={() => setAsking(null)}>Cancel</Button>
                <Button type="button" disabled={pending} onClick={() => void retry()}>
                  {pending ? 'Asking…' : 'Try setup again'}
                </Button>
              </DialogFooter>
            </>
          )}
        </DialogContent>
      </Dialog>
    </div>
  );
}
