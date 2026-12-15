'use client';

/**
 * The typed-phrase approval of a live item (a structural change or a teardown waiting for
 * approval in a Protected environment, or one that reviews its changes). Used by the live
 * activity cards.
 */
import { useId, useState, type FormEvent } from 'react';
import { LoaderCircle, ShieldAlert, TriangleAlert } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { errorMessage, isOverrideCancelled } from '@/lib/api';
import type { LiveItem } from './model';
import { InlineAlert } from './primitives';
import { useWorkspace } from './workspace-context';

/**
 * Typed-phrase approval for an item whose `confirmation` is set. The action
 * stays disabled until the phrase matches exactly.
 */
export function ConfirmationForm({ item, className }: { item: LiveItem; className?: string }) {
  const { confirmLiveItem, discardLiveItem } = useWorkspace();
  const [text, setText] = useState('');
  const [pending, setPending] = useState(false);
  const [discarding, setDiscarding] = useState(false);
  const [error, setError] = useState('');
  const inputId = useId();
  const promptId = useId();
  const confirmation = item.confirmation;
  if (!confirmation) return null;

  // No phrase: one click approves (a Standard environment that reviews its changes).
  const matches = confirmation.phrase === null || text === confirmation.phrase;
  const Icon = confirmation.destructive ? TriangleAlert : ShieldAlert;

  // A waiting structural change or teardown can also be discarded: nothing reaches Google Cloud.
  const isTeardown = item.source === 'teardown';
  const canDiscard = discardLiveItem !== undefined && (isTeardown
    ? Boolean(confirmation.planDigest)
    : item.source === 'change' && Boolean(confirmation.approval?.previewToken));

  async function discard() {
    if (pending || discarding || !discardLiveItem) return;
    setDiscarding(true);
    setError('');
    try {
      await discardLiveItem(item);
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, isTeardown ? 'Could not discard the teardown. Try again.' : 'Could not discard the change. Try again.'));
    } finally {
      setDiscarding(false);
    }
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (!matches || pending || discarding) return;
    setPending(true);
    setError('');
    try {
      await confirmLiveItem(item, text);
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not confirm. Try again.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <form
      onSubmit={submit}
      className={cn(
        'grid min-w-0 content-start gap-3 rounded-xl border p-3.5',
        confirmation.destructive
          ? 'border-destructive/25 bg-destructive/[0.05]'
          : 'border-warning/30 bg-warning/[0.07]',
        className,
      )}
    >
      <div className="flex items-start gap-2.5">
        <Icon
          size={15}
          className={cn('mt-0.5 shrink-0', confirmation.destructive ? 'text-destructive' : 'text-warning')}
          aria-hidden="true"
        />
        <p id={promptId} className="min-w-0 text-[13px] leading-relaxed text-foreground">{confirmation.prompt}</p>
      </div>
      <div className="grid gap-1.5">
        {confirmation.phrase !== null && (
          <label htmlFor={inputId} className="block text-xs font-medium text-muted-foreground">
            Type{' '}
            <code className="rounded-md border border-border bg-card px-1 py-0.5 font-mono text-[11.5px] text-foreground">
              {confirmation.phrase}
            </code>
            {' '}to confirm
          </label>
        )}
        <div className="flex flex-wrap items-center gap-2">
          {confirmation.phrase !== null && <Input
            id={inputId}
            data-confirm-phrase=""
            name={`confirm-${item.recordId}`}
            value={text}
            onChange={event => setText(event.target.value)}
            disabled={pending}
            aria-describedby={promptId}
            autoComplete="off"
            autoCorrect="off"
            autoCapitalize="none"
            spellCheck={false}
            data-1p-ignore=""
            data-lpignore="true"
            data-form-type="other"
            className="min-w-0 flex-1 basis-40 border-border bg-card font-mono md:text-[13px]"
          />}
          <Button
            type="submit"
            variant={confirmation.destructive ? 'destructive' : 'default'}
            disabled={!matches || pending || discarding}
            aria-busy={pending || undefined}
            className={cn(confirmation.destructive && 'border-destructive/30')}
          >
            {pending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
            {pending ? 'Confirming…' : confirmation.actionLabel}
          </Button>
          {canDiscard && (
            <Button
              type="button"
              variant="outline"
              onClick={() => void discard()}
              disabled={pending || discarding}
              aria-busy={discarding || undefined}
            >
              {discarding && <LoaderCircle className="animate-spin" aria-hidden="true" />}
              {discarding ? 'Discarding…' : isTeardown ? 'Discard this teardown' : 'Discard this change'}
            </Button>
          )}
        </div>
        {canDiscard && (
          <p className="text-xs text-muted-foreground">
            {isTeardown
              ? 'Discarding drops this destroy preview. Nothing is destroyed, and the environment is free for other changes.'
              : 'Discarding drops this preview. Nothing changes in Google Cloud, and the environment is free for other changes.'}
          </p>
        )}
      </div>
      {error && <InlineAlert>{error}</InlineAlert>}
    </form>
  );
}

