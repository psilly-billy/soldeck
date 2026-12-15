'use client';

/**
 * "Container image" on a Managed Job's Settings. The structural plan never manages a Job's image
 * (the OpenTofu module ignores it, so deploys own it), so changing it is a deployment: the same
 * `stage_image` call a Service uses. The image is an Artifact Registry image or a public Docker Hub,
 * ghcr.io or quay.io image by tag or digest (`ImagePicker`); the server checks it, resolves a tag to its digest, deploys the
 * digest, and checks the typed confirmation (in a Protected Environment it may ask "Are you sure?" first).
 * The Job's next executions run the new image; running executions keep theirs.
 */
import { useEffect, useState, type FormEvent } from 'react';
import { Container } from 'lucide-react';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { ImagePicker } from '@/components/services/image-picker';
import { digestOf, imageReferenceProblem, runningImageLabel } from '@/lib/image-reference';
import { InlineAlert, Panel } from '@/components/workspace/primitives';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { fetchWhenFree } from '@/lib/change-queue';
import { isTagMovedRefusal, withExpectedDigest, type ResolvedImage } from '@/lib/image-api';

export function JobImageDeploy({
  environmentId, cloudTargetId, region, resourceId, jobName, currentImage, deployments: givenDeployments, protectedName, unavailableReason, onDeployed,
  imageDebounceMs,
}: {
  environmentId: string;
  /** Soldeck's id of the connected project, for the image field's tag list. */
  cloudTargetId: string;
  /** The Job's region: where a ghcr.io or quay.io image is pulled through. */
  region?: string | null;
  resourceId: string;
  jobName: string;
  /** The image the Job runs now, from live observation, when known. */
  currentImage: string | null;
  /** The Job's deployments, to show the tag a running digest was deployed from. Read here when not given. */
  deployments?: readonly { image?: string | null; imageReference?: string | null }[];
  /** How long the image field waits after typing before it looks up tags (tests use 0). */
  imageDebounceMs?: number;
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
  /** What the typed tag resolves to now, as the image field showed it; sent so a moved tag is refused. */
  const [resolved, setResolved] = useState<ResolvedImage | null>(null);
  const [recheck, setRecheck] = useState(0);
  const reason = unavailableReason;
  const deployments = useJobDeployments(environmentId, resourceId, givenDeployments ? null : currentImage) ?? givenDeployments ?? [];
  const trimmed = image.trim();
  const expected = protectedName ?? trimmed;
  const imageProblem = trimmed ? imageReferenceProblem(trimmed) : null;
  const validImage = Boolean(trimmed) && !imageProblem;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || reason || !validImage || confirmationText !== expected) return;
    setSubmitting(true);
    setMessage('');
    try {
      await sendWithOverrides(`/api/environments/${encodeURIComponent(environmentId)}/deployments`, {
        managedResourceId: resourceId, action: 'stage_image', image: trimmed, confirmationText,
        ...withExpectedDigest(trimmed, resolved),
      });
      setAccepted(trimmed);
      setOpen(false);
      setImage('');
      setConfirmationText('');
      onDeployed();
    } catch (error) {
      if (isOverrideCancelled(error)) return;
      if (isTagMovedRefusal(error)) setRecheck(value => value + 1);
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
            Deploying an image updates the image of {jobName}&apos;s next executions. Running executions keep theirs.
          </p>
          <p className="break-all font-mono text-xs text-foreground" data-testid="job-current-image">
            {runningImageLabel(currentImage, deployments) ?? 'Current image not observed yet.'}
          </p>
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
          <ImagePicker value={image} onChange={setImage} projectId={cloudTargetId} region={region} debounceMs={imageDebounceMs}
            onResolved={setResolved} recheck={recheck} />
          <label className="grid gap-1 break-all">
            {protectedName ? `Enter the exact Environment name, ${protectedName}` : 'Type the image again to confirm'}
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

type ImageRecord = { image?: string | null; imageReference?: string | null };

/**
 * The Job's deployments from Soldeck's own records, read once the running image is a pinned digest,
 * so the page can show the tag it was deployed from. A failed read only means the tag is not shown.
 */
function useJobDeployments(environmentId: string, resourceId: string, currentImage: string | null): ImageRecord[] | null {
  const [records, setRecords] = useState<ImageRecord[] | null>(null);
  const pinned = digestOf(currentImage) !== null;
  useEffect(() => {
    if (!pinned) return;
    const controller = new AbortController();
    const url = `/api/environments/${encodeURIComponent(environmentId)}/deployments?managedResourceId=${encodeURIComponent(resourceId)}`;
    fetchWhenFree(url, { cache: 'no-store', signal: controller.signal })
      .then(response => (response.ok ? response.json() : null))
      .then((body: { deployments?: unknown } | null) => {
        if (!controller.signal.aborted && body && Array.isArray(body.deployments)) setRecords(body.deployments as ImageRecord[]);
      })
      .catch(() => undefined);
    return () => controller.abort();
  }, [environmentId, resourceId, pinned]);
  return records;
}
