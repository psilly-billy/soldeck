'use client';

/**
 * Project settings > Connection: the project's name in Soldeck (L9). Soldeck stores the name
 * itself (`cloud_targets.display_name`); renaming never calls GCP, so it is never gated on a Google
 * permission (only a disconnected project blocks it). The change is recorded in Activity as "Rename project".
 */
import { useId, useState, type FormEvent } from 'react';
import { useRouter } from 'next/navigation';
import { Pencil } from 'lucide-react';
import { PROJECT_DISPLAY_NAME_MAX } from '@soldeck/core';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { SensitiveProjectText } from '@/components/sensitive';
import { errorMessage, sendJson } from '@/lib/api';
import { InlineAlert, Panel } from './primitives';
import { useWorkspace } from './workspace-context';

const NAME_PATTERN = /^[\p{L}\p{M}\p{N}][\p{L}\p{M}\p{N} ._()-]*$/u;

/** Why a name cannot be saved, or null when it can. Mirrors the server rule. */
export function projectNameProblem(value: string): string | null {
  const name = value.trim();
  if (!name) return 'Enter a name.';
  if (name.length > PROJECT_DISPLAY_NAME_MAX) return `Use at most ${PROJECT_DISPLAY_NAME_MAX} characters.`;
  if (!NAME_PATTERN.test(name)) return 'Start with a letter or number, and use only letters, numbers, spaces and . _ ( ) -.';
  return null;
}

export function ProjectNameEditor({ disconnected = false }: { disconnected?: boolean }) {
  const { target, notify } = useWorkspace();
  const router = useRouter();
  const inputId = useId();
  const hintId = useId();
  const [editing, setEditing] = useState(false);
  const [value, setValue] = useState(target.displayName);
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');
  // Shown right away after saving, until the page data catches up.
  const [saved, setSaved] = useState<string | null>(null);
  const current = saved ?? target.displayName;
  const reason = disconnected ? 'Reconnect this GCP project from Projects to rename it.' : null;
  const problem = projectNameProblem(value);
  const unchanged = value.trim() === current;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || problem || unchanged || reason) return;
    setPending(true);
    setError('');
    const name = value.trim();
    try {
      await sendJson(`/api/cloud-targets/${encodeURIComponent(target.id)}`, { displayName: name }, { method: 'PATCH' });
      setSaved(name);
      setEditing(false);
      notify({ tone: 'success', title: 'Project renamed', description: `This project is now called ${name} in Soldeck.` });
      router.refresh();
    } catch (failure) {
      setError(errorMessage(failure, 'Could not rename the project. Try again.'));
    } finally {
      setPending(false);
    }
  }

  return (
    <Panel className="grid gap-3 p-4" data-testid="project-name">
      <div className="flex flex-wrap items-start justify-between gap-x-6 gap-y-2">
        <div className="min-w-0 flex-1 basis-56">
          <p className="text-[13px] font-medium text-foreground">Name in Soldeck</p>
          <p className="mt-0.5 text-xs text-muted-foreground">
            How this project is named across Soldeck. Only Soldeck uses it: the GCP project and its ID do not change.
          </p>
          {!editing && <p className="mt-1.5 break-words text-[13px] text-foreground"><SensitiveProjectText text={current} projectId={target.projectId} /></p>}
        </div>
        {!editing && (
          <GatedButton
            type="button"
            size="sm"
            variant="outline"
            reason={reason}
            onClick={() => { setValue(current); setError(''); setEditing(true); }}
          >
            <Pencil size={13} aria-hidden="true" />
            Rename
          </GatedButton>
        )}
      </div>
      {editing && (
        <form onSubmit={submit} className="grid gap-2" noValidate>
          <label htmlFor={inputId} className="text-xs font-medium text-foreground">New name</label>
          <div className="flex flex-wrap items-center gap-2">
            <Input
              id={inputId}
              value={value}
              autoFocus
              maxLength={PROJECT_DISPLAY_NAME_MAX + 20}
              aria-invalid={Boolean(problem) || undefined}
              aria-describedby={hintId}
              onChange={event => setValue(event.target.value)}
              className="min-w-0 flex-1 basis-48"
            />
            <Button type="submit" size="sm" disabled={pending || Boolean(problem) || unchanged}>
              {pending ? 'Saving…' : 'Save'}
            </Button>
            <Button type="button" size="sm" variant="ghost" disabled={pending} onClick={() => { setEditing(false); setError(''); }}>
              Cancel
            </Button>
          </div>
          <p id={hintId} className="text-xs text-muted-foreground" aria-live="polite">
            {problem ?? `Up to ${PROJECT_DISPLAY_NAME_MAX} characters.`}
          </p>
          {error && <InlineAlert title="Not renamed">{error}</InlineAlert>}
        </form>
      )}
    </Panel>
  );
}
