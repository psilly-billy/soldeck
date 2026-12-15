'use client';

/**
 * Adds a new version to a Secret ("Set value" for the first one, "Rotate" after that).
 * External Secrets go through a day-2 Operation; Managed Secrets go through the Secret's own
 * route, which writes the version and records it (with a structural change only when a Service or
 * Job uses the Secret). Either way the plaintext only ever travels to Secret Manager.
 */
import { useId, useState, type FormEvent } from 'react';
import { Eye, EyeOff, KeyRound, LoaderCircle } from 'lucide-react';
import { cn } from 'cn';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import { errorMessage, isOverrideCancelled } from '@/lib/api';
import { secretNeedsValue, type WorkspaceResource } from './model';
import { InlineAlert, OriginBadge } from './primitives';
import { SheetHeading, useLastPresent } from './resource-form-sheet';
import { specList } from './resource-list';
import { useWorkspace } from './workspace-context';

const MAX_SECRET_BYTES = 65536;

function RotateForm({ resource, submitting, setSubmitting }: {
  resource: WorkspaceResource;
  submitting: boolean;
  setSubmitting: (submitting: boolean) => void;
}) {
  const { rotate, runOperation, saveResource, locked, lockReason } = useWorkspace();
  const [value, setValue] = useState('');
  const [visible, setVisible] = useState(false);
  const [error, setError] = useState('');
  const inputId = useId();
  const hintId = useId();

  const isManaged = resource.origin === 'managed';
  // A Managed Secret's new version is recorded through a structural plan, which needs the Environment lock.
  const blocked = isManaged && locked;
  const tooLarge = new TextEncoder().encode(value).length > MAX_SECRET_BYTES;
  // A Secret with no value yet gets its first one: "Set value" reads truer than "Rotate".
  const firstValue = secretNeedsValue(resource);

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (submitting || blocked || !value || tooLarge) return;
    setSubmitting(true);
    setError('');
    try {
      if (isManaged) {
        await saveResource('secret', {
          name: resource.name,
          boundWorkloads: specList(resource.managed?.spec?.boundWorkloads),
          value,
        });
      } else {
        await runOperation({
          operationType: 'external_secret_rotate',
          externalResourceId: resource.id,
          secretValue: value,
        });
      }
      rotate(null);
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not add the Secret version. Try again.'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <form onSubmit={event => void submit(event)} className="flex min-h-0 flex-1 flex-col">
      <SheetHeading
        className="border-b border-border px-6 py-5 pr-16"
        icon={<KeyRound size={17} strokeWidth={1.8} aria-hidden="true" />}
        title={(
          <span className="flex flex-wrap items-center gap-x-2 gap-y-1">
            <span className="min-w-0 break-words">{firstValue ? 'Set value for' : 'Rotate'} <span className="font-mono">{resource.name}</span></span>
            <OriginBadge origin={resource.origin} />
          </span>
        )}
        description={firstValue
          ? 'Store the first value of this Secret in Secret Manager. Bound Services and Jobs can use it once it is applied.'
          : 'Add a new version of this Secret in Secret Manager. Earlier versions stay in place.'}
      />

      <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
        <div className="grid gap-5">
          {error && <InlineAlert title="The version was not added">{error}</InlineAlert>}
          {blocked && (
            <InlineAlert tone="warning" title="Changes are paused">
              {lockReason} You can {firstValue ? 'set the value of' : 'rotate'} this Secret once that finishes.
            </InlineAlert>
          )}

          <div className="grid gap-1.5">
            <label htmlFor={inputId} className="block text-[13px] font-medium text-foreground">New value</label>
            <div className="relative">
              <Input
                id={inputId}
                type={visible ? 'text' : 'password'}
                value={value}
                onChange={event => setValue(event.target.value)}
                required
                disabled={submitting}
                aria-describedby={hintId}
                aria-invalid={tooLarge || undefined}
                autoComplete="off"
                autoCapitalize="none"
                autoCorrect="off"
                spellCheck={false}
                data-1p-ignore=""
                data-lpignore="true"
                className="pr-9 font-mono text-[13px] md:text-[13px]"
              />
              <button
                type="button"
                onClick={() => setVisible(current => !current)}
                aria-label={visible ? 'Hide value' : 'Show value'}
                aria-pressed={visible}
                title={visible ? 'Hide value' : 'Show value'}
                className="absolute right-1 top-1/2 grid size-6 -translate-y-1/2 place-items-center rounded-lg text-muted-foreground transition-colors hover:bg-muted hover:text-foreground focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring"
              >
                {visible ? <EyeOff size={14} aria-hidden="true" /> : <Eye size={14} aria-hidden="true" />}
              </button>
            </div>
            <span id={hintId} className={cn('text-xs leading-relaxed', tooLarge ? 'text-destructive' : 'text-muted-foreground')}>
              {tooLarge
                ? 'A Secret value can be at most 64 KiB.'
                : 'Stored exactly as entered, including any spaces.'}
            </span>
          </div>

          <InlineAlert tone="info" title="Plaintext goes straight to Secret Manager">
            Soldeck writes the value directly to Secret Manager and never stores it in its database or Activity.
            {isManaged && ' When a Service or Job uses this Secret, Soldeck also prepares a change that gives it the new version. Follow it on the Activity tab.'}
          </InlineAlert>
        </div>
      </div>

      <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border px-6 py-4">
        <Button type="button" variant="ghost" disabled={submitting} onClick={() => rotate(null)}>Cancel</Button>
        <span title={blocked ? lockReason ?? undefined : undefined} className={cn('inline-flex', blocked && 'cursor-not-allowed')}>
          <Button type="submit" disabled={submitting || blocked || !value || tooLarge} aria-busy={submitting || undefined}>
            {submitting && <LoaderCircle className="animate-spin" aria-hidden="true" />}
            {submitting
              ? (firstValue ? 'Saving value…' : 'Rotating…')
              : (firstValue ? 'Set value' : 'Rotate')}
          </Button>
        </span>
      </div>
    </form>
  );
}

/** Narrow right-hand sheet for rotating one Secret. Mounted once by the workspace shell. */
export function RotateSecretSheet() {
  const { rotating, rotate } = useWorkspace();
  const shown = useLastPresent(rotating);
  const [submitting, setSubmitting] = useState(false);
  // Opening the sheet again, even for the same Secret, must never show a previous value.
  const [session, setSession] = useState({ rotating, id: 0 });
  if (rotating !== session.rotating) setSession({ rotating, id: rotating ? session.id + 1 : session.id });

  return (
    <Sheet open={rotating !== null} onOpenChange={open => { if (!open && !submitting) rotate(null); }}>
      <SheetContent className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-md">
        {shown && (
          <RotateForm key={session.id} resource={shown} submitting={submitting} setSubmitting={setSubmitting} />
        )}
      </SheetContent>
    </Sheet>
  );
}
