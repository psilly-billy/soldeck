'use client';

/**
 * "Turn on the APIs Soldeck needs", on the project card and in Settings → Connection, when the
 * connection check reported needed APIs off (neededApisOff in packages/core), or could not read
 * the list at all (the Service Usage API itself is off). The button runs the guided setup's own
 * APIs step (useSetupApis in first-time-setup-apis.tsx): one API at a time through the APIs tab's
 * request, the ones already on skipped, Service Usage first when the list cannot be read, Google's
 * terms step with a link for the signed-in account and a new try on return, APIs waiting for
 * billing, and Soldeck's own confirmation for the project. Nothing is turned on without the click,
 * and only what the sentence by the button named is asked (when Service Usage is off: it, then
 * whichever others the list shows off; the run stops if the list still cannot be read).
 *
 * This component owns the connection check that follows: it runs it when something was turned on
 * (or everything was on already), waits for Soldeck to start it, then calls `onChecked`. The
 * parent keeps it mounted while the check runs (the notes are empty then), so the run's lines and
 * outcome (billing, refusals, confirmation) stay; only the offer waits for a healthy project. A
 * run in progress is reported (`onActiveChange`) so the parent's own "Check again" waits for it.
 * After a run the button is offered again only when asking again can help (apisToAskAgain) or
 * the new check named something else. When Google did not say which APIs are on (not because
 * Service Usage is off), nothing is offered but checking again.
 *
 * Not offered when the account may not turn APIs on in the project (the reason is shown instead).
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { LoaderCircle, Power, RefreshCw } from 'lucide-react';
import { neededApisOff } from '../../../../packages/core/src/verification-notes';
import {
  ApiLines, ApisOutcome, TermsSteps, useReturnRetry, useSetupApis, type ApisRun, type TurnOnScope,
} from '@/components/first-time-setup-apis';
import { useProjectAccess } from '@/components/project-access';
import { Button } from '@/components/ui/button';
import {
  allApisOn, apisTermsWording, apisToAskAgain, CHECKING_APIS_TEXT, neededApisLine, NEEDED_APIS_UNREADABLE_TEXT, recheckAfterApis,
  TURN_ON_NEEDED_BUTTON,
} from '@/lib/first-time-setup';
import { startConnectionCheck } from '../app/cloud-targets';

export function TurnOnNeededApis({ cloudTargetId, project, notes, healthy, onChecked, onActiveChange }: {
  cloudTargetId: string;
  /** The project's name, for the reason sentence and the run. */
  project: string;
  /** The connection check's notes (`diagnostics`). */
  notes: readonly string[];
  /** The last check finished and reached the project: only then is anything offered. */
  healthy: boolean;
  /** The connection check was started again (Soldeck answered): read the project once more. */
  onChecked?: () => unknown;
  /** A run (or the check after it) is in progress: the parent's "Check again" waits. */
  onActiveChange?: (active: boolean) => void;
}) {
  const needed = useMemo(() => neededApisOff(notes), [notes]);
  const notesKey = notes.join('\n');
  const { access, loading, gate } = useProjectAccess({ cloudTargetId, project });
  const checked = useRef(onChecked);
  checked.current = onChecked;
  const mounted = useRef(true);
  useEffect(() => {
    mounted.current = true;
    return () => { mounted.current = false; };
  }, []);
  /** The notes the last run started from, and what it was asked to turn on (kept for the terms retry). */
  const startedFrom = useRef<string | null>(null);
  const scope = useRef<TurnOnScope>({});
  const [rechecking, setRechecking] = useState(false);

  /** Starts the connection check, waits for Soldeck to accept it, then reads the project again. */
  const recheck = useCallback(async () => {
    setRechecking(true);
    try {
      await startConnectionCheck(cloudTargetId).catch(() => {});
      await checked.current?.();
    } finally {
      if (mounted.current) setRechecking(false);
    }
  }, [cloudTargetId]);

  const { run, turnOn, busy, starting } = useSetupApis(useCallback((ended: ApisRun) => {
    if (ended.status === 'terms' || !recheckAfterApis(ended.results)) return;
    void recheck();
  }, [recheck]), { checkAfter: false });

  const again = useCallback(() => {
    void turnOn({ cloudTargetId, displayName: project }, scope.current);
  }, [turnOn, cloudTargetId, project]);
  const start = useCallback(() => {
    startedFrom.current = notesKey;
    // Only what the sentence named; with Service Usage off, it and then whichever others are off.
    scope.current = { only: needed && !needed.unknown ? needed.off : undefined, stopIfUnread: true };
    again();
  }, [again, needed, notesKey]);
  const { openedConsole, autoRetryLeft } = useReturnRetry(run?.status === 'terms', () => busy.current, again);

  const running = starting || run?.status === 'running';
  const active = running || rechecking;
  const activeChange = useRef(onActiveChange);
  activeChange.current = onActiveChange;
  useEffect(() => { activeChange.current?.(active); }, [active]);
  useEffect(() => () => activeChange.current?.(false), []);

  const turnable = needed && (needed.off.length > 0 || needed.unknown) ? needed : null;
  if (!run && !starting && (!needed || !healthy)) return null;
  // Done, and the check after it no longer reports anything off: nothing left to show (while it
  // runs, the lines stay).
  if (healthy && !rechecking && !needed && run?.status === 'done' && allApisOn(run.results)) return null;

  const denied = gate('serviceusage.services.enable');
  const knowsAccess = Boolean(access) || !loading;
  const terms = run?.status === 'terms' ? apisTermsWording(run.tosId) : null;
  // A newer check than the one the run started from names what is off now.
  const newNotes = healthy && startedFrom.current !== null && startedFrom.current !== notesKey;
  const worthAsking = !run || newNotes || (run.status === 'done' && apisToAskAgain(run.results));
  const offer = running || (healthy && !rechecking && Boolean(turnable) && knowsAccess && !terms && worthAsking);

  return (
    <div className="grid gap-2 text-[13px] text-foreground" data-testid="turn-on-needed-apis">
      {run && <ApiLines run={run} />}
      {run && terms && (
        <div className="grid gap-2 rounded-xl border border-border bg-muted/30 p-3" role="alert" data-testid="needed-apis-terms">
          <p className="font-medium">{terms.title}</p>
          <TermsSteps text={terms.text} href={run.termsUrl} autoRetryLeft={autoRetryLeft} onOpen={openedConsole} />
          <div>
            <Button type="button" size="sm" variant="outline" disabled={running} aria-busy={running || undefined} onClick={again}>
              {running && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
              {starting ? CHECKING_APIS_TEXT : <>I&apos;ve accepted them, continue</>}
            </Button>
          </div>
        </div>
      )}
      {run && run.status === 'done' && <ApisOutcome run={run} cloudTargetId={cloudTargetId} again={TURN_ON_NEEDED_BUTTON} />}
      {healthy && !run && needed?.unreadable && !turnable && (
        <div className="grid gap-1.5" data-testid="needed-apis-unreadable">
          <p className="text-xs text-muted-foreground">{NEEDED_APIS_UNREADABLE_TEXT}</p>
          <div>
            <Button type="button" size="sm" variant="outline" disabled={rechecking} aria-busy={rechecking || undefined} onClick={() => void recheck()}>
              <RefreshCw className="size-3.5" aria-hidden="true" />Check again
            </Button>
          </div>
        </div>
      )}
      {offer && !terms && (
        denied && access && !running ? (
          <p className="text-xs text-muted-foreground" data-testid="needed-apis-denied">
            {denied} Soldeck cannot turn them on for you there; someone with that permission can, in the project&apos;s APIs tab.
          </p>
        ) : (
          <div className="grid gap-1.5">
            {turnable && (!run || newNotes) && !running && (
              <p className="text-xs text-muted-foreground" data-testid="needed-apis-line">{neededApisLine(turnable)}</p>
            )}
            <div>
              <Button type="button" size="sm" variant="outline" disabled={running} aria-busy={running || undefined} onClick={start}>
                {running ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Power className="size-3.5" aria-hidden="true" />}
                {starting ? CHECKING_APIS_TEXT : running ? 'Turning on APIs…' : TURN_ON_NEEDED_BUTTON}
              </Button>
            </div>
          </div>
        )
      )}
    </div>
  );
}
