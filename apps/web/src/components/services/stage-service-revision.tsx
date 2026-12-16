'use client';

import { useState } from 'react';
import Link from 'next/link';
import type { GitDeploymentSourceSummary } from '@soldeck/core';
import { SensitiveGitHubRepo } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { plainMessage } from '@/lib/plain-messages';
import { humanizeStatus } from '@/components/workspace/model';
import { InlineAlert, Panel } from '@/components/workspace/primitives';
import type { ServiceDeploymentSummary } from './service-detail-model';
import { ImagePicker } from './image-picker';
import { isTagMovedRefusal, withExpectedDigest, type ResolvedImage } from '@/lib/image-api';
import { imageReferenceProblem } from '@/lib/image-reference';

export function StageServiceRevision({
  url, cloudTargetId, region, resourceId, serviceName, gitSource, historyHref, runningDeployment, latestDeployment, protectedName, permissionReason, disabled, onSubmitted,
}: {
  url: string;
  /** Soldeck's id of the connected project, for the image field's tag list. */
  cloudTargetId: string;
  /** The service's region: where a ghcr.io or quay.io image is pulled through. */
  region?: string | null;
  resourceId: string;
  serviceName: string;
  gitSource?: GitDeploymentSourceSummary;
  historyHref: string;
  runningDeployment?: ServiceDeploymentSummary;
  latestDeployment?: ServiceDeploymentSummary;
  protectedName: string | null;
  /** Why the signed-in Google account cannot update this Service, or null. */
  permissionReason: string | null;
  disabled: boolean;
  onSubmitted(): void;
}) {
  const [action, setAction] = useState<'stage_image' | 'stage_git' | 'mark_failed' | null>(null);
  const [image, setImage] = useState('');
  const [confirmationText, setConfirmationText] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [message, setMessage] = useState('');
  /** What the typed tag resolves to now, as the image field showed it; sent so a moved tag is refused. */
  const [resolved, setResolved] = useState<ResolvedImage | null>(null);
  const [recheck, setRecheck] = useState(0);
  const confirmationName = protectedName ?? (action === 'mark_failed' ? serviceName : image.trim());
  // Staging an image in a Standard environment asks for nothing more than the Deploy page does: the
  // image entered once is sent as its own confirmation, which the server still checks.
  const imageConfirmsItself = action === 'stage_image' && !protectedName;
  const typedConfirmation = imageConfirmsItself ? image.trim() : confirmationText;
  const imageProblem = action === 'stage_image' && image.trim() ? imageReferenceProblem(image) : null;

  async function submit(body: object) {
    setSubmitting(true);
    setMessage('');
    try {
      await sendWithOverrides(url, { managedResourceId: resourceId, ...body });
      setAction(null);
      setConfirmationText('');
      onSubmitted();
    } catch (error) {
      if (isOverrideCancelled(error)) return;
      if (isTagMovedRefusal(error)) setRecheck(value => value + 1);
      setMessage(errorMessage(error, 'The deployment request could not be completed.'));
    } finally {
      setSubmitting(false);
    }
  }

  const recover = (resolution: 'recheck' | 'mark_failed') =>
    submit({ action: 'recover_rollout', deploymentId: runningDeployment?.id, resolution, confirmationText });
  return (
    <Panel className="grid gap-3 p-5">
      <h2 className="text-sm font-semibold text-foreground">Stage a revision</h2>
      <p className="text-xs text-muted-foreground">Create a candidate with 0% traffic. When it is ready, use the traffic split or promote it from Deployments.</p>
      {runningDeployment ? (
        <div className="grid gap-2 text-xs">
          <p>Deployment {humanizeStatus(runningDeployment.status).toLowerCase()}.</p>
          {runningDeployment.status === 'migrating' && runningDeployment.migrationSubmitted && runningDeployment.errorMessage && (
            <InlineAlert title="Migration awaiting recovery">
              {plainMessage(runningDeployment.errorMessage)}{' '}
              <Link href={historyHref} className="underline">Open Deployment history</Link>
            </InlineAlert>
          )}
          {runningDeployment.status === 'building' && runningDeployment.errorMessage && (
            <InlineAlert title="Cloud Build awaiting recovery">
              {plainMessage(runningDeployment.errorMessage)}{' '}
              <Link href={historyHref} className="underline">Open Deployment history</Link>
            </InlineAlert>
          )}
          {(runningDeployment.status === 'rolling_out' || runningDeployment.status === 'queued') && runningDeployment.errorMessage && (
            <>
              <InlineAlert title={runningDeployment.status === 'queued' ? 'Deploy waiting to try again' : 'Rollout awaiting recovery'}>
                {plainMessage(runningDeployment.errorMessage)}
                {runningDeployment.status === 'queued' && ' Nothing was sent to Cloud Run yet. Soldeck tries again on its own; you can try now, or mark it failed to end it.'}
              </InlineAlert>
              {/* Shown to everyone; disabled with the reason when the Google account cannot update the Service. */}
              <div className="flex flex-wrap gap-2">
                <GatedButton type="button" size="sm" reason={permissionReason} disabled={submitting} onClick={() => void recover('recheck')}>Recheck rollout</GatedButton>
                <GatedButton type="button" size="sm" variant="outline" reason={permissionReason} disabled={submitting} onClick={() => { setAction('mark_failed'); setConfirmationText(''); }}>
                  Mark rollout failed
                </GatedButton>
              </div>
              {permissionReason && <p className="text-xs text-muted-foreground">{permissionReason}</p>}
            </>
          )}
        </div>
      ) : (
        <>
          {latestDeployment?.status === 'failed' && latestDeployment.errorMessage && (
            <InlineAlert title="Last deployment failed">{plainMessage(latestDeployment.errorMessage)}</InlineAlert>
          )}
          {latestDeployment?.status === 'succeeded' && latestDeployment.baselineTraffic && (
            <p className="break-all font-mono text-xs text-foreground">Deployment revision {latestDeployment.revisionName}</p>
          )}
          {/* Shown to everyone; disabled with the reason when the Google account cannot update the Service. */}
          <div className="flex flex-wrap gap-2">
            {gitSource && (
              <Button type="button" size="sm" title={permissionReason ?? undefined}
                disabled={submitting || disabled || Boolean(permissionReason) || Boolean(protectedName && !gitSource.authorized)}
                onClick={() => {
                  if (protectedName) { setAction('stage_git'); setConfirmationText(''); }
                  else void submit({ action: 'deploy', mode: 'candidate' });
                }}>
                Stage from Git
              </Button>
            )}
            <Button type="button" size="sm" variant="outline" title={permissionReason ?? undefined}
              disabled={submitting || disabled || Boolean(permissionReason)} onClick={() => { setAction('stage_image'); setConfirmationText(''); }}>
              Stage image
            </Button>
          </div>
          {permissionReason && <p className="text-xs text-muted-foreground">{permissionReason}</p>}
        </>
      )}
      {action && (action === 'mark_failed' ? runningDeployment : !runningDeployment) && (
        <form className="grid gap-2 rounded-lg border border-border p-3 text-xs" onSubmit={event => {
          event.preventDefault();
          if (action === 'mark_failed') void recover('mark_failed');
          else if (action === 'stage_git') void submit({ action: 'deploy', mode: 'candidate', reviewedSource: gitSource?.config, confirmationText });
          else void submit({ action: 'stage_image', image: image.trim(), confirmationText: typedConfirmation, ...withExpectedDigest(image, resolved) });
        }}>
          {action === 'stage_image' ? (
            <ImagePicker value={image} onChange={setImage} projectId={cloudTargetId} region={region} onResolved={setResolved} recheck={recheck} />
          ) : action === 'stage_git' && gitSource ? (
            <p>Stage the current branch tip of <SensitiveGitHubRepo repository={gitSource.config.repo} /> @ {gitSource.config.branch} with 0% traffic.
              {gitSource.config.preDeployMigrationJobId
                ? ` The pre-deploy migration Job ${gitSource.migrationJobName ?? gitSource.config.preDeployMigrationJobId} will run before staging.`
                : ' Pre-deploy migration Job is disabled.'}
            </p>
          ) : <p>Check that the Cloud Run update has settled before releasing the rollout lock.</p>}
          {!imageConfirmsItself && (
            <label className="grid gap-1 break-all">
              {protectedName ? `Enter the exact Environment name, ${protectedName}` : `Enter the exact Service name, ${serviceName}`}
              <Input value={confirmationText} onChange={event => setConfirmationText(event.target.value)} required />
            </label>
          )}
          <div className="flex gap-2">
            <Button type="submit" size="sm"
              disabled={submitting || !confirmationName || typedConfirmation !== confirmationName || Boolean(imageProblem)
                || (action === 'stage_image' && !image.trim())}>
              {action === 'mark_failed' ? 'Confirm failure' : 'Confirm staging'}
            </Button>
            <Button type="button" size="sm" variant="ghost" onClick={() => setAction(null)}>Cancel</Button>
          </div>
        </form>
      )}
      {message && <InlineAlert title="Deployment request failed">{message}</InlineAlert>}
    </Panel>
  );
}
