'use client';

/**
 * "Application image" of a Blueprint launch: which public image the main service runs, what it
 * resolves to now ("docker.io/n8nio/n8n:3.6.4 → digest sha256:ab12cd34ef56… (linux/amd64)"), and
 * whether the launch deploys it or you deploy it after the steps listed below. The launch sends the
 * digest shown here; the server resolves the tag again and refuses the launch if it moved, so the
 * launch deploys the digest shown.
 */
import { useEffect, useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import type { BlueprintImage } from '@soldeck/core';
import { lacksCloudRunPlatform, resolvedPreview } from '@/components/services/image-picker-model';
import { ImageApiError, resolveImage, type ResolvedImage } from '@/lib/image-api';
import { parseImageReference, pullThroughRegistry } from '@/lib/image-reference';

type State = { state: 'loading' } | { state: 'done'; value: ResolvedImage } | { state: 'failed'; message: string };

export function BlueprintImageNote({ image, projectId, serviceName, onResolved, recheck = 0, afterDatabase = false }: {
  image: BlueprintImage;
  /** The launch sets up the database first, and the image deploys once the service is connected to it. */
  afterDatabase?: boolean;
  /** Soldeck's id of the chosen project, or null before one is chosen. */
  projectId: string | null;
  /** The main service's name from the preview, when known. */
  serviceName?: string;
  /** What the tag resolves to now (null while unknown): the launch sends its digest, so a moved tag is refused. */
  onResolved?(resolved: ResolvedImage | null): void;
  /** Raise it to look the tag up again (the launch was refused because the tag moved). */
  recheck?: number;
}) {
  const [read, setRead] = useState<State>({ state: 'loading' });
  const report = useRef(onResolved);
  report.current = onResolved;
  const resolvedValue = read.state === 'done' ? read.value : null;
  useEffect(() => { report.current?.(resolvedValue); }, [resolvedValue]);

  useEffect(() => {
    if (!projectId) return;
    const controller = new AbortController();
    setRead({ state: 'loading' });
    resolveImage(image.reference, projectId, controller.signal).then(value => {
      if (!controller.signal.aborted) setRead({ state: 'done', value });
    }, error => {
      if (controller.signal.aborted) return;
      setRead({ state: 'failed', message: error instanceof ImageApiError ? error.message : 'Could not check the image. Try again.' });
    });
    return () => controller.abort();
  }, [image.reference, projectId, recheck]);

  const target = serviceName ?? 'the main service';
  const parsed = parseImageReference(image.reference);
  // Every Blueprint image is on Docker Hub. One on a registry Soldeck pulls through a repository in the
  // project would need that repository approved first, which a launch does not ask: the server refuses it.
  const pullThroughHost = parsed.ok ? pullThroughRegistry(parsed.reference.registry)?.host ?? null : null;
  const pullThrough = pullThroughHost
    ? `A Blueprint launch cannot deploy an image from ${pullThroughHost}: it would need a repository in your project that the launch does not create.`
    : null;
  return (
    <section className="grid gap-1.5 rounded-lg border border-border bg-muted/20 p-3 text-xs" data-testid="blueprint-image">
      <h3 className="font-semibold text-foreground">Application image</h3>
      <p className="break-all font-mono text-foreground">{image.reference}</p>
      {projectId && read.state === 'loading' && (
        <p className="flex items-center gap-1.5 text-muted-foreground">
          <LoaderCircle className="size-3 animate-spin" aria-hidden="true" /> Checking what this tag runs now…
        </p>
      )}
      {projectId && read.state === 'done' && (
        <>
          <p className="break-all font-mono text-muted-foreground">Now: {resolvedPreview(image.reference, read.value)}</p>
          {lacksCloudRunPlatform(read.value) && (
            <p className="text-destructive">This tag has no linux/amd64 version, which Cloud Run needs.</p>
          )}
        </>
      )}
      {projectId && read.state === 'failed' && <p className="text-destructive">{read.message}</p>}
      {pullThrough && <p className="text-destructive" data-testid="image-pull-through">{pullThrough}</p>}
      <p className="text-muted-foreground">
        {image.deployOnLaunch
          ? `Soldeck pins this tag to its digest when you launch, and deploys it to ${target} once `
            + (afterDatabase ? 'the service is connected to the database.' : 'the service is set up.')
          : `The launch does not deploy it: the image needs settings only you can give first (see the steps below). Then deploy it to ${target} from the service page; Soldeck pins the tag to its digest.`}
      </p>
    </section>
  );
}
