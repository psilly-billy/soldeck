// The lease an OpenTofu apply holds on its checkpoint while it runs, renewed by a heartbeat, so a second
// worker never applies the same plan at the same time.
import { type openApplyJournal, hasLiveExecutorLease } from '@soldeck/gcp/structural-apply-recovery';

export function leaseTimestamps(durationMs: number) {
  const now = Date.now();
  return {
    executorHeartbeatAt: new Date(now).toISOString(),
    executorLeaseExpiresAt: new Date(now + durationMs).toISOString(),
  };
}

export function startApplyExecutorHeartbeat(
  journal: Awaited<ReturnType<typeof openApplyJournal>>, runId: string, durationMs: number, intervalMs: number,
) {
  const controller = new AbortController();
  const renew = () => journal.write(checkpoint => {
    controller.signal.throwIfAborted();
    if (checkpoint?.runId !== runId || checkpoint.phase !== 'apply_started' || !hasLiveExecutorLease(checkpoint)) {
      throw new Error('The OpenTofu executor lease expired or the checkpoint changed.');
    }
    return { ...checkpoint, ...leaseTimestamps(durationMs) };
  });

  let stopped = false;
  let timer: ReturnType<typeof setTimeout>;
  let renewal: Promise<void> | undefined;
  const schedule = () => {
    timer = setTimeout(() => {
      renewal = renew().then(checkpoint => {
        if (!hasLiveExecutorLease(checkpoint)) throw new Error('The OpenTofu executor lease expired during renewal.');
        if (!stopped) schedule();
      }).catch(error => controller.abort(error));
    }, intervalMs);
    timer.unref();
  };
  schedule();

  return {
    signal: controller.signal,
    renew,
    async stop() {
      stopped = true;
      clearTimeout(timer);
      await renewal;
    },
  };
}
