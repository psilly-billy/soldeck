'use client';

import { useId, useState, type FormEvent } from 'react';
import { Shield, ShieldCheck } from 'lucide-react';
import { cn } from 'cn';
import type { Environment, ProtectionTier } from '@soldeck/core';
import { Sensitive } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';

export const TIERS: { value: ProtectionTier; title: string; description: string; icon: typeof Shield }[] = [
  {
    value: 'standard',
    title: 'Standard',
    description: 'You choose below whether changes wait for you at their preview. Ordinary changes need no typed environment name; tearing down the environment still asks for its name. Best for development and sandboxes.',
    icon: Shield,
  },
  {
    value: 'protected',
    title: 'Protected',
    description: 'Every change to resources and every teardown waits at its preview until you type the environment name. Rollbacks, traffic moves '
      + 'and project-wide changes ask too, and databases get deletion protection.',
    icon: ShieldCheck,
  },
];

/** The text of the "review changes to resources" choice, shared with the environment settings. */
export const REVIEW_CHANGES_LABEL = 'Review changes to resources before they are applied';
export const REVIEW_CHANGES_HELP = 'Each change to resources, and a teardown, stops at its preview, which names everything it will change in Google Cloud '
  + '(including APIs it turns on). Nothing changes until you choose Apply change, and you can discard the change instead. When off, a change applies as soon as its preview is ready, '
  + 'unless it would undo something changed outside Soldeck: that change always waits for you. '
  + 'Deploys, rollbacks, traffic moves and new secret values show what they do before you send them, so they run when you send them; '
  + 'a Protected environment also asks for its name.';

/**
 * Creates an environment in a project through `POST /api/cloud-targets/{id}/environments`.
 * Anyone signed in may pick either tier: it only changes Soldeck's records.
 */
export function NewEnvironmentDialog({ open, onOpenChange, targetId, projectId, onCreated }: {
  open: boolean;
  onOpenChange: (open: boolean) => void;
  targetId: string;
  projectId: string;
  onCreated: (environment: Environment) => void;
}) {
  const nameId = useId();
  const [name, setName] = useState('');
  const [tier, setTier] = useState<ProtectionTier>('standard');
  const [reviewChanges, setReviewChanges] = useState(true);
  const reviewId = useId();
  const [pending, setPending] = useState(false);
  const [error, setError] = useState('');

  function handleOpenChange(next: boolean) {
    if (pending) return;
    if (!next) {
      setName('');
      setTier('standard');
      setReviewChanges(true);
      setError('');
    }
    onOpenChange(next);
  }

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (pending || !name.trim()) return;
    setPending(true);
    setError('');
    try {
      // Reviewing off asks "Are you sure?" (review_changes_off), as it does in the environment's settings.
      const environment = await sendWithOverrides<Environment>(
        `/api/cloud-targets/${encodeURIComponent(targetId)}/environments`,
        { name: name.trim(), protectionTier: tier, reviewChanges: tier === 'protected' || reviewChanges },
      );
      onCreated(environment);
    } catch (err) {
      if (!isOverrideCancelled(err)) setError(errorMessage(err, 'Could not create the environment. Try again.'));
      setPending(false);
    }
  }

  return (
    <Dialog open={open} onOpenChange={handleOpenChange}>
      <DialogContent>
        <form onSubmit={submit} className="grid gap-4">
          <DialogHeader>
            <DialogTitle>New environment</DialogTitle>
            <DialogDescription>
              Adds an environment to <span className="font-mono text-foreground"><Sensitive value={projectId} what="project ID" kind="project-id" /></span>. Resources you create in it
              live in the same GCP project.
            </DialogDescription>
          </DialogHeader>
          <label htmlFor={nameId} className="grid gap-1.5 text-[13px] font-medium text-foreground">
            Name
            <Input
              id={nameId}
              value={name}
              onChange={event => setName(event.target.value)}
              placeholder="staging"
              maxLength={100}
              autoComplete="off"
              required
              disabled={pending}
            />
          </label>
          <div role="radiogroup" aria-label="Protection" className="grid gap-2">
            {TIERS.map(option => {
              const selected = tier === option.value;
              const disabled = pending;
              const Icon = option.icon;
              return (
                <button
                  key={option.value}
                  type="button"
                  role="radio"
                  aria-checked={selected}
                  disabled={disabled}
                  onClick={() => setTier(option.value)}
                  className={cn(
                    'flex items-start gap-3 rounded-xl border p-3 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60',
                    selected ? 'border-primary/50 bg-primary/[0.06]' : 'border-border hover:bg-muted/60',
                  )}
                >
                  <Icon size={16} className={cn('mt-0.5 shrink-0', selected ? 'text-primary' : 'text-muted-foreground')} aria-hidden="true" />
                  <span className="min-w-0">
                    <span className="block text-[13px] font-medium text-foreground">{option.title}</span>
                    <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">{option.description}</span>
                  </span>
                </button>
              );
            })}
          </div>
          <label htmlFor={reviewId} className="flex items-start gap-3 rounded-xl border border-border p-3 text-left">
            <input
              id={reviewId}
              type="checkbox"
              className="mt-0.5 size-4 shrink-0 accent-primary"
              checked={tier === 'protected' || reviewChanges}
              disabled={pending || tier === 'protected'}
              onChange={event => setReviewChanges(event.target.checked)}
            />
            <span className="min-w-0">
              <span className="block text-[13px] font-medium text-foreground">{REVIEW_CHANGES_LABEL}</span>
              <span className="mt-0.5 block text-xs leading-relaxed text-muted-foreground">{REVIEW_CHANGES_HELP}</span>
            </span>
          </label>
          {error && (
            <p role="alert" className="rounded-xl border border-destructive/25 bg-destructive/[0.06] px-3 py-2 text-[13px] text-destructive">
              {error}
            </p>
          )}
          <DialogFooter>
            <Button type="button" variant="outline" disabled={pending} onClick={() => handleOpenChange(false)}>Cancel</Button>
            <Button type="submit" disabled={pending || !name.trim()} aria-busy={pending || undefined}>
              {pending ? 'Creating…' : 'Create environment'}
            </Button>
          </DialogFooter>
        </form>
      </DialogContent>
    </Dialog>
  );
}
