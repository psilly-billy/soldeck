'use client';

/**
 * The image field of every deploy-from-image form. Accepts an Artifact Registry image by tag or
 * digest and public Docker Hub, ghcr.io and quay.io images (`nginx:1.27`, `n8nio/n8n:latest`,
 * `ghcr.io/owner/name:tag`). For ghcr.io and quay.io it says, before anything is deployed, that
 * Soldeck pulls the image through a small Artifact Registry repository in the project, and what that
 * costs (`pullThroughNotice`). Once a repository is
 * typed it lists the repository's tags, newest first, and shows what will run before anything is
 * deployed: "nginx:1.27 → digest sha256:ab12cd34ef56… (linux/amd64)". The form sends that digest with
 * the deploy (`expectedDigest`); Soldeck resolves the tag again and refuses the deploy when the tag
 * points elsewhere now, so what runs is what was shown. Nothing moves when the tag moves later.
 *
 * Only reads (`lib/image-api.ts`). The page checks the reference with the same rules as the server
 * (`lib/image-reference.ts`), and shows the server's plain message as it is when a read fails.
 */
import { useEffect, useId, useLayoutEffect, useRef, useState } from 'react';
import { LoaderCircle } from 'lucide-react';
import { cn } from 'cn';
import { Input } from '@/components/ui/input';
import { fetchImageTags, ImageApiError, resolveImage, type ImageTagList, type ResolvedImage } from '@/lib/image-api';
import { IMAGE_EXAMPLES } from '@/lib/image-reference';
import {
  defaultTagNote, lacksCloudRunPlatform, pickerLookup, pinnedPreview, pullThroughNotice, referenceWithTag, resolvedPreview, tagUpdatedLabel,
} from './image-picker-model';

type Read<T> =
  | { state: 'idle' }
  | { state: 'loading'; key: string }
  | { state: 'done'; key: string; value: T }
  | { state: 'failed'; key: string; message: string; rateLimited: boolean };

const DEFAULT_DEBOUNCE_MS = 400;

function failure(error: unknown, fallback: string): { message: string; rateLimited: boolean } {
  if (error instanceof ImageApiError) return { message: error.message, rateLimited: error.rateLimited };
  return { message: fallback, rateLimited: false };
}

function useRead<T>(key: string | null, load: (key: string, signal: AbortSignal) => Promise<T>, debounceMs: number,
  fallback: string, generation = 0): [Read<T>, () => void] {
  const [read, setRead] = useState<Read<T>>({ state: 'idle' });
  const [attempt, setAttempt] = useState(0);
  const cache = useRef(new Map<string, T>());
  const cachedGeneration = useRef(generation);
  const loader = useRef(load);
  loader.current = load;

  useEffect(() => {
    // A new generation (the form learned the tag moved): every kept answer is read again.
    if (cachedGeneration.current !== generation) {
      cachedGeneration.current = generation;
      cache.current.clear();
    }
    if (!key) {
      setRead({ state: 'idle' });
      return;
    }
    const cached = cache.current.get(key);
    if (cached !== undefined) {
      setRead({ state: 'done', key, value: cached });
      return;
    }
    const controller = new AbortController();
    setRead({ state: 'loading', key });
    const timer = setTimeout(() => {
      loader.current(key, controller.signal).then(value => {
        if (controller.signal.aborted) return;
        cache.current.set(key, value);
        setRead({ state: 'done', key, value });
      }, error => {
        if (controller.signal.aborted) return;
        setRead({ state: 'failed', key, ...failure(error, fallback) });
      });
    }, debounceMs);
    return () => {
      clearTimeout(timer);
      controller.abort();
    };
  }, [key, debounceMs, fallback, attempt, generation]);

  return [read, () => setAttempt(value => value + 1)];
}

