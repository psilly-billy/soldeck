'use client';

/**
 * "Container image" on a Managed Job's Settings. The structural plan never manages a Job's image
 * (the OpenTofu module ignores it, so deploys own it), so changing it is a deployment: the same
 * `stage_image` call a Service uses, which validates the Artifact Registry digest and checks the
 * typed confirmation on the server (in a Protected Environment it may ask "Are you sure?" first).
 * The Job's next executions run the new image; running executions keep theirs.
 */
import { useState, type FormEvent } from 'react';
import { Container } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { isApprovedImageDigest } from '@/components/services/container-image-deploy-model';
import { InlineAlert, Panel } from '@/components/workspace/primitives';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';

export function JobImageDeploy({ environmentId, resourceId, jobName, currentImage, protectedName, unavailableReason, onDeployed }: {
  environmentId: string;
  resourceId: string;
  jobName: string;
  /** The image the Job runs now, from live observation, when known. */
  currentImage: string | null;
  /** The Protected Environment's name, or null. Its name is the confirmation. */
  protectedName: string | null;
  /** Why deploying is not possible now (not provisioned, disconnected, a missing GCP permission), or null. */
  unavailableReason: string | null;
  onDeployed(): void;
}) {
  const [open, setOpen] = useState(false);
  const [image, setImage] = useState('');
  const [confirmationText, setConfirmationText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState('');
  const [accepted, setAccepted] = useState('');
  const reason = unavailableReason;
  const trimmed = image.trim();
  const expected = protectedName ?? trimmed;
  const validImage = isApprovedImageDigest(trimmed);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || reason || !validImage || confirmationText !== expected) return;
    setSubmitting(true);
    setMessage('');
    try {
      await sendWithOverrides(`/api/environments/${encodeURIComponent(environmentId)}/deployments`, {
        managedResourceId: resourceId, action: 'stage_image', image: trimmed, confirmationText,
      });
      setAccepted(trimmed);
      setOpen(false);
      setImage('');
      setConfirmationText('');
      onDeployed();
    } catch (error) {
      if (isOverrideCancelled(error)) return;
      setMessage(errorMessage(error, 'The image could not be deployed. Try again.'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Panel className="grid gap-3 p-5" aria-labelledby="job-image-heading">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid min-w-0 gap-1">
          <h2 id="job-image-heading" className="text-sm font-semibold text-foreground">Container image</h2>
          <p className="text-[13px] leading-relaxed text-muted-foreground">
            Deploying an image digest updates the image of {jobName}&apos;s next executions. Running executions keep theirs.
          </p>
          <p className="break-all font-mono text-xs text-foreground">{currentImage ?? 'Current image not observed yet.'}</p>
        </div>
        <Button
          type="button"
          variant="outline"
          size="sm"
          disabled={Boolean(reason) || submitting}
          title={reason ?? undefined}
          onClick={() => { setOpen(true); setAccepted(''); setMessage(''); }}
        >
          <Container className="size-3.5" aria-hidden="true" />
          Deploy image
        </Button>
      </div>
      {reason && <p className="text-xs leading-relaxed text-muted-foreground">{reason}</p>}
      {accepted && (
        <InlineAlert tone="success" title="Image deployment queued">
          Soldeck is updating {jobName} to <span className="break-all font-mono">{accepted}</span>. Follow it on the Activity tab.
        </InlineAlert>
      )}
      {open && !reason && (
        <form className="grid gap-2 rounded-lg border border-border p-3 text-xs" onSubmit={event => void submit(event)}>
          <label className="grid gap-1">
            Artifact Registry image digest
            <Input
              value={image}
              onChange={event => setImage(event.target.value)}
              placeholder="us-docker.pkg.dev/project/repo/job@sha256:…"
              spellCheck={false}
              autoCapitalize="none"
              required
            />
          </label>
          {trimmed && !validImage && (
            <p className="text-destructive">Enter an Artifact Registry image digest, such as REGION-docker.pkg.dev/PROJECT/REPO/IMAGE@sha256:….</p>
          )}
          <label className="grid gap-1 break-all">
            {protectedName ? `Enter the exact Environment name, ${protectedName}` : 'Confirm the exact image digest reference'}
            <Input value={confirmationText} onChange={event => setConfirmationText(event.target.value)} required />
          </label>
          <div className="flex gap-2">
            <Button type="submit" size="sm" disabled={submitting || !validImage || !expected || confirmationText !== expected}>
              Confirm deploy
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setOpen(false)}>Cancel</Button>
          </div>
        </form>
      )}
      {message && <InlineAlert title="Image deployment failed">{message}</InlineAlert>}
    </Panel>
  );
}
