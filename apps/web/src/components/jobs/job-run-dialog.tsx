'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { LoaderCircle, Play, Plus, Trash2 } from 'lucide-react';
import type { JobContainer, JobDetail, JobMutationResult, JobRunRequest } from '@soldeck/core';
import { Button } from '@/components/ui/button';
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { InlineAlert } from '@/components/workspace/primitives';
import { JobApiError, jobPostJson } from './job-api';
import { buildJobConfirmation, isJobConfirmationComplete, JobConfirmationFields } from './job-confirmations';
import { isOverrideCancelled } from '@/lib/api';

type ArgsMode = 'inherit' | 'clear' | 'custom';

function newRunRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-000000000000'.replace(/[0]/g, () =>
    Math.floor(Math.random() * 16).toString(16),
  );
}

export function JobRunDialog({
  open,
  onOpenChange,
  detail,
  containers,
  onAccepted,
  onUnknownSubmission,
}: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  detail: JobDetail;
  containers: JobContainer[];
  onAccepted: (correlationId: string, operationName: string) => void;
  onUnknownSubmission: (correlationId: string | null, message: string) => void;
}) {
  const [containerName, setContainerName] = useState('');
  const [argsMode, setArgsMode] = useState<ArgsMode>('inherit');
  const [argsText, setArgsText] = useState('');
  const [envRows, setEnvRows] = useState<Array<{ name: string; value: string }>>([]);
  const [taskCount, setTaskCount] = useState('');
  const [timeoutSeconds, setTimeoutSeconds] = useState('');
  const [externalWriteConfirmed, setExternalWriteConfirmed] = useState(false);
  const [protectedInputs, setProtectedInputs] = useState<Record<string, string>>({});
  const [requestId, setRequestId] = useState(newRunRequestId);
  const [submitting, setSubmitting] = useState(false);
  const [error, setError] = useState('');

  // Clear all override values only on open/dismiss transitions so arriving observation data does not erase user input.
  useEffect(() => {
    setContainerName(containers.length === 1 ? containers[0].name : '');
    setArgsMode('inherit');
    setArgsText('');
    setEnvRows([]);
    setTaskCount('');
    setTimeoutSeconds('');
    setExternalWriteConfirmed(false);
    setProtectedInputs({});
    setRequestId(newRunRequestId());
    setError('');
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [open]);

  // Renew the idempotency key whenever the run overrides change so edited retries never collide on fingerprint.
  useEffect(() => {
    setRequestId(newRunRequestId());
  }, [containerName, argsMode, argsText, envRows, taskCount, timeoutSeconds]);

  // If observation arrives while the dialog is open for a single-container job, populate containerName without wiping overrides.
  useEffect(() => {
    if (!open || containers.length !== 1) return;
    setContainerName(current => (current ? current : containers[0].name));
  }, [open, containers]);

  const needsContainerChoice = containers.length > 1 && (argsMode !== 'inherit' || envRows.length > 0);
  const confirmed = isJobConfirmationComplete(detail, externalWriteConfirmed, protectedInputs);
  const canSubmit = !submitting && confirmed && (!needsContainerChoice || containerName.trim().length > 0);

  async function handleSubmit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!canSubmit) return;
    setSubmitting(true);
    setError('');
    try {
      const payload: JobRunRequest = {
        requestId,
        ...buildJobConfirmation(detail, externalWriteConfirmed, protectedInputs),
      };
      if (containerName.trim()) {
        payload.containerName = containerName.trim();
      }
      if (argsMode === 'clear') {
        payload.args = [];
      } else if (argsMode === 'custom') {
        payload.args = argsText.split('\n').filter(line => line.length > 0);
      }
      if (envRows.length > 0) {
        payload.env = envRows.map(row => ({ name: row.name, value: row.value }));
      }
      if (taskCount.trim()) {
        const parsed = Number(taskCount.trim());
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error('Task count must be a positive integer.');
        }
        payload.taskCount = parsed;
      }
      if (timeoutSeconds.trim()) {
        const parsed = Number(timeoutSeconds.trim());
        if (!Number.isInteger(parsed) || parsed < 1) {
          throw new Error('Timeout must be a positive integer in seconds.');
        }
        payload.timeoutSeconds = parsed;
      }

      const result = await jobPostJson<JobMutationResult>(
        `/api/jobs/${encodeURIComponent(detail.origin)}/${encodeURIComponent(detail.resourceId)}/run`,
        payload,
      );
      if ('submission' in result) {
        onAccepted(result.correlationId, result.submission.operationName);
      }
      onOpenChange(false);
    } catch (err) {
      if (isOverrideCancelled(err)) return;
      if (err instanceof JobApiError && err.code === 'submission_unknown') {
        onUnknownSubmission(err.correlationId, err.message);
        onOpenChange(false);
      } else {
        setError(err instanceof Error ? err.message : 'Could not start job execution.');
      }
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={next => { if (!submitting) onOpenChange(next); }}>
      <DialogContent className="max-h-[90vh] max-w-lg overflow-y-auto">
        <form onSubmit={event => void handleSubmit(event)} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>Run job <span className="font-mono">{detail.jobName}</span></DialogTitle>
            <DialogDescription>
              Starts a single execution in <span className="font-mono text-foreground">{detail.region}</span>.
              Any overrides below apply only to this one execution and do not modify the saved Cloud Run Job template.
            </DialogDescription>
          </DialogHeader>

          <div className="grid gap-3 text-xs">
            {containers.length > 1 && (
              <label className="grid gap-1 font-medium text-foreground">
                <span>Target container {needsContainerChoice ? '(required for args/env overrides)' : '(optional)'}</span>
                <select
                  aria-label="Target container"
                  value={containerName}
                  disabled={submitting}
                  onChange={event => setContainerName(event.target.value)}
                  className="h-8 rounded-md border border-input bg-background px-2 font-mono text-xs"
                >
                  <option value="">Select container…</option>
                  {containers.map(c => (
                    <option key={c.name} value={c.name}>{c.name}</option>
                  ))}
                </select>
              </label>
            )}

            <fieldset className="grid gap-1.5">
              <legend className="font-medium text-foreground">Container arguments</legend>
              <div className="flex flex-wrap gap-3">
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="argsMode" checked={argsMode === 'inherit'} disabled={submitting} onChange={() => setArgsMode('inherit')} />
                  Inherit job defaults
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="argsMode" checked={argsMode === 'clear'} disabled={submitting} onChange={() => setArgsMode('clear')} />
                  Clear arguments (empty)
                </label>
                <label className="flex items-center gap-1.5">
                  <input type="radio" name="argsMode" checked={argsMode === 'custom'} disabled={submitting} onChange={() => setArgsMode('custom')} />
                  Custom arguments
                </label>
              </div>
              {argsMode === 'custom' && (
                <textarea
                  aria-label="Custom arguments (one per line)"
                  rows={3}
                  value={argsText}
                  disabled={submitting}
                  placeholder="--mode=backfill&#10;--dry-run"
                  onChange={event => setArgsText(event.target.value)}
                  className="rounded-md border border-input bg-background p-2 font-mono text-xs"
                />
              )}
            </fieldset>

            <div className="grid gap-2">
              <div className="flex items-center justify-between">
                <span className="font-medium text-foreground">Environment variable overrides</span>
                <Button
                  type="button"
                  size="xs"
                  variant="outline"
                  disabled={submitting}
                  onClick={() => setEnvRows(prev => [...prev, { name: '', value: '' }])}
                >
                  <Plus className="size-3" aria-hidden="true" />
                  Add env var
                </Button>
              </div>
              {envRows.map((row, idx) => (
                <div key={idx} className="grid grid-cols-[1fr_1fr_auto] gap-1.5">
                  <Input
                    aria-label={`Env name ${idx + 1}`}
                    placeholder="KEY"
                    value={row.name}
                    disabled={submitting}
                    className="font-mono text-xs"
                    onChange={event => setEnvRows(prev => prev.map((r, i) => i === idx ? { ...r, name: event.target.value } : r))}
                  />
                  <Input
                    aria-label={`Env value ${idx + 1}`}
                    placeholder="value"
                    value={row.value}
                    disabled={submitting}
                    className="font-mono text-xs"
                    onChange={event => setEnvRows(prev => prev.map((r, i) => i === idx ? { ...r, value: event.target.value } : r))}
                  />
                  <Button
                    type="button"
                    size="xs"
                    variant="ghost"
                    aria-label={`Remove env var ${idx + 1}`}
                    disabled={submitting}
                    onClick={() => setEnvRows(prev => prev.filter((_, i) => i !== idx))}
                  >
                    <Trash2 className="size-3.5" aria-hidden="true" />
                  </Button>
                </div>
              ))}
            </div>

            <div className="grid grid-cols-2 gap-3">
              <label className="grid gap-1 font-medium text-foreground">
                <span>Task count override</span>
                <Input
                  aria-label="Task count override"
                  type="number"
                  min={1}
                  max={10000}
                  placeholder="Inherit"
                  value={taskCount}
                  disabled={submitting}
                  className="font-mono text-xs"
                  onChange={event => setTaskCount(event.target.value)}
                />
              </label>
              <label className="grid gap-1 font-medium text-foreground">
                <span>Timeout override (seconds)</span>
                <Input
                  aria-label="Timeout override (seconds)"
                  type="number"
                  min={1}
                  max={604800}
                  placeholder="Inherit"
                  value={timeoutSeconds}
                  disabled={submitting}
                  className="font-mono text-xs"
                  onChange={event => setTimeoutSeconds(event.target.value)}
                />
              </label>
            </div>
          </div>

          <JobConfirmationFields
            detail={detail}
            actionLabel="start a one-off execution"
            externalWriteConfirmed={externalWriteConfirmed}
            onExternalWriteChange={setExternalWriteConfirmed}
            protectedInputs={protectedInputs}
            onProtectedInputChange={(envId, val) => setProtectedInputs(prev => ({ ...prev, [envId]: val }))}
            disabled={submitting}
          />

          {error && <InlineAlert tone="danger" title="Could not start execution">{error}</InlineAlert>}

          <DialogFooter>
            <Button type="button" variant="outline" disabled={submitting} onClick={() => onOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={!canSubmit}>
              {submitting ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Play className="size-3.5" aria-hidden="true" />}
              Run execution
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
