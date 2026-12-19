'use client';

import { RelativeTime } from '@/components/relative-time';
import { SensitiveProjectText } from '@/components/sensitive';
import { StatusPill } from '@/components/workspace/primitives';
import type { RecordsCopyStatus } from '@soldeck/db';

/** Problems that are not failures: nothing to fix, or a decision only the user can make. */
const INFORMATION = new Set(['no_bucket', 'fake_cloud', 'torn_down']);

/**
 * The environment page's "Records copy" line (docs/adr/0016-records-copy-in-project.md): when
 * Soldeck last saved this environment's records into its records bucket, or why it could not,
 * with the fix.
 */
export function RecordsCopyLineView({ status, projectId }: { status: RecordsCopyStatus; projectId?: string }) {
  const problem = status.problem;
  const tone = status.state === 'saved' ? 'success'
    : !problem ? 'neutral'
      : INFORMATION.has(problem.code) ? 'neutral'
        : problem.code === 'storage' ? 'danger' : 'warning';
  const label = status.state === 'saved' ? 'Saved' : status.state === 'not_yet' ? 'Not saved yet'
    : problem?.code === 'storage' ? 'Not saved' : problem?.code === 'no_bucket' ? 'Not yet'
      : problem && INFORMATION.has(problem.code) ? 'None' : 'Not written here';
  return (
    <section aria-label="Records copy" className="mt-4 flex min-w-0 flex-wrap items-start gap-x-3 gap-y-1 px-1 text-[13px] text-muted-foreground"
      data-records-copy-state={status.state}>
      <span className="font-medium text-foreground">Records copy:</span>
      <StatusPill tone={tone}>{label}</StatusPill>
      {status.writtenAt && (
        <span>
          {status.state === 'saved' ? 'saved ' : 'last saved '}
          <RelativeTime value={status.writtenAt} />
        </span>
      )}
      {status.state === 'saved' && status.location && <SensitiveProjectText text={status.location} projectId={projectId} className="break-all font-mono text-[12px]" />}
      {status.state === 'not_yet' && <span>Soldeck saves it within a minute while its worker runs.</span>}
      {problem && (
        <span className="basis-full">
          <SensitiveProjectText text={problem.message} projectId={projectId} />
          {problem.code === 'storage' && status.failures > 1 ? ` (${status.failures} attempts so far)` : ''}
        </span>
      )}
    </section>
  );
}
