'use client';

import { useCallback, useEffect, useId, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import {
  describeImageCleanup, IMAGE_KEEP_COUNT_MAX, IMAGE_KEEP_COUNT_MIN, IMAGE_KEEP_DAYS_MAX, IMAGE_KEEP_DAYS_MIN,
  type ImageCleanupSettings, type RepositoryCleanupState,
} from '@soldeck/core';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { errorMessage, fetchJson, sendJson } from '@/lib/api';
import { InlineAlert, Panel } from './primitives';

/** What GET /api/environments/{id}/image-cleanup answers (apps/web/src/image-cleanup-api.ts). */
export interface ImageCleanupView {
  environmentName: string;
  projectId: string;
  region: string;
  protectionTier: 'standard' | 'protected';
  settings: ImageCleanupSettings;
  effective: ImageCleanupSettings;
  sharedWith: string[];
  previewError: string | null;
  preview: {
    repositoryExists: boolean;
    repository: string;
    current: RepositoryCleanupState | null;
    plan: {
      deleteCount: number; deleteBytes: number; keptCount: number; keptBytes: number; inUseCount: number; unknownCount: number;
      deletions: { packageName: string; digest: string; createTime: string; sizeBytes?: number }[];
    } | null;
    revisions: {
      deleteCount: number; keptCount: number; dryRun: boolean; remaining: number;
      deletions: { service: string; revision: string; createTime: string }[];
    } | null;
    dryRunAfterApply: boolean;
    dryRunKept: boolean;
    problems: string[];
    /** Regions Google has not opened to the project; they hold nothing and were not read. Absent from older answers. */
    skippedRegions?: string[];
    previewToken: string;
  } | null;
}

export function formatBytes(bytes: number): string {
  if (bytes < 1024 * 1024) return `${Math.max(0, Math.round(bytes / 1024))} KB`;
  if (bytes < 1024 ** 3) return `${(bytes / 1024 ** 2).toFixed(1)} MB`;
  return `${(bytes / 1024 ** 3).toFixed(2)} GB`;
}

function sameSettings(a: ImageCleanupSettings, b: ImageCleanupSettings) {
  return a.keepCount === b.keepCount && a.keepDays === b.keepDays && a.dryRun === b.dryRun;
}

/** What the repository does now, in one sentence. */
export function currentRulesSentence(view: ImageCleanupView): string {
  const preview = view.preview;
  if (!preview) return view.previewError ?? 'Soldeck could not read the image repository.';
  if (!preview.repositoryExists) {
    return `There is no image repository in ${view.region} yet. The first deploy from GitHub creates it with the rules below.`;
  }
  const current = preview.current;
  const dryRun = current?.dryRun ? ' The repository is in a dry run now: its rules only report what they would delete.' : '';
  if (current?.soldeck) {
    const unapplied = !sameSettings(current.soldeck, { ...view.effective, dryRun: current.soldeck.dryRun })
      ? ` The numbers saved below are not applied yet: until you apply them, the hourly check and the check after each deploy use ${current.soldeck.keepCount} and ${current.soldeck.keepDays} days.`
      : '';
    return `Image cleanup is on. ${describeImageCleanup({ ...current.soldeck, dryRun: false })}${dryRun}${unapplied}`;
  }
  if (current?.changedOutside.length) {
    return `Soldeck's cleanup rules on this repository were changed outside Soldeck (${current.changedOutside.join(', ')}). Applying sets them again.`;
  }
  return `Image cleanup is off: Soldeck's rules are not on the repository. Nothing is deleted by them until you apply the preview below.${dryRun}`;
}

/**
 * Seconds since `active` turned true, counted while it stays true (0 otherwise). A preview reads
 * every Cloud Run region of the project and can take a minute; the count shows it is still going.
 */
export function useElapsedSeconds(active: boolean): number {
  const [seconds, setSeconds] = useState(0);
  useEffect(() => {
    setSeconds(0);
    if (!active) return;
    const started = Date.now();
    const timer = setInterval(() => setSeconds(Math.floor((Date.now() - started) / 1000)), 1000);
    return () => clearInterval(timer);
  }, [active]);
  return seconds;
}

/** What the page says while a preview is read. */
export function readingMessage(seconds: number): string {
  return 'Reading the image repository and every Cloud Run region of the project. This can take up to a minute' +
    (seconds > 0 ? ` (${seconds} s so far).` : '.');
}

/**
 * Environment Settings → Images: the image cleanup of the Artifact Registry repository the
 * Environment deploys into. Saving the numbers changes Soldeck's records only; Google Cloud changes
 * when the preview is applied (a Protected Environment types its name).
 */
export function ImageCleanupPanel({ environmentId, disconnected }: { environmentId: string; disconnected: boolean }) {
  const url = `/api/environments/${encodeURIComponent(environmentId)}/image-cleanup`;
  const [view, setView] = useState<ImageCleanupView | null>(null);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');
  const [keepCount, setKeepCount] = useState('');
  const [keepDays, setKeepDays] = useState('');
  const [dryRun, setDryRun] = useState(false);
  const [saving, setSaving] = useState(false);
  const [saveError, setSaveError] = useState('');
  const [confirming, setConfirming] = useState(false);
  const [typedName, setTypedName] = useState('');
  const [applying, setApplying] = useState(false);
  const [applyError, setApplyError] = useState('');
  const [applied, setApplied] = useState('');
  const countId = useId();
  const daysId = useId();
  const dryRunId = useId();
  const nameId = useId();
  const loadingSeconds = useElapsedSeconds(loading);
  const applyingSeconds = useElapsedSeconds(applying);

  const load = useCallback(async () => {
    setLoading(true);
    setLoadError('');
    try {
      const next = await fetchJson<ImageCleanupView>(url);
      setView(next);
      setKeepCount(String(next.settings.keepCount));
      setKeepDays(String(next.settings.keepDays));
      setDryRun(next.settings.dryRun);
    } catch (failure) {
      setLoadError(errorMessage(failure, 'Could not read the image cleanup. Try again.'));
    } finally {
      setLoading(false);
    }
  }, [url]);

  useEffect(() => { void load(); }, [load]);

  const count = Number(keepCount);
  const days = Number(keepDays);
  const validCount = Number.isInteger(count) && count >= IMAGE_KEEP_COUNT_MIN && count <= IMAGE_KEEP_COUNT_MAX;
  const validDays = Number.isInteger(days) && days >= IMAGE_KEEP_DAYS_MIN && days <= IMAGE_KEEP_DAYS_MAX;
  const edited = view ? !sameSettings(view.settings, { keepCount: count, keepDays: days, dryRun }) : false;
  const disabledReason = disconnected ? 'Reconnect this GCP project from Projects to change its image cleanup.' : null;

  async function save() {
    if (!view || !edited || !validCount || !validDays || saving) return;
    setSaving(true);
    setSaveError('');
    try {
      await sendJson(url, { keepCount: count, keepDays: days, dryRun }, { method: 'PATCH' });
      setApplied('');
      await load();
    } catch (failure) {
      setSaveError(errorMessage(failure, 'Could not save the image cleanup. Try again.'));
    } finally {
      setSaving(false);
    }
  }

  async function apply() {
    if (!view?.preview || applying) return;
    setApplying(true);
    setApplyError('');
    try {
      const result = await sendJson<{ revisionsToDelete?: number }>(url, {
        previewToken: view.preview.previewToken,
        ...(view.protectionTier === 'protected' ? { confirmationText: typedName } : {}),
      });
      setConfirming(false);
      setTypedName('');
      const revisions = typeof result?.revisionsToDelete === 'number' ? result.revisionsToDelete : 0;
      setApplied(`Image cleanup is being applied in the background${revisions ? `, deleting ${revisions} old revision${revisions === 1 ? '' : 's'} first` : ''}. ` +
        'Activity shows each deleted revision and the outcome. Artifact Registry then deletes the listed images on its next cleanup run, within about a day.');
      await load();
    } catch (failure) {
      setApplyError(errorMessage(failure, 'Could not apply the image cleanup. Try again.'));
    } finally {
      setApplying(false);
    }
  }

  if (loading && !view) {
    return <Panel className="p-4 text-xs text-muted-foreground" role="status">{readingMessage(loadingSeconds)}</Panel>;
  }
  if (!view) return <Panel className="p-4"><InlineAlert>{loadError}</InlineAlert></Panel>;

  const preview = view.preview;
  const plan = preview?.plan;
  const canApply = Boolean(preview?.repositoryExists) && !disconnected && !edited;
  const protectedEnv = view.protectionTier === 'protected';

  return (
    <div className="grid gap-4">
      <Panel className="grid gap-4 p-4">
        <p className="text-xs leading-relaxed text-muted-foreground">
          Deploys from GitHub store each image in the Artifact Registry repository <span className="font-mono">{preview?.repository ?? 'soldeck'}</span> of
          this project and region. Image cleanup keeps the newest revisions and images of each service, the newest images of each job,
          and every image a Cloud Run revision or job still uses. Applying it deletes older revisions that have no traffic and no tag,
          so rollback reaches only the newest revisions. It deletes the other images once they are old enough.
        </p>
        <div className="grid gap-3 sm:grid-cols-2">
          <label htmlFor={countId} className="grid gap-1.5 text-xs font-medium text-muted-foreground">
            Revisions and images to keep per service or job
            <Input id={countId} type="number" inputMode="numeric" min={IMAGE_KEEP_COUNT_MIN} max={IMAGE_KEEP_COUNT_MAX}
              value={keepCount} disabled={saving || Boolean(disabledReason)} onChange={event => setKeepCount(event.target.value)} />
          </label>
          <label htmlFor={daysId} className="grid gap-1.5 text-xs font-medium text-muted-foreground">
            Delete unused images after (days)
            <Input id={daysId} type="number" inputMode="numeric" min={IMAGE_KEEP_DAYS_MIN} max={IMAGE_KEEP_DAYS_MAX}
              value={keepDays} disabled={saving || Boolean(disabledReason)} onChange={event => setKeepDays(event.target.value)} />
          </label>
        </div>
        <label htmlFor={dryRunId} className="flex items-start gap-3 text-xs">
          <input id={dryRunId} type="checkbox" className="mt-0.5 size-4 shrink-0 accent-primary" checked={dryRun}
            disabled={saving || Boolean(disabledReason)} onChange={event => setDryRun(event.target.checked)} />
          <span className="text-muted-foreground">
            <span className="block font-medium text-foreground">Dry run</span>
            Artifact Registry only writes what it would delete to the project&apos;s audit logs (Data Access logs for Artifact Registry must be on).
          </span>
        </label>
        {(!validCount || !validDays) && (
          <InlineAlert>
            Keep {IMAGE_KEEP_COUNT_MIN} to {IMAGE_KEEP_COUNT_MAX} images and {IMAGE_KEEP_DAYS_MIN} to {IMAGE_KEEP_DAYS_MAX} days.
          </InlineAlert>
        )}
        {saveError && <InlineAlert>{saveError}</InlineAlert>}
        <div className="flex flex-wrap items-center gap-3">
          <GatedButton type="button" reason={disabledReason} disabled={!edited || !validCount || !validDays || saving} onClick={() => void save()}>
            {saving ? 'Saving…' : 'Save and preview'}
          </GatedButton>
          {edited && !saving && (
            <Button type="button" variant="ghost" onClick={() => {
              setKeepCount(String(view.settings.keepCount));
              setKeepDays(String(view.settings.keepDays));
              setDryRun(view.settings.dryRun);
            }}>Cancel</Button>
          )}
          <p className="text-xs text-muted-foreground">Saving changes nothing in Google Cloud. Applying the preview does.</p>
        </div>
      </Panel>

      <Panel className="grid gap-3 p-4" aria-label="Image cleanup preview">
        <p className="text-[13px] font-medium text-foreground">Preview</p>
        <p className="text-xs leading-relaxed text-muted-foreground">{currentRulesSentence(view)}</p>
        {view.sharedWith.length > 0 && (
          <p className="text-xs leading-relaxed text-muted-foreground">
            The environments {view.sharedWith.join(', ')} deploy into the same repository. It follows the most careful choice among them.
          </p>
        )}
        {preview?.repositoryExists && (
          <>
            <p className="text-xs leading-relaxed text-foreground">After you apply: {describeImageCleanup(view.effective)}</p>
            {preview.current && preview.current.others.length > 0 && (
              <div className="text-xs leading-relaxed text-muted-foreground">
                Other cleanup rules on this repository stay as they are{view.effective.dryRun ? ' (the dry run applies to them too)' : ''}.
                They may delete images Soldeck would keep:
                <ul className="mt-1 list-disc pl-5">
                  {preview.current.others.map(rule => <li key={rule.id}><span className="font-mono">{rule.id}</span>: {rule.description}</li>)}
                </ul>
              </div>
            )}
            {plan && (
              <p className="text-xs leading-relaxed text-foreground">
                {plan.deleteCount === 0
                  ? 'No image would be deleted now.'
                  : `${plan.deleteCount} image${plan.deleteCount === 1 ? '' : 's'} (${formatBytes(plan.deleteBytes)}) would be ${view.effective.dryRun ? 'reported in the dry run' : 'deleted'} on Artifact Registry's next cleanup run, within about a day.`}
                {' '}{plan.keptCount} kept ({formatBytes(plan.keptBytes)}), {plan.inUseCount} of them used by a revision or job
                {plan.unknownCount > 0 ? `, ${plan.unknownCount} kept because Soldeck could not tell whether they are used` : ''}.
              </p>
            )}
            {plan && plan.deletions.length > 0 && (
              <ul className="grid gap-0.5 text-xs text-muted-foreground" aria-label="Images that would be deleted">
                {plan.deletions.map(image => (
                  <li key={`${image.packageName}@${image.digest}`} className="font-mono">
                    {image.packageName}@{image.digest.slice(0, 19)}… · {image.createTime.slice(0, 10)}{image.sizeBytes ? ` · ${formatBytes(image.sizeBytes)}` : ''}
                  </li>
                ))}
              </ul>
            )}
            {preview.revisions && (
              <p className="text-xs leading-relaxed text-foreground">
                {preview.revisions.deleteCount === 0
                  ? 'No old revision would be deleted now.'
                  : `${preview.revisions.deleteCount} old revision${preview.revisions.deleteCount === 1 ? '' : 's'} with no traffic and no tag would be ${preview.revisions.dryRun ? 'listed only (dry run)' : 'deleted when you apply'}; their images count as unused above.`}
                {' '}Rollback reaches only the {view.effective.keepCount} newest ready revision{view.effective.keepCount === 1 ? '' : 's'} of each service.
                {preview.revisions.remaining > 0 && ` ${preview.revisions.remaining} more will be listed for the next apply.`}
                {view.sharedWith.length > 0 && ` Only this environment's services lose old revisions; ${view.sharedWith.join(', ')} keep theirs until you apply from there.`}
              </p>
            )}
            {preview.revisions && preview.revisions.deletions.length > 0 && (
              <ul className="grid gap-0.5 text-xs text-muted-foreground" aria-label="Revisions that would be deleted">
                {preview.revisions.deletions.map(revision => (
                  <li key={revision.revision} className="font-mono">{revision.service} · {revision.revision} · {revision.createTime.slice(0, 10)}</li>
                ))}
              </ul>
            )}
            {preview.dryRunKept && (
              <InlineAlert tone="warning">
                {preview.dryRunAfterApply
                  ? 'This repository is in a dry run and has cleanup rules of your own. Soldeck leaves the dry run on, so its rules only report too, and Artifact Registry deletes no image. ' +
                    "Old revisions listed below are still deleted, because Dry run is off in your settings. End the repository's dry run in the Cloud Console when you want images deleted; that also makes your own rules delete."
                  : "This repository is not in a dry run and has cleanup rules of your own. Soldeck does not start a dry run, because that would stop your rules too: Soldeck's rules delete for real."}
              </InlineAlert>
            )}
            {preview.problems.length > 0 && (
              <InlineAlert>
                Soldeck marks no image for deletion until it can read every Cloud Run revision and job of this project: {preview.problems.join(' ')}
              </InlineAlert>
            )}
            {(preview.skippedRegions?.length ?? 0) > 0 && (
              <p className="text-xs leading-relaxed text-muted-foreground">
                Not read: {preview.skippedRegions!.join(', ')}. Google has not opened these regions to this project, and no organisation
                policy limits its locations, so nothing of the project can be there.
              </p>
            )}
          </>
        )}
        {applied && <p className="text-xs text-foreground" role="status">{applied}</p>}
        {preview?.repositoryExists && (
          <div className="flex flex-wrap items-center gap-3">
            <GatedButton type="button" reason={disabledReason ?? (edited ? 'Save your numbers first; the preview shows what is saved.' : null)}
              disabled={!canApply} onClick={() => { setApplyError(''); setConfirming(true); }}>
              Apply image cleanup
            </GatedButton>
            <Button type="button" variant="ghost" disabled={loading} onClick={() => void load()}>
              {loading && <LoaderCircle className="animate-spin" aria-hidden="true" />}Preview again
            </Button>
          </div>
        )}
        {loading && <p className="text-xs text-muted-foreground" role="status">{readingMessage(loadingSeconds)}</p>}
      </Panel>

      <Dialog open={confirming} onOpenChange={next => { if (!applying) setConfirming(next); }}>
        <DialogContent>
          <DialogHeader>
            <DialogTitle>Apply image cleanup</DialogTitle>
            <DialogDescription>
              {describeImageCleanup(view.effective)}{' '}
              {preview?.revisions && preview.revisions.deleteCount > 0 && !preview.revisions.dryRun
                ? `${preview.revisions.deleteCount} old revision${preview.revisions.deleteCount === 1 ? '' : 's'} will be deleted now and cannot be rolled back to. `
                : ''}
              {plan && plan.deleteCount > 0
                ? `${plan.deleteCount} image${plan.deleteCount === 1 ? '' : 's'} would be ${view.effective.dryRun ? 'reported' : 'deleted'} within about a day.`
                : 'No image would be deleted now.'}
            </DialogDescription>
          </DialogHeader>
          {protectedEnv && (
            <label htmlFor={nameId} className="grid gap-1.5 text-xs font-medium text-muted-foreground">
              This is a Protected Environment. Type {view.environmentName} to apply.
              <Input id={nameId} value={typedName} autoComplete="off" spellCheck={false} onChange={event => setTypedName(event.target.value)} />
            </label>
          )}
          {applyError && <InlineAlert>{applyError}</InlineAlert>}
          <DialogFooter>
            <DialogClose render={<Button type="button" variant="outline" disabled={applying} />}>Cancel</DialogClose>
            <Button type="button" disabled={applying || (protectedEnv && typedName !== view.environmentName)} onClick={() => void apply()}>
              {applying && <LoaderCircle className="animate-spin" aria-hidden="true" />}
              {applying ? `Checking the preview again${applyingSeconds > 0 ? ` (${applyingSeconds} s)` : ''}…` : 'Apply image cleanup'}
            </Button>
          </DialogFooter>
        </DialogContent>
      </Dialog>
    </div>
  );
}
