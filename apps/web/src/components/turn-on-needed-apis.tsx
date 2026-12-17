'use client';

/**
 * "Turn on the APIs Soldeck needs", on the project card and in Settings → Connection, when the
 * connection check reported needed APIs off (neededApisOff in packages/core), or could not read
 * the list at all (the Service Usage API itself is off). The button runs the guided setup's own
 * APIs step (useSetupApis in first-time-setup-apis.tsx): one API at a time through the APIs tab's
 * request, the ones already on skipped, Service Usage first when the list cannot be read, Google's
 * terms step with a link for the signed-in account and a new try on return, APIs waiting for
 * billing, and Soldeck's own confirmation for the project. Then the connection check runs again,
 * so the notes above the button change. Nothing is turned on without the click.
 *
 * Not offered when the account may not turn APIs on in the project (the reason is shown instead).
 */
import { useCallback, useMemo, useRef } from 'react';
import { LoaderCircle, Power } from 'lucide-react';
import { neededApisOff } from '../../../../packages/core/src/verification-notes';
import {
  ApiLines, ApisOutcome, TermsSteps, useReturnRetry, useSetupApis, type ApisRun,
} from '@/components/first-time-setup-apis';
import { useProjectAccess } from '@/components/project-access';
import { Button } from '@/components/ui/button';
import { allApisOn, apisTermsWording, neededApisLine, TURN_ON_NEEDED_BUTTON } from '@/lib/first-time-setup';
import { startConnectionCheck } from '../app/cloud-targets';

export function TurnOnNeededApis({ cloudTargetId, project, notes, onChecked }: {
  cloudTargetId: string;
  /** The project's name, for the reason sentence and the run. */
  project: string;
  /** The connection check's notes (`diagnostics`). */
  notes: readonly string[];
  /** The connection check was started again: read the project once more. */
  onChecked?: () => void;
}) {
  const needed = useMemo(() => neededApisOff(notes), [notes]);
  const { access, loading, gate } = useProjectAccess({ cloudTargetId, project });
  const checked = useRef(onChecked);
  checked.current = onChecked;

  const { run, turnOn, busy } = useSetupApis(useCallback((ended: ApisRun) => {
    if (ended.status === 'terms') return;
    // useSetupApis checks again when it turned something on; otherwise the notes may be old: check anyway.
    const check = ended.results.some(result => result.state === 'turned_on')
      ? Promise.resolve()
      : startConnectionCheck(ended.cloudTargetId).catch(() => {});
    void check.then(() => checked.current?.());
  }, []));

  const start = useCallback(() => { void turnOn({ cloudTargetId, displayName: project }); }, [turnOn, cloudTargetId, project]);
  const { openedConsole, autoRetryLeft } = useReturnRetry(run?.status === 'terms', () => busy.current, start);

  if (!run && !needed) return null;
  // Done, and the check no longer reports anything off: nothing left to show.
  if (!needed && run?.status === 'done' && allApisOn(run.results)) return null;

  const denied = gate('serviceusage.services.enable');
  const knowsAccess = Boolean(access) || !loading;
  const running = run?.status === 'running';
  const terms = run?.status === 'terms' ? apisTermsWording(run.tosId) : null;

  return (
    <div className="grid gap-2 text-[13px] text-foreground" data-testid="turn-on-needed-apis">
      {run && <ApiLines run={run} />}
      {run && terms && (
        <div className="grid gap-2 rounded-xl border border-border bg-muted/30 p-3" role="alert" data-testid="needed-apis-terms">
          <p className="font-medium">{terms.title}</p>
          <TermsSteps text={terms.text} href={run.termsUrl} autoRetryLeft={autoRetryLeft} onOpen={openedConsole} />
          <div>
            <Button type="button" size="sm" variant="outline" onClick={start}>I&apos;ve accepted them, continue</Button>
          </div>
        </div>
      )}
      {run && run.status === 'done' && <ApisOutcome run={run} cloudTargetId={cloudTargetId} again={TURN_ON_NEEDED_BUTTON} />}
      {needed && knowsAccess && !terms && (
        denied && access ? (
          <p className="text-xs text-muted-foreground" data-testid="needed-apis-denied">
            {denied} Soldeck cannot turn these APIs on for you there; someone who may can turn them on in the project&apos;s APIs tab.
          </p>
        ) : (
          <div className="grid gap-1.5">
            {!run && <p className="text-xs text-muted-foreground" data-testid="needed-apis-line">{neededApisLine(needed)}</p>}
            <div>
              <Button type="button" size="sm" variant="outline" disabled={running} aria-busy={running || undefined} onClick={start}>
                {running ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Power className="size-3.5" aria-hidden="true" />}
                {running ? 'Turning on APIs…' : TURN_ON_NEEDED_BUTTON}
              </Button>
            </div>
          </div>
        )
      )}
    </div>
  );
}
