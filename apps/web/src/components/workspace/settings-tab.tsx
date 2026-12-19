'use client';

import { useEffect, useId, useState, type FormEvent, type MouseEvent, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Boxes, Cloud, LoaderCircle, Pencil, RefreshCw, ShieldCheck, SlidersHorizontal } from 'lucide-react';
import { cn } from 'cn';
import { splitVerificationNotes, type ProtectionTier } from '@soldeck/core';
import { Sensitive, SensitiveProjectText, useSensitivePreferences } from '@/components/sensitive';
import { TurnOnNeededApis } from '@/components/turn-on-needed-apis';
import { Button } from '@/components/ui/button';
import { fetchWhenFree } from '@/lib/change-queue';
import { GatedButton } from '@/components/ui/gated-button';
import {
  Dialog, DialogClose, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { errorMessage, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { VERBS } from '@/lib/ui-labels';
import {
  SETTINGS_SECTION_LABELS, projectHref, projectTabForSettingsSection, settingsSectionsFor, workspaceHref,
  type EnvironmentSettingsSection, type ProjectSettingsSection, type WorkspaceScope,
} from '@/lib/workspace-urls';
import { DangerZone } from './danger-zone';
import { REVIEW_CHANGES_HELP, REVIEW_CHANGES_LABEL, TIERS } from './new-environment-dialog';
import { DiscoveryScheduleControls } from './discovery-schedule-controls';
import { EnvironmentManagement } from './environment-management';
import { InlineAlert, Panel, SectionHeader, StatusBadge } from './primitives';
import { statusFromCloudTarget } from './resource-status';
import { StateLocationPanel } from './state-location-panel';
import { RecordsCopiesPanel } from './records-copies-panel';
import { useWorkspace } from './workspace-context';
import { ForeignInstallNotice, foreignInstallCount } from './system-resources';
import { ProjectNameEditor } from './project-name-editor';
import { ImageCleanupPanel } from './image-cleanup-panel';


function Detail({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="grid gap-1 px-4 py-3 sm:grid-cols-[11rem_minmax(0,1fr)] sm:items-center sm:gap-4">
      <dt className="text-xs font-medium text-muted-foreground">{label}</dt>
      <dd className="min-w-0 text-[13px] text-foreground">{children}</dd>
    </div>
  );
}

type SectionId = EnvironmentSettingsSection | ProjectSettingsSection;

/**
 * Left sub-navigation of a Settings tab. Stacks into a row of sub-tabs on narrow screens. Each item
 * is a real link (`?tab=settings&section=…`), so it can be opened in a new tab; a plain click
 * switches the section in place.
 */
function SettingsSubNav({ label, sections, active, hrefFor, onSelect }: {
  label: string;
  sections: readonly SectionId[];
  active: SectionId;
  hrefFor: (section: SectionId) => string;
  onSelect: (section: SectionId) => void;
}) {
  function select(event: MouseEvent<HTMLAnchorElement>, section: SectionId) {
    if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
    event.preventDefault();
    onSelect(section);
  }
  return (
    <nav aria-label={label} className="min-w-0 md:sticky md:top-6">
      <ul className="tab-scroll flex gap-1 border-b border-border pb-2 md:flex-col md:border-b-0 md:pb-0">
        {sections.map(section => {
          const current = section === active;
          return (
            <li key={section} className="shrink-0">
              <a
                href={hrefFor(section)}
                aria-current={current ? 'page' : undefined}
                onClick={event => select(event, section)}
                className={cn(
                  'flex h-8 items-center whitespace-nowrap rounded-lg px-2.5 text-[13px] font-medium transition-colors focus-visible:outline-2 focus-visible:outline-offset-1 focus-visible:outline-ring',
                  current ? 'bg-muted text-foreground' : 'text-muted-foreground hover:bg-muted/60 hover:text-foreground',
                  section === 'danger' && (current ? 'text-destructive' : 'text-destructive/80 hover:text-destructive'),
                )}
              >
                {SETTINGS_SECTION_LABELS[section]}
              </a>
            </li>
          );
        })}
      </ul>
    </nav>
  );
}

/**
 * Settings tab, split cleanly by scope, with a sub-navigation and one section visible at a time
 * (`?tab=settings&section=…`; no section, or one this scope does not have, opens the first):
 * - `scope="environment"`: General (info & rename), Change protection, and the Environment Danger
 *   zone (Tear down Environment + Delete environment).
 * - `scope="project"`: Connection, Sync schedule, Environments, and the Project Danger zone
 *   (Disconnect project).
 *
 * The workspace reads `?section=` and the old `#section` hashes (on load and on `hashchange`) into
 * `settingsFocus`. A section that lives in the Project area (`access`, `apis`, `project`, …) asked
 * for on Environment settings goes there.
 */
export function SettingsTab({
  disconnected = false,
  scope: explicitScope,
}: {
  disconnected?: boolean;
  /** Which scope's settings to render. Defaults to `useWorkspace().scope ?? 'environment'`. */
  scope?: WorkspaceScope;
  /** @deprecated Access & setup now lives on its own Project tab (`?tab=access`). */
  googleEmail?: string | null;
  /** @deprecated Reconnect is handled by the workspace banner and Access tab. */
  onReconnect?: () => void;
}) {
  const workspace = useWorkspace();
  const { environment, target, notify, locked, lockReason } = workspace;
  const { hideProjectIds } = useSensitivePreferences();
  const scope: WorkspaceScope = explicitScope ?? workspace.scope ?? 'environment';
  const settingsFocus = workspace.settingsFocus ?? null;
  const sections = settingsSectionsFor(scope);
  const requested = settingsFocus?.section;
  const activeSection: SectionId = requested && (sections as readonly string[]).includes(requested)
    ? requested as SectionId
    : sections[0];
  const router = useRouter();
  const renameInputId = useId();
  const [tier, setTier] = useState<ProtectionTier>(environment.protectionTier);
  const savedReview = environment.reviewChanges === true;
  const [review, setReview] = useState(savedReview);
  const reviewInputId = useId();
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [checkingConnection, setCheckingConnection] = useState(false);
  const [connectionError, setConnectionError] = useState('');
  /** "Turn on the APIs Soldeck needs" is running (or checking after it): "Check connection" waits. */
  const [apisActive, setApisActive] = useState(false);
  const showsConnection = scope === 'project' && activeSection === 'project' && !disconnected;
  const verifying = target.status === 'verifying';

  // The check runs in the background: read the project again until it ends, so "Checking…" turns
  // into its result (as the project card does) instead of staying until the page is reloaded.
  useEffect(() => {
    if (!showsConnection || !verifying) return;
    const timer = setInterval(() => router.refresh(), 2000);
    return () => clearInterval(timer);
  }, [showsConnection, verifying, router]);
  const [renaming, setRenaming] = useState(false);
  const [renameValue, setRenameValue] = useState(environment.name);
  const [renamePending, setRenamePending] = useState(false);
  const [renameError, setRenameError] = useState('');

  // Protection, the environment's name and the connection check only touch Soldeck's own records:
  // never gated on a Google permission. Lowering protection is an "Are you sure?" from the server.
  const protectionReason = disconnected ? 'Reconnect this GCP project from Projects to change protection settings.' : null;
  const checkConnectionReason = disconnected ? 'Reconnect this GCP project from Projects to check the project connection.' : null;
  const canChangeProtection = !protectionReason;
  const canCheckConnection = !checkConnectionReason;
  const renameDisabledReason = (disconnected ? 'Reconnect this GCP project from Projects to rename this environment.' : null)
    ?? (locked ? (lockReason ?? 'Another change to this environment is in progress.') : null);

  useEffect(() => { setTier(environment.protectionTier); }, [environment.protectionTier]);
  useEffect(() => { setReview(savedReview); }, [savedReview]);
  const protectionChanged = tier !== environment.protectionTier || review !== savedReview;

  // A section asked for that this scope does not have. The workspace normally routes these
  // itself; this keeps the same result when it could not (for example without a router callback).
  const setTab = workspace.setTab;
  useEffect(() => {
    const section = settingsFocus?.section;
    if (!section || (sections as readonly string[]).includes(section)) return;
    const mapped = projectTabForSettingsSection(section);
    if (!mapped) return;
    if (scope === 'environment') {
      router.replace(projectHref(target.id, {
        tab: mapped, section: mapped === 'settings' ? section : undefined, env: environment.id,
      }));
    } else if (mapped !== 'settings') {
      setTab?.(mapped);
    }
  }, [environment.id, router, scope, sections, setTab, settingsFocus?.section, settingsFocus?.nonce, target.id]);

  // Bring the section into view when something asks for it (for example "Open settings" elsewhere).
  useEffect(() => {
    if (!settingsFocus) return;
    document.getElementById(activeSection)?.scrollIntoView?.({ behavior: 'smooth', block: 'nearest' });
  }, [activeSection, settingsFocus]);

  const openSection = (section: SectionId) => workspace.openSettings(section);
  const sectionHref = (section: SectionId) => (scope === 'project'
    ? projectHref(target.id, { tab: 'settings', section, env: environment.id })
    : workspaceHref(target.id, environment.id, { tab: 'settings', section }));

  async function saveProtection() {
    if (!canChangeProtection || saving) return;
    setSaving(true);
    setError('');
    try {
      await sendWithOverrides(
        `/api/environments/${encodeURIComponent(environment.id)}/protection`,
        { protectionTier: tier, reviewChanges: review },
        { method: 'PATCH' },
      );
      notify({
        tone: 'success',
        title: tier === 'protected' ? 'Environment is now Protected' : 'Environment is now Standard',
        description: tier === 'protected'
          ? 'Changes to GCP resources will wait for your typed confirmation.'
          : review
            ? 'Changes to GCP resources will wait at their preview until you apply them.'
            : 'Changes to GCP resources will apply as soon as their preview is ready.',
      });
      router.refresh();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setError(errorMessage(failure, 'Could not update protection. Try again.'));
    } finally {
      setSaving(false);
    }
  }

  async function submitRename(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const trimmed = renameValue.trim();
    if (disconnected || renamePending || !trimmed || trimmed.length > 100 || trimmed === environment.name) return;
    setRenamePending(true);
    setRenameError('');
    try {
      await sendWithOverrides(
        `/api/environments/${encodeURIComponent(environment.id)}`,
        { name: trimmed },
        { method: 'PATCH' },
      );
      const previousName = environment.name;
      setRenaming(false);
      notify({
        tone: 'success',
        title: 'Environment renamed',
        description: `Renamed ${previousName} to ${trimmed}.`,
      });
      router.refresh();
    } catch (failure) {
      if (isOverrideCancelled(failure)) return;
      setRenameError(errorMessage(failure, 'Could not rename the environment. Try again.'));
    } finally {
      setRenamePending(false);
    }
  }

  async function checkConnection() {
    if (!canCheckConnection || checkingConnection) return;
    setCheckingConnection(true);
    setConnectionError('');
    try {
      const response = await fetchWhenFree(`/api/cloud-targets/${encodeURIComponent(target.id)}`, {
        method: 'POST',
        cache: 'no-store',
      });
      if (!response.ok) {
        const body = (await response.json().catch(() => ({}))) as { error?: string };
        throw new Error(body.error || 'Could not start the connection check. Try again.');
      }
      notify({
        tone: 'info',
        title: 'Connection check started',
        description: 'Checking Soldeck access to this project.',
      });
      router.refresh();
    } catch (failure) {
      setConnectionError(errorMessage(failure, 'Could not start the connection check. Try again.'));
    } finally {
      setCheckingConnection(false);
    }
  }

  const connectionStatus = statusFromCloudTarget(target.status, disconnected);

  if (scope === 'project') {
    return (
      <div className="grid gap-6 md:grid-cols-[11rem_minmax(0,1fr)] md:items-start">
        <SettingsSubNav
          label="Project settings sections"
          sections={sections}
          active={activeSection}
          hrefFor={sectionHref}
          onSelect={openSection}
        />
        <div className="grid min-w-0 max-w-4xl gap-5">
          {activeSection === 'project' && (
            <section id="project" className="grid gap-5 scroll-mt-6" aria-label={SETTINGS_SECTION_LABELS.project}>
              <SectionHeader
                title="Connection"
                icon={<Cloud size={15} className="text-muted-foreground" aria-hidden="true" />}
                description="Whether Soldeck can reach this GCP project, where it keeps this project's state, and a way to check again."
              />

              <ProjectNameEditor disconnected={disconnected} />

              <Panel className="overflow-hidden">
                <div className="flex flex-wrap items-center justify-between gap-x-6 gap-y-3 p-4">
                  <div className="min-w-0 flex-1 basis-64">
                    <p className="text-[13px] font-medium text-foreground">Connection</p>
                    <div className="mt-1 flex flex-wrap items-center gap-2 text-xs text-muted-foreground">
                      <span className="text-foreground"><SensitiveProjectText text={target.displayName} projectId={target.projectId} /></span>
                      <span className="font-mono"><Sensitive value={target.projectId} what="project ID" kind="project-id" /></span>
                      <StatusBadge status={connectionStatus} />
                    </div>
                    {target.diagnostics?.length > 0 && (() => {
                      const { info, problems } = splitVerificationNotes(target.diagnostics);
                      return (
                        <>
                          {info.map(message => <p key={message} className="mt-2 text-xs text-foreground">{message}</p>)}
                          {problems.length > 0 && (
                            <ul className="mt-2 grid gap-1 text-xs text-muted-foreground" data-testid="connection-problems">
                              {problems.map(message => <li key={message}>{message}</li>)}
                            </ul>
                          )}
                        </>
                      );
                    })()}
                    {checkConnectionReason && (
                      <p className="mt-2 text-xs text-muted-foreground">{checkConnectionReason}</p>
                    )}
                    {!disconnected && (
                      // Mounted while a check runs (notes empty), so a run's lines and outcome stay; it offers only when healthy.
                      <div className="mt-3 empty:hidden">
                        <TurnOnNeededApis cloudTargetId={target.id} project={target.displayName || target.projectId}
                          notes={target.diagnostics ?? []} healthy={target.status === 'healthy'}
                          onChecked={() => router.refresh()} onActiveChange={setApisActive} />
                      </div>
                    )}
                  </div>
                  <GatedButton
                    type="button"
                    size="sm"
                    variant="outline"
                    reason={checkConnectionReason}
                    disabled={checkingConnection || target.status === 'verifying' || apisActive}
                    aria-busy={checkingConnection || target.status === 'verifying' || undefined}
                    onClick={() => void checkConnection()}
                  >
                    {checkingConnection || target.status === 'verifying'
                      ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
                      : <RefreshCw className="size-3.5" aria-hidden="true" />}
                    {checkingConnection || target.status === 'verifying'
                      ? VERBS.checkingConnection
                      : target.status === 'failed'
                        ? VERBS.retryConnectionCheck
                        : VERBS.checkConnection}
                  </GatedButton>
                </div>
                {connectionError && (
                  <div className="border-t border-border px-4 py-3">
                    <InlineAlert>{connectionError}</InlineAlert>
                  </div>
                )}
              </Panel>

              <ForeignInstallNotice count={foreignInstallCount(workspace.external)} />

              <StateLocationPanel
                targetId={target.id}
                projectId={target.projectId}
                disconnected={disconnected}
              />

              <RecordsCopiesPanel targetId={target.id} disconnected={disconnected} />

              <p className="text-xs text-muted-foreground">
                This install&apos;s id, and what to do after its database was restored or copied, are in{' '}
                <Link href="/settings#install" className="font-medium text-foreground underline underline-offset-2">Settings</Link>.
              </p>
            </section>
          )}

          {activeSection === 'sync' && (
            <section id="sync" className="grid gap-5 scroll-mt-6" aria-label={SETTINGS_SECTION_LABELS.sync}>
              <DiscoveryScheduleControls disconnected={disconnected} />
            </section>
          )}

          {activeSection === 'environments' && (
            <section id="environments" className="grid gap-5 scroll-mt-6" aria-label={SETTINGS_SECTION_LABELS.environments}>
              <EnvironmentManagement disconnected={disconnected} />
            </section>
          )}

          {activeSection === 'danger' && <DangerZone id="danger" scope="project" disconnected={disconnected} />}
        </div>
      </div>
    );
  }

  const trimmedRename = renameValue.trim();
  const canSubmitRename = !renamePending && trimmedRename.length >= 1 && trimmedRename.length <= 100 && trimmedRename !== environment.name;

  return (
    <div className="grid gap-6 md:grid-cols-[11rem_minmax(0,1fr)] md:items-start">
      <SettingsSubNav
        label="Environment settings sections"
        sections={sections}
        active={activeSection}
        hrefFor={sectionHref}
        onSelect={openSection}
      />
      <div className="grid min-w-0 max-w-4xl gap-5">
        {activeSection === 'environment' && (
          <section id="environment" className="grid gap-5 scroll-mt-6" aria-label={SETTINGS_SECTION_LABELS.environment}>
            <SectionHeader
              title={SETTINGS_SECTION_LABELS.environment}
              icon={<SlidersHorizontal size={15} className="text-muted-foreground" aria-hidden="true" />}
              description="Resources Soldeck creates here belong to this environment and are created in its GCP project."
            />

            <Panel>
              <dl className="divide-y divide-border">
                <Detail label="Environment">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="font-mono">{environment.name}</span>
                    <GatedButton
                      type="button"
                      size="xs"
                      variant="outline"
                      reason={renameDisabledReason}
                      onClick={() => {
                        setRenameValue(environment.name);
                        setRenameError('');
                        setRenaming(true);
                      }}
                    >
                      <Pencil size={12} aria-hidden="true" />
                      Rename
                    </GatedButton>
                  </div>
                </Detail>
                <Detail label="GCP project">
                  <Link
                    href={projectHref(target.id, { env: environment.id })}
                    aria-label={hideProjectIds ? 'Open project' : undefined}
                    className="break-all font-mono underline underline-offset-2 hover:text-primary"
                  >
                    <Sensitive value={target.projectId} what="project ID" kind="project-id" interactive={false} className="break-all" />
                  </Link>
                </Detail>
                <Detail label="Default region"><span className="font-mono">{target.defaultRegion}</span></Detail>
              </dl>
            </Panel>
          </section>
        )}

        {activeSection === 'protection' && (
          <section id="protection" className="grid gap-5 scroll-mt-6" aria-label={SETTINGS_SECTION_LABELS.protection}>
            <SectionHeader
              title={SETTINGS_SECTION_LABELS.protection}
              icon={<ShieldCheck size={15} className="text-muted-foreground" aria-hidden="true" />}
              description="Choose whether changes to GCP resources wait at their preview for you before Soldeck updates your GCP project, and how they are confirmed."
            />
            <Panel className="grid gap-4 p-4">
              {protectionReason && (
                <p className="text-xs text-muted-foreground" role="status">{protectionReason}</p>
              )}
              <div role="radiogroup" aria-label="Protection" className="grid gap-3 sm:grid-cols-2">
                {TIERS.map(option => {
                  const selected = tier === option.value;
                  const Icon = option.icon;
                  return (
                    <button
                      key={option.value}
                      type="button"
                      role="radio"
                      aria-checked={selected}
                      disabled={saving || !canChangeProtection}
                      title={protectionReason ?? undefined}
                      onClick={() => setTier(option.value)}
                      className={cn(
                        'flex items-start gap-3 rounded-xl border p-3.5 text-left transition-colors focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring disabled:cursor-not-allowed disabled:opacity-60',
                        selected ? 'border-primary/50 bg-primary/[0.06]' : 'border-border hover:bg-muted/60',
                      )}
                    >
                      <Icon size={16} className={cn('mt-0.5 shrink-0', selected ? 'text-primary' : 'text-muted-foreground')} aria-hidden="true" />
                      <span className="min-w-0">
                        <span className="flex items-center gap-2 text-[13px] font-medium text-foreground">
                          {option.title}
                          {environment.protectionTier === option.value && (
                            <span className="rounded-md bg-muted px-1.5 py-0.5 text-[10px] font-medium uppercase tracking-wide text-muted-foreground">Current</span>
                          )}
                        </span>
                        <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">{option.description}</span>
                      </span>
                    </button>
                  );
                })}
              </div>
              <label htmlFor={reviewInputId} className="flex items-start gap-3 rounded-xl border border-border p-3.5 text-left">
                <input
                  id={reviewInputId}
                  type="checkbox"
                  className="mt-0.5 size-4 shrink-0 accent-primary"
                  checked={tier === 'protected' || review}
                  disabled={saving || !canChangeProtection || tier === 'protected'}
                  title={protectionReason ?? undefined}
                  onChange={event => setReview(event.target.checked)}
                />
                <span className="min-w-0">
                  <span className="block text-[13px] font-medium text-foreground">{REVIEW_CHANGES_LABEL}</span>
                  <span className="mt-1 block text-xs leading-relaxed text-muted-foreground">{REVIEW_CHANGES_HELP}</span>
                </span>
              </label>
              {error && <InlineAlert>{error}</InlineAlert>}
              <div className="flex flex-wrap items-center gap-3">
                <GatedButton
                  type="button"
                  reason={protectionReason}
                  disabled={saving || !protectionChanged}
                  onClick={() => void saveProtection()}
                >
                  {saving ? 'Saving…' : 'Save protection'}
                </GatedButton>
                {protectionChanged && !saving && (
                  <Button type="button" variant="ghost" onClick={() => { setTier(environment.protectionTier); setReview(savedReview); }}>Cancel</Button>
                )}
              </div>
            </Panel>
          </section>
        )}

        {activeSection === 'images' && (
          <section id="images" className="grid gap-5 scroll-mt-6" aria-label={SETTINGS_SECTION_LABELS.images}>
            <SectionHeader
              title={SETTINGS_SECTION_LABELS.images}
              icon={<Boxes size={15} className="text-muted-foreground" aria-hidden="true" />}
              description="How many deployment images Soldeck keeps in this project's Artifact Registry repository, and when it deletes unused ones."
            />
            <ImageCleanupPanel environmentId={environment.id} disconnected={disconnected} />
          </section>
        )}

        {activeSection === 'danger' && <DangerZone id="danger" scope="environment" disconnected={disconnected} />}
      </div>

      <Dialog open={renaming} onOpenChange={next => { if (!renamePending) setRenaming(next); }}>
        <DialogContent>
          <form onSubmit={submitRename} className="grid gap-4">
            <DialogHeader>
              <DialogTitle>Rename environment</DialogTitle>
              <DialogDescription>
                Rename <span className="font-mono text-foreground">{environment.name}</span> in{' '}
                <span className="font-mono text-foreground"><Sensitive value={target.projectId} what="project ID" kind="project-id" /></span>. Resources in GCP are not renamed.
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
        </DialogContent>
      </Dialog>
    </div>
  );
}
