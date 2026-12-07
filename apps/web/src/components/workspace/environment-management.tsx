'use client';

/**
 * Lists all Environments of the current GCP project in Project settings, to create or rename them
 * and jump to each environment's own settings (where protection, teardown, and deletion live).
 * Environments are Soldeck's own records, so nothing here is gated on a Google permission.
 */
import { useCallback, useEffect, useId, useMemo, useRef, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowUpRight, Layers, LoaderCircle, Lock, Pencil, Plus, Settings2, ShieldCheck } from 'lucide-react';
import type { ProtectionTier } from '@soldeck/core';
import { GatedButton } from '@/components/ui/gated-button';
import { Button, buttonVariants } from '@/components/ui/button';
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { errorMessage, fetchJson, isAbortError, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { workspaceHref } from '@/lib/workspace-urls';
import { NewEnvironmentDialog } from './new-environment-dialog';
import { InlineAlert, Panel, SectionHeader } from './primitives';
import { useWorkspace } from './workspace-context';

export interface ProjectEnvironmentItem {
  id: string;
  organizationId: string;
  applicationId: string;
  cloudTargetId: string;
  name: string;
  protectionTier: ProtectionTier;
  applicationName: string;
  isDefault: boolean;
}

function ProtectedBadge() {
  return (
    <span
      title="Protected environment: changes to GCP resources wait for typed confirmation."
      className="inline-flex h-[20px] shrink-0 items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-1.5 text-[11px] font-medium text-warning"
    >
      <ShieldCheck size={11} aria-hidden="true" className="text-warning" />
      Protected
    </span>
  );
}

function rowDisambiguators(environments: readonly ProjectEnvironmentItem[], projectId: string): Map<string, string> {
  const counts = new Map<string, number>();
  for (const env of environments) counts.set(env.name, (counts.get(env.name) ?? 0) + 1);
  const map = new Map<string, string>();
  for (const env of environments) {
    if ((counts.get(env.name) ?? 0) < 2) continue;
    const sameGroup = environments.filter(other => other.name === env.name && other.applicationName === env.applicationName);
    map.set(
      env.id,
      env.applicationName && env.applicationName !== projectId && sameGroup.length === 1
        ? env.applicationName
        : env.id.slice(0, 8),
    );
  }
  return map;
}

export function EnvironmentManagement({ disconnected = false }: { disconnected?: boolean }) {
  const { scope = 'environment', environment, target, notify, locked, lockReason } = useWorkspace();
  const isProjectScope = scope === 'project';
  const router = useRouter();
  const renameInputId = useId();

  const [environments, setEnvironments] = useState<ProjectEnvironmentItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [loadError, setLoadError] = useState('');

  const [creating, setCreating] = useState(false);

  const [renaming, setRenaming] = useState<ProjectEnvironmentItem | null>(null);
  const [renameValue, setRenameValue] = useState('');
  const [renamePending, setRenamePending] = useState(false);
  const [renameError, setRenameError] = useState('');

  const listControllerRef = useRef<AbortController | null>(null);

  const loadEnvironments = useCallback(async () => {
    listControllerRef.current?.abort();
    const controller = new AbortController();
    listControllerRef.current = controller;
    setLoading(true);
    setLoadError('');
    try {
      const data = await fetchJson<{ environments: ProjectEnvironmentItem[] }>(
        `/api/cloud-targets/${encodeURIComponent(target.id)}/environments`,
        { signal: controller.signal },
      );
      if (controller.signal.aborted) return;
      setEnvironments(Array.isArray(data.environments) ? data.environments : []);
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err)) {
        setLoadError(errorMessage(err, 'Could not load the environments for this project.'));
      }
    } finally {
      if (!controller.signal.aborted) {
        setLoading(false);
      }
    }
  }, [target.id]);

  useEffect(() => {
    void loadEnvironments();
    return () => {
      listControllerRef.current?.abort();
    };
  }, [loadEnvironments, environment.id, environment.name, environment.protectionTier]);

  const disambiguators = useMemo(
    () => rowDisambiguators(environments, target.projectId),
    [environments, target.projectId],
  );

  const createReason = disconnected ? 'Reconnect this GCP project from Projects to create an environment.' : null;

  function openRename(env: ProjectEnvironmentItem) {
    if (disconnected) return;
    setRenaming(env);
    setRenameValue(env.name);
    setRenameError('');
  }

  function closeRename() {
    if (renamePending) return;
    setRenaming(null);
    setRenameValue('');
    setRenameError('');
  }

  async function submitRename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disconnected || !renaming || renamePending) return;
    const trimmed = renameValue.trim();
    if (!trimmed || trimmed.length > 100 || trimmed === renaming.name) return;
    setRenamePending(true);
    setRenameError('');
    try {
      await sendWithOverrides<ProjectEnvironmentItem>(
        `/api/environments/${encodeURIComponent(renaming.id)}`,
        { name: trimmed },
        { method: 'PATCH' },
      );
      const previousName = renaming.name;
      setRenaming(null);
      setRenameValue('');
      notify({
        tone: 'success',
        title: 'Environment renamed',
        description: `Renamed ${previousName} to ${trimmed}.`,
      });
      await loadEnvironments();
      router.refresh();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setRenameError(errorMessage(failure, 'Could not rename the environment. Try again.'));
    } finally {
      setRenamePending(false);
    }
  }

  const trimmedRename = renameValue.trim();
  const canSubmitRename = Boolean(
    renaming && !renamePending && trimmedRename.length >= 1 && trimmedRename.length <= 100 && trimmedRename !== renaming.name,
  );

  return (
    <section className="grid gap-3" aria-label="Environments">
      <SectionHeader
        title="Environments"
        icon={<Layers size={15} className="text-muted-foreground" aria-hidden="true" />}
        description="Manage the environments in this project."
        actions={(
          <GatedButton type="button" size="sm" variant="outline" reason={createReason} onClick={() => setCreating(true)}>
            <Plus size={14} aria-hidden="true" />
            New environment
          </GatedButton>
        )}
      />

      <Panel className="overflow-hidden">
        {loading && environments.length === 0 ? (
          <div className="flex items-center gap-2 px-4 py-4 text-xs text-muted-foreground" role="status">
            <LoaderCircle size={14} className="animate-spin" aria-hidden="true" />
            Loading environments…
          </div>
        ) : loadError && environments.length === 0 ? (
          <div className="grid gap-3 p-4">
            <InlineAlert>{loadError}</InlineAlert>
            <div>
              <Button type="button" size="sm" variant="outline" onClick={() => void loadEnvironments()}>
                Try again
              </Button>
            </div>
          </div>
        ) : environments.length === 0 ? (
          <p className="px-4 py-4 text-xs text-muted-foreground">No environments found for this project.</p>
        ) : (
          <ul className="divide-y divide-border">
            {environments.map(env => {
              const isCurrent = !isProjectScope && env.id === environment.id;
              const isProtected = env.protectionTier === 'protected';
              const suffix = disambiguators.get(env.id);

              const disconnectedReason = disconnected ? 'Reconnect this project first.' : null;
              const lockedReason = env.id === environment.id && locked
                ? (lockReason ?? 'Another change to this environment is in progress.')
                : null;

              const renameDisabledReason = (disconnected ? 'Reconnect this GCP project from Projects to rename this environment.' : null)
                ?? lockedReason;
              const rowReasons = [
                ...new Set([disconnectedReason, lockedReason].filter((item): item is string => Boolean(item))),
              ];

              return (
                <li key={env.id} className="flex flex-wrap items-center justify-between gap-x-4 gap-y-2.5 px-4 py-3">
                  <div className="min-w-0 flex-1 basis-56">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="truncate font-mono text-[13px] font-medium text-foreground">{env.name}</span>
                      {suffix && (
                        <span className="truncate font-mono text-[11px] text-muted-foreground">{suffix}</span>
                      )}
                      {isCurrent && (
                        <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                          Current
                        </span>
                      )}
                      {env.isDefault && (
                        <span className="rounded-md border border-border bg-background px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">
                          Default
                        </span>
                      )}
                      {isProtected && <ProtectedBadge />}
                    </div>
                    {rowReasons.length > 0 && (
                      <div className="mt-1.5 grid gap-1">
                        {rowReasons.map(reason => (
                          <p key={reason} className="flex items-start gap-1.5 text-xs text-muted-foreground" role="status">
                            <Lock size={12} className="mt-0.5 shrink-0" aria-hidden="true" />
                            <span>{reason}</span>
                          </p>
                        ))}
                      </div>
                    )}
                  </div>

                  <div className="flex flex-wrap items-center gap-2">
                    {!isCurrent && (
                      <Link
                        href={workspaceHref(target.id, env.id)}
                        className={buttonVariants({ variant: 'outline', size: 'xs' })}
                      >
                        Open
                        <ArrowUpRight size={12} aria-hidden="true" />
                      </Link>
                    )}
                    <Link
                      href={workspaceHref(target.id, env.id, { tab: 'settings', section: 'environment' })}
                      aria-label={`Settings for ${env.name}`}
                      title="Open this environment's settings: general details, change protection, and the danger zone."
                      className={buttonVariants({ variant: 'outline', size: 'xs' })}
                    >
                      <Settings2 size={12} aria-hidden="true" />
                      Settings
                    </Link>
                    <GatedButton
                      type="button"
                      variant="outline"
                      size="xs"
                      reason={renameDisabledReason}
                      aria-label={`Rename ${env.name}`}
                      onClick={() => openRename(env)}
                    >
                      <Pencil size={12} aria-hidden="true" />
                      Rename
                    </GatedButton>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
        {loadError && environments.length > 0 && (
          <div className="border-t border-border p-3">
            <InlineAlert>{loadError}</InlineAlert>
          </div>
        )}
      </Panel>

      <Dialog open={renaming !== null} onOpenChange={next => { if (!next) closeRename(); }}>
        <DialogContent>
          {renaming && (
            <form onSubmit={submitRename} className="grid gap-4">
              <DialogHeader>
                <DialogTitle>Rename environment</DialogTitle>
                <DialogDescription>
                  Rename <span className="font-mono text-foreground">{renaming.name}</span> in{' '}
                  <span className="font-mono text-foreground">{target.projectId}</span>. Resources in GCP are not renamed.
                </DialogDescription>
              </DialogHeader>

              <div className="grid gap-1.5">
                <label htmlFor={renameInputId} className="block text-xs font-medium text-muted-foreground">
                  Environment name
                </label>
                <Input
                  id={renameInputId}
                  name="environment-name"
                  value={renameValue}
                  onChange={event => setRenameValue(event.target.value)}
                  minLength={1}
                  maxLength={100}
                  required
                  disabled={renamePending}
                  autoComplete="off"
                  spellCheck={false}
                  className="font-mono md:text-[13px]"
                />
              </div>

              {renameError && <InlineAlert>{renameError}</InlineAlert>}

              <DialogFooter>
                <DialogClose render={<Button type="button" variant="outline" disabled={renamePending} />}>
                  Cancel
                </DialogClose>
                <Button type="submit" disabled={!canSubmitRename} aria-busy={renamePending || undefined}>
                  {renamePending && <LoaderCircle className="animate-spin" aria-hidden="true" />}
                  {renamePending ? 'Saving…' : 'Save name'}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      {!createReason && (
        <NewEnvironmentDialog
          open={creating}
          onOpenChange={setCreating}
          targetId={target.id}
          projectId={target.projectId}
          onCreated={created => {
            setCreating(false);
            router.push(isProjectScope ? workspaceHref(target.id, created.id) : workspaceHref(target.id, created.id, { tab: 'settings' }));
          }}
        />
      )}
    </section>
  );
}
