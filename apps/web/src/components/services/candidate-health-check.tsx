'use client';

import { useState, type FormEvent } from 'react';
import { candidateHealthTag, type CandidateHealthResult } from '../../../../../packages/core/src/candidate-health';
import type { ObservedServiceTrafficAllocation, OperationRecord } from '@soldeck/core';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { InlineAlert } from '@/components/workspace/primitives';
import { errorMessage, isOverrideCancelled, sendJson, sendWithOverrides } from '@/lib/api';

export function CandidateHealthCheck({
  url, resourceId, deploymentId, revision, traffic, desiredTraffic, etag, disabledReason, onTrafficRequested,
}: {
  url: string;
  resourceId: string;
  deploymentId: string;
  revision: string;
  traffic: readonly ObservedServiceTrafficAllocation[];
  desiredTraffic: readonly ObservedServiceTrafficAllocation[];
  etag?: string;
  disabledReason: string | null;
  onTrafficRequested(): void;
}) {
  const [open, setOpen] = useState(false);
  const [path, setPath] = useState('/health');
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  const [notice, setNotice] = useState('');
  const [result, setResult] = useState<CandidateHealthResult>();
  const tag = candidateHealthTag(deploymentId);
  const configured = desiredTraffic.some(entry => entry.tag === tag && entry.revision === revision && entry.percent === 0);
  const tagged = configured && traffic.some(entry => entry.tag === tag && entry.revision === revision && entry.percent === 0);

  async function changeTag(enabled: boolean) {
    if (!etag || pending || disabledReason) return;
    setPending(true);
    setNotice('');
    setError('');
    try {
      const operation = await sendWithOverrides<OperationRecord>(url, {
        action: 'candidate_health_tag', managedResourceId: resourceId, deploymentId,
        enabled, expectedEtag: etag, expectedTraffic: traffic, expectedDesiredTraffic: desiredTraffic,
      });
      setNotice(operation.status === 'awaiting_confirmation'
        ? 'Confirm the testing tag change under Traffic controls.'
        : 'Testing tag change queued. Cloud Run must verify the updated routing.');
      onTrafficRequested();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not request the testing tag change.'));
    } finally {
      setPending(false);
    }
  }

  async function check(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!tagged || pending) return;
    setPending(true);
    setError('');
    setResult(undefined);
    try {
      setResult(await sendJson<CandidateHealthResult>(url, {
        action: 'candidate_health', managedResourceId: resourceId, deploymentId, path,
      }));
    } catch (failure) {
      setError(errorMessage(failure, 'Could not check this candidate.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <div className="grid justify-items-start gap-2 text-xs">
      <Button type="button" size="sm" variant="outline" aria-expanded={open} onClick={() => setOpen(value => !value)}>
        Application health check
      </Button>
      {open && (
        <div className="grid w-full gap-2 rounded-lg border border-border p-3">
          <p>Use a zero-percent testing tag to send an authenticated GET to this revision. The tagged URL follows the Service's ingress and IAM settings.</p>
          <p className="break-words text-muted-foreground">
            Current routing {traffic.map(entry => `${entry.revision ?? entry.type} ${entry.percent}%${entry.tag ? ` (${entry.tag})` : ''}`).join(', ')}
          </p>
          {!configured && (
            <Button type="button" size="sm" disabled={pending || !etag || Boolean(disabledReason)}
              title={disabledReason ?? undefined} onClick={() => void changeTag(true)}>
              Request testing tag
            </Button>
          )}
          {tagged && (
            <form className="grid gap-2" onSubmit={check}>
              <label className="grid gap-1">
                Health check path
                <Input required maxLength={256} value={path} onChange={event => setPath(event.target.value)} />
              </label>
              <Button type="submit" size="sm" disabled={pending}>Check candidate</Button>
            </form>
          )}
          {configured && (
            <Button type="button" size="sm" variant="outline" disabled={pending || !etag || Boolean(disabledReason)}
              title={disabledReason ?? undefined} onClick={() => void changeTag(false)}>
              Remove testing tag
            </Button>
          )}
          {configured && !tagged && <p>The testing tag has no verified zero-percent route.</p>}
          {notice && <p role="status">{notice}</p>}
          {result && (
            <p role="status">
              {result.detail} {result.httpStatus && `HTTP ${result.httpStatus}. `}
              Checked revision <code>{result.revision}</code> at <time dateTime={result.checkedAt}>{new Date(result.checkedAt).toLocaleTimeString()}</time>.
            </p>
          )}
          {error && <InlineAlert>{error}</InlineAlert>}
        </div>
      )}
    </div>
  );
}
