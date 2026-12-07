'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { LoaderCircle, Square } from 'lucide-react';
import type { JobDetail, JobExecution, JobMutationResult } from '@soldeck/core';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { InlineAlert } from '@/components/workspace/primitives';
import { JobApiError, jobPostJson } from './job-api';
import { buildJobConfirmation, isJobConfirmationComplete, JobConfirmationFields } from './job-confirmations';
import { isOverrideCancelled } from '@/lib/api';

export function JobCancelDialog({
  execution,
  onOpenChange,
  detail,
  onAccepted,
  onUnknownSubmission,
}: {
  execution: JobExecution | null;
  onOpenChange: (open: boolean) => void;
  detail: JobDetail;
  onAccepted: (correlationId: string, executionName: string) => void;
  onUnknownSubmission: (correlationId: string | null, message: string) => void;
}) {
  const [externalWriteConfirmed, setExternalWriteConfirmed] = useState(false);
  const [protectedInputs, setProtectedInputs] = useState<Record<string, string>>({});
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  useEffect(() => {
    setExternalWriteConfirmed(false);
    setProtectedInputs({});
    setError('');
  }, [execution]);

  const confirmed = isJobConfirmationComplete(detail, externalWriteConfirmed, protectedInputs);
  const canSubmit =
    !submitting &&
    execution !== null &&
    execution.status === 'running' &&
    Boolean(execution.uid) &&
    confirmed;

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit || !execution || !execution.uid) return;
    setSubmitting(true);
    setError('');
    try {
      const result = await jobPostJson<JobMutationResult>(
        `/api/jobs/${encodeURIComponent(detail.origin)}/${encodeURIComponent(detail.resourceId)}/executions/${encodeURIComponent(execution.name)}/cancel`,
        {
          expectedExecutionUid: execution.uid,
          ...buildJobConfirmation(detail, externalWriteConfirmed, protectedInputs),
        },
      );
      if ('submission' in result) {
        onAccepted(result.correlationId, execution.name);
      }
      onOpenChange(false);
    } catch (err) {
      if (isOverrideCancelled(err)) return;
      if (err instanceof JobApiError && err.code === 'submission_unknown') {
        onUnknownSubmission(err.correlationId, err.message);
        onOpenChange(false);
      } else {
        setError(err instanceof Error ? err.message : 'Could not cancel execution.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={execution !== null} onOpenChange={next => { if (!submitting) onOpenChange(next); }}>
      <DialogContent className="max-w-md">
        {execution && (
          <form onSubmit={event => void handleSubmit(event)} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Cancel execution <span className="font-mono">{execution.name}</span></DialogTitle>
              <DialogDescription>
                Requests Cloud Run to stop running tasks for this execution. Already completed tasks remain unaffected.
              </DialogDescription>
            </DialogHeader>

            <JobConfirmationFields
              detail={detail}
              actionLabel="cancel a running execution"
              externalWriteConfirmed={externalWriteConfirmed}
              onExternalWriteChange={setExternalWriteConfirmed}
              protectedInputs={protectedInputs}
              onProtectedInputChange={(envId, val) => setProtectedInputs(prev => ({ ...prev, [envId]: val }))}
              disabled={submitting}
            />

            {error && <InlineAlert tone="danger">{error}</InlineAlert>}

            <DialogFooter>
              <Button type="button" variant="outline" disabled={submitting} onClick={() => onOpenChange(false)}>Close</Button>
              <Button type="submit" variant="destructive" disabled={!canSubmit}>
                {submitting ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Square className="size-3.5" aria-hidden="true" />}
                Confirm cancel
              </Button>
            </DialogFooter>
          </form>
        )}
      </DialogContent>
    </Dialog>
  );
}