export function ImagePicker({
  value, onChange, projectId, region, label = 'Image to deploy', onResolved, debounceMs = DEFAULT_DEBOUNCE_MS, className, disabled, recheck = 0,
}: {
  value: string;
  onChange(value: string): void;
  /** Soldeck's id of the connected project: the reads run with its access checks. */
  projectId: string;
  /** The region the image is deployed to: where a ghcr.io or quay.io image is pulled through. */
  region?: string | null;
  label?: string;
  /** The digest the typed tag resolves to now, or null while unknown. */
  onResolved?(resolved: ResolvedImage | null): void;
  debounceMs?: number;
  className?: string;
  disabled?: boolean;
  /**
   * Raise it to look the tag up again, without the kept answer: the form does so when the server
   * refused a deploy because the tag points to another image now, so "Will run" shows the new digest.
   */
  recheck?: number;
}) {
  const inputId = useId();
  const hintId = `${inputId}-hint`;
  const lookup = pickerLookup(value);
  const [tags, retryTags] = useRead<ImageTagList>(lookup.tagsFor,
    (repository, signal) => fetchImageTags(repository, projectId, signal), debounceMs, 'Could not list the tags. Try again.');
  const [resolved, retryResolve] = useRead<ResolvedImage>(lookup.resolve,
    (reference, signal) => resolveImage(reference, projectId, signal, region), debounceMs, 'Could not check this image. Try again.', recheck);

  const resolvedValue = resolved.state === 'done' ? resolved.value : null;
  const reported = useRef<ResolvedImage | null>(null);
  const report = useRef(onResolved);
  report.current = onResolved;
  // Before the browser shows "Will run: …": the form must hold that digest by the time a person can
  // click Deploy, or the deploy would go out without it (a layout effect runs before paint, and the
  // form's own update from it lands in the same pass).
  useLayoutEffect(() => {
    if (reported.current === resolvedValue) return;
    reported.current = resolvedValue;
    report.current?.(resolvedValue);
  }, [resolvedValue]);

  const note = lookup.reference ? defaultTagNote(lookup.reference) : null;
  const pullThrough = pullThroughNotice(lookup.reference, region, resolvedValue?.pullThrough ?? null);

  return (
    <div className={cn('grid min-w-0 gap-2', className)} data-testid="image-picker">
      <label htmlFor={inputId} className="text-[13px] font-medium text-foreground">{label}</label>
      <Input id={inputId} value={value} onChange={event => onChange(event.target.value)} disabled={disabled}
        autoComplete="off" autoCapitalize="none" spellCheck={false} aria-describedby={hintId}
        aria-invalid={lookup.problem ? true : undefined}
        placeholder="us-docker.pkg.dev/cloudrun/container/hello" className="font-mono text-[13px]" />
      <p id={hintId} className="text-xs leading-relaxed text-muted-foreground">
        An Artifact Registry image or a public image from Docker Hub, ghcr.io or quay.io, by tag or digest, for example {IMAGE_EXAMPLES}.
        Soldeck pins a tag to its digest when you deploy.
      </p>

      {lookup.problem && <p className="text-xs text-destructive" role="alert" data-testid="image-problem">{lookup.problem}</p>}
      {note && <p className="text-xs text-muted-foreground">{note}</p>}
      {pullThrough && <p className="text-xs leading-relaxed text-muted-foreground" data-testid="image-pull-through">{pullThrough}</p>}

      {lookup.reference?.digest && (
        <p className="break-all text-xs text-muted-foreground" data-testid="image-preview">{pinnedPreview(lookup.reference)}</p>
      )}
      {lookup.resolve && (
        <div className="text-xs" data-testid="image-preview" aria-live="polite">
          {resolved.state === 'loading' && (
            <p className="flex items-center gap-1.5 text-muted-foreground">
              <LoaderCircle className="size-3 animate-spin" aria-hidden="true" /> Checking what {value.trim()} runs…
            </p>
          )}
          {resolved.state === 'done' && (
            <>
              <p className="break-all font-mono text-foreground">
                <span className="font-sans font-medium">Will run: </span>{resolvedPreview(value, resolved.value)}
              </p>
              {lacksCloudRunPlatform(resolved.value) && (
                <p className="mt-1 text-destructive">
                  This image has no linux/amd64 version, which Cloud Run needs. Choose another tag.
                </p>
              )}
            </>
          )}
          {resolved.state === 'failed' && (
            <p className="text-destructive">
              {resolved.message}{' '}
              <button type="button" className="underline" onClick={retryResolve}>Check again</button>
            </p>
          )}
        </div>
      )}

      {lookup.tagsFor && (
        <TagList read={tags} onRetry={retryTags} onPick={tag => onChange(referenceWithTag(value, tag))}
          current={lookup.reference?.defaultTag ? null : lookup.reference?.tag ?? null} disabled={disabled} />
      )}
    </div>
  );
}

function TagList({ read, onRetry, onPick, current, disabled }: {
  read: Read<ImageTagList>; onRetry(): void; onPick(tag: string): void; current: string | null; disabled?: boolean;
}) {
  if (read.state === 'idle') return null;
  if (read.state === 'loading') {
    return (
      <p className="flex items-center gap-1.5 text-xs text-muted-foreground" data-testid="tag-list-loading">
        <LoaderCircle className="size-3 animate-spin" aria-hidden="true" /> Loading tags…
      </p>
    );
  }
  if (read.state === 'failed') {
    return (
      <p className={cn('text-xs', read.rateLimited ? 'text-warning' : 'text-destructive')} data-testid="tag-list-error">
        {read.rateLimited ? 'Tags are not available right now: ' : 'Tags could not be listed: '}
        {read.message} You can still type a tag.{' '}
        <button type="button" className="underline" onClick={onRetry}>Try again</button>
      </p>
    );
  }
  const { tags } = read.value;
  if (tags.length === 0) {
    return <p className="text-xs text-muted-foreground" data-testid="tag-list-empty">This repository has no tags. Type a digest instead.</p>;
  }
  return (
    <div className="grid gap-1" data-testid="tag-list">
      <p className="text-xs font-medium text-foreground">Tags, newest first</p>
      <ul className="grid max-h-48 gap-0.5 overflow-y-auto rounded-md border border-border p-1" aria-label="Tags, newest first">
        {tags.map(tag => {
          const updated = tagUpdatedLabel(tag);
          return (
            <li key={tag.tag}>
              <button type="button" disabled={disabled} onClick={() => onPick(tag.tag)}
                aria-pressed={current === tag.tag}
                className={cn('flex w-full items-center justify-between gap-3 rounded px-2 py-1 text-left text-xs hover:bg-muted/60',
                  current === tag.tag && 'bg-primary/10')}>
                <span className="truncate font-mono text-foreground">{tag.tag}</span>
                {updated && <span className="shrink-0 text-muted-foreground">{updated}</span>}
              </button>
            </li>
          );
        })}
      </ul>
    </div>
  );
}
