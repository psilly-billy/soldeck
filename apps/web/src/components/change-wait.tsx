'use client';

/**
 * "Waiting for <change> to finish in <project>." (round 20).
 *
 * `WaitingForChangeNotice` is the one way the sentence is shown: the running change is a link to
 * the place where it is shown, and the region is announced to screen readers (`role="status"`).
 *
 * `ChangeWaitHost` is mounted once in the root layout. `fetchWhenFree` (lib/change-queue.ts) opens
 * it whenever a request has to wait for another change in the same project, so no page shows a
 * bare spinner and call sites need no JSX of their own. The request is sent again by itself; the
 * user can stop waiting (the button, Escape or the close button), and leaving the page stops too.
 * Stopping changes nothing: the server had not started the action.
 */
import { useEffect, useRef, useState } from 'react';
import { usePathname } from 'next/navigation';
import { Loader2 } from 'lucide-react';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { setChangeWaitHost, type ChangeWaitSession } from '@/lib/change-queue';
import { waitingForChangeSentence, type WaitingForChangeBody } from '../../../../packages/core/src/waiting-for-change';

/** The sentence, with the running change as a link when it is known. */
export function WaitingForChangeNotice({ waiting, className }: { waiting: WaitingForChangeBody; className?: string }) {
  const project = waiting.projectName || 'this project';
  const change = waiting.waitingFor;
  return (
    <div role="status" aria-live="polite" className={`flex items-start gap-2 text-[13px] leading-relaxed ${className ?? ''}`}>
      <Loader2 size={15} className="mt-0.5 shrink-0 animate-spin text-muted-foreground motion-reduce:animate-none" aria-hidden="true" />
      <p className="min-w-0 [overflow-wrap:anywhere]">
        {change ? (
          <>
            Waiting for{' '}
            <a
              href={change.href}
              target="_blank"
              rel="noreferrer"
              className="font-medium underline underline-offset-2 hover:no-underline focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-ring rounded-sm"
            >
              {change.label}
              <span className="sr-only"> (opens in a new tab)</span>
            </a>{' '}
            to finish in {project}.
          </>
        ) : waitingForChangeSentence(null, project)}
      </p>
    </div>
  );
}

interface OpenWait {
  id: number;
  waiting: WaitingForChangeBody | null;
  stop: () => void;
}

export function ChangeWaitHost() {
  const [waits, setWaits] = useState<readonly OpenWait[]>([]);
  const waitsRef = useRef<readonly OpenWait[]>([]);
  const nextId = useRef(1);
  const stopRef = useRef<HTMLButtonElement>(null);
  const pathname = usePathname();

  function update(next: readonly OpenWait[]) {
    waitsRef.current = next;
    setWaits(next);
  }

  function stopAll() {
    for (const wait of waitsRef.current) wait.stop();
  }

  useEffect(() => {
    const unregister = setChangeWaitHost((): ChangeWaitSession => {
      const id = nextId.current++;
      let stop: () => void = () => undefined;
      const stopped = new Promise<void>(resolve => { stop = resolve; });
      update([...waitsRef.current, { id, waiting: null, stop }]);
      return {
        stopped,
        show(waiting) {
          update(waitsRef.current.map(wait => wait.id === id ? { ...wait, waiting } : wait));
        },
        close() {
          update(waitsRef.current.filter(wait => wait.id !== id));
        },
      };
    });
    return () => {
      unregister();
      stopAll();
    };
  }, []);

  // Leaving the page that asked stops the wait: an action never happens after its page is gone.
  const firstPath = useRef(pathname);
  useEffect(() => {
    if (firstPath.current === pathname) return;
    firstPath.current = pathname;
    stopAll();
  }, [pathname]);

  const shown = waits.filter((wait): wait is OpenWait & { waiting: WaitingForChangeBody } => wait.waiting !== null);

  return (
    <Dialog open={shown.length > 0} onOpenChange={open => { if (!open) stopAll(); }}>
      <DialogContent initialFocus={stopRef}>
        <DialogHeader>
          <DialogTitle>Waiting for another change</DialogTitle>
          <DialogDescription render={<div />}>
            <div className="grid gap-2">
              {shown.map(wait => <WaitingForChangeNotice key={wait.id} waiting={wait.waiting} />)}
              <p className="text-[13px] leading-relaxed text-muted-foreground">
                One change runs at a time in a project. Soldeck carries on by itself when it has finished. Nothing has been changed yet.
              </p>
            </div>
          </DialogDescription>
        </DialogHeader>
        <DialogFooter>
          <Button ref={stopRef} type="button" variant="outline" onClick={stopAll}>
            Stop waiting
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
