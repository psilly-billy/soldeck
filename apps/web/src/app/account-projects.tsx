'use client';

/**
 * "Choose your projects": every Google Cloud project the signed-in account can see,
 * grouped by organisation and folder, with what the account can do in each. Selecting projects
 * makes Soldeck manage them; that changes nothing in Google Cloud.
 *
 * Data: `GET /api/account/discovery`, and `POST /api/account/discovery/check` which checks the
 * projects not checked in the last 15 minutes (`?refresh=1`: all of them) in the background; the
 * page polls while the check runs and fills in as answers arrive.
 */
import { useCallback, useEffect, useMemo, useState, type FormEvent } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Building2, CheckCircle2, Folder, LoaderCircle, RefreshCw, Search } from 'lucide-react';
import type { DisconnectedProjectEnvironments } from '@soldeck/core';
import type { GcpProjectAccess } from '../../../../packages/core/src/gcp-permissions';
import { AccessLevelBadge, CapabilityChips } from '@/components/capability-chips';
import { CreateProject, type CreateProjectPreset } from '@/components/create-project-dialog';
import { FirstTimeSetup } from '@/components/first-time-setup';
import { Sensitive, useSensitivePreferences } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { Input } from '@/components/ui/input';
import { NativeSelect } from '@/components/ui/native-select';
import { errorMessage, fetchJson, sendJson } from '@/lib/api';
import { workspaceHref } from '@/lib/workspace-urls';
import { GCP_REGIONS, rememberedRegion, rememberRegion, soldeckProjectName } from './gcp-regions';

export interface DiscoveredProject {
  projectId: string;
  projectNumber: string | null;
  displayName: string;
  parent: string | null;
  access: GcpProjectAccess | null;
  managed: { cloudTargetId: string; name: string; status: string } | null;
  missing?: boolean;
}

export interface AccountDiscovery {
  account: string;
  organizations: { name: string; displayName: string }[];
  folders: { name: string; displayName: string; parent: string }[];
  projects: DiscoveredProject[];
  noOrganization: boolean;
  notes: string[];
  summary: { total: number; full: number; partial: number; readOnly: number; none: number; unknown: number; unchecked: number };
  check: { running: boolean; checked: number; total: number; error: string | null };
}

type Filter = 'all' | 'full' | 'partial' | 'read_only' | 'not_managed';
const POLL_MS = 1500;
const PROJECT_ID_PATTERN = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

function plural(count: number, one: string, many: string) {
  return `${count} ${count === 1 ? one : many}`;
}

/** "You can see N projects: full control in X, partial in Y, read-only in Z." */
export function summarySentence(discovery: Pick<AccountDiscovery, 'projects' | 'summary'>): string {
  const { summary } = discovery;
  const total = discovery.projects.length;
  const base = `You can see ${plural(total, 'project', 'projects')}: full control in ${summary.full}, partial in ${summary.partial}, read-only in ${summary.readOnly}.`;
  const extra = [
    summary.none ? `No access in ${summary.none}.` : '',
    summary.unknown ? `Could not check ${summary.unknown}.` : '',
  ].filter(Boolean).join(' ');
  return extra ? `${base} ${extra}` : base;
}

interface Group {
  key: string;
  label: string;
  kind: 'organization' | 'none' | 'unknown';
  sections: { path: string; projects: DiscoveredProject[] }[];
}

/** Projects grouped by organisation, then by folder path inside it. */
export function groupProjects(discovery: Pick<AccountDiscovery, 'organizations' | 'folders'>, projects: DiscoveredProject[]): Group[] {
  const folders = new Map(discovery.folders.map(folder => [folder.name, folder]));
  const organizations = new Map(discovery.organizations.map(org => [org.name, org]));
  const groups = new Map<string, Group>();
  const sectionOf = (group: Group, path: string) => {
    let section = group.sections.find(entry => entry.path === path);
    if (!section) {
      section = { path, projects: [] };
      group.sections.push(section);
    }
    return section;
  };
  for (const project of projects) {
    const path: string[] = [];
    let parent = project.parent;
    const seen = new Set<string>();
    while (parent && parent.startsWith('folders/') && folders.has(parent) && !seen.has(parent)) {
      seen.add(parent);
      const folder = folders.get(parent)!;
      path.unshift(folder.displayName);
      parent = folder.parent;
    }
    let key: string;
    let label: string;
    let kind: Group['kind'];
    if (!project.parent || project.missing) {
      key = 'none'; label = 'No organisation'; kind = 'none';
    } else if (parent && organizations.has(parent)) {
      key = parent; label = organizations.get(parent)!.displayName; kind = 'organization';
    } else {
      key = 'unknown'; label = 'In folders or organisations you cannot list'; kind = 'unknown';
    }
    if (!groups.has(key)) groups.set(key, { key, label, kind, sections: [] });
    sectionOf(groups.get(key)!, path.join(' / ')).projects.push(project);
  }
  const order = (group: Group) => (group.kind === 'organization' ? 0 : group.kind === 'none' ? 1 : 2);
  const sorted = [...groups.values()].sort((a, b) => order(a) - order(b) || a.label.localeCompare(b.label));
  for (const group of sorted) group.sections.sort((a, b) => a.path.localeCompare(b.path));
  return sorted;
}

function matches(project: DiscoveredProject, query: string, filter: Filter): boolean {
  const text = query.trim().toLowerCase();
  if (text && !project.projectId.toLowerCase().includes(text) && !project.displayName.toLowerCase().includes(text)) return false;
  switch (filter) {
    case 'full': return project.access?.level === 'full' && !project.access.error;
    case 'partial': return project.access?.level === 'partial' && !project.access.error;
    case 'read_only': return project.access?.level === 'read_only' && !project.access.error;
    case 'not_managed': return !project.managed;
    default: return true;
  }
}

interface AddResult {
  projectId: string;
  ok: boolean;
  message: string;
  cloudTargetId?: string;
}

/**
 * `startPage`: shown as the start page because Soldeck manages no project yet. The first project
 * added would turn the start page into the Projects list and take the result lines with it, so the
 * page moves to "Add projects" (`/?add=1`) instead: the results stay until the user moves on with
 * "Go to Projects" or "Back to Projects".
 */
export function AccountProjects({ disconnected = [], startPage = false }: {
  disconnected?: DisconnectedProjectEnvironments[];
  startPage?: boolean;
}) {
  const router = useRouter();
  /** Reads the page's own data again, staying on this choice (see `startPage`). */
  const reloadHere = useCallback(() => {
    if (startPage) router.replace('/?add=1', { scroll: false });
    else router.refresh();
  }, [router, startPage]);
  const { hideSensitive } = useSensitivePreferences();
  const [discovery, setDiscovery] = useState<AccountDiscovery | null>(null);
  const [loadError, setLoadError] = useState('');
  const [query, setQuery] = useState('');
  const [filter, setFilter] = useState<Filter>('all');
  const [selected, setSelected] = useState<Set<string>>(new Set());
  const [region, setRegion] = useState('europe-west1');
  const [adding, setAdding] = useState(false);
  const [results, setResults] = useState<AddResult[]>([]);
  const [manualId, setManualId] = useState('');
  /** The region for a project added by its ID: asked every time, never filled in for the user. */
  const [manualRegion, setManualRegion] = useState('');
  const [checking, setChecking] = useState(false);
  /** "Edit details" in the guided setup: the Create project form, filled in. */
  const [preset, setPreset] = useState<CreateProjectPreset | null>(null);
  const editSetupDetails = useCallback((values: Omit<CreateProjectPreset, 'key'>) => {
    setPreset(previous => ({ ...values, key: (previous?.key ?? 0) + 1 }));
  }, []);
  /** Where the guided setup's small button goes (it stays one component when the first project appears). */
  const [setupSlot, setSetupSlot] = useState<HTMLSpanElement | null>(null);

  useEffect(() => { setRegion(rememberedRegion()); }, []);

  const check = useCallback(async (refresh: boolean) => {
    setChecking(true);
    try {
      const body = await sendJson<AccountDiscovery>(`/api/account/discovery/check${refresh ? '?refresh=1' : ''}`, {});
      setDiscovery(body);
      setLoadError('');
    } catch (failure) {
      setLoadError(errorMessage(failure, 'Soldeck could not list your Google Cloud projects. Try again.'));
    } finally {
      setChecking(false);
    }
  }, []);

  // Opening the page checks every project not checked in the last 15 minutes.
  useEffect(() => { void check(false); }, [check]);

  /** A project was created (or refused): read the list again and refresh the page's own data. */
  const projectCreated = useCallback(() => {
    void check(false);
    reloadHere();
  }, [check, reloadHere]);
  /** The guided setup asks: read the account's projects from Google again (the free trial may have made one). */
  const lookForProjects = useCallback(() => { void check(true); }, [check]);

  const running = Boolean(discovery?.check.running);
  useEffect(() => {
    if (!running) return;
    let stopped = false;
    const timer = setInterval(() => {
      fetchJson<AccountDiscovery>('/api/account/discovery')
        .then(body => { if (!stopped) setDiscovery(body); })
        .catch(() => {});
    }, POLL_MS);
    return () => {
      stopped = true;
      clearInterval(timer);
    };
  }, [running]);

  const disconnectedByProject = useMemo(
    () => new Map(disconnected.map(project => [project.projectId, project])), [disconnected]);
  const visible = useMemo(
    () => (discovery ? discovery.projects.filter(project => matches(project, query, filter)) : []),
    [discovery, query, filter]);
  const groups = useMemo(() => (discovery ? groupProjects(discovery, visible) : []), [discovery, visible]);
  const managedCount = discovery?.projects.filter(project => project.managed).length ?? 0;

  function toggle(projectId: string) {
    setSelected(previous => {
      const next = new Set(previous);
      if (next.has(projectId)) next.delete(projectId);
      else next.add(projectId);
      return next;
    });
  }

  /**
   * Records each project in Soldeck in `chosenRegion`. Soldeck asks Google first whether your account
   * sees the project, and queues its read-only check itself. Nothing changes in Google Cloud here.
   * (The guided setup's "Use …" calls this too; it then only shows which APIs are off and turns them
   * on when the user presses "Turn them on", a separate click.)
   */
  async function manage(projectIds: string[], chosenRegion: string): Promise<AddResult[]> {
    if (adding || projectIds.length === 0) return [];
    setAdding(true);
    setResults([]);
    rememberRegion(chosenRegion);
    const outcome: AddResult[] = [];
    for (const projectId of projectIds) {
      const project = discovery?.projects.find(entry => entry.projectId === projectId);
      try {
        const target = await sendJson<{ id: string }>('/api/cloud-targets', {
          projectId, displayName: soldeckProjectName(project?.displayName ?? projectId, projectId), defaultRegion: chosenRegion,
        });
        outcome.push({ projectId, ok: true, cloudTargetId: target.id, message: 'Added. Soldeck is reading what is there.' });
      } catch (failure) {
        outcome.push({ projectId, ok: false, message: errorMessage(failure, 'Could not add this project.') });
      }
      setResults([...outcome]);
    }
    setSelected(previous => new Set([...previous].filter(id => !outcome.some(result => result.ok && result.projectId === id))));
    setAdding(false);
    await check(false);
    reloadHere();
    return outcome;
  }

  async function reconnect(project: DisconnectedProjectEnvironments) {
    setAdding(true);
    try {
      await fetchJson(`/api/cloud-targets/${encodeURIComponent(project.id)}/reconnect`, { method: 'POST' });
      setResults([{ projectId: project.projectId, ok: true, message: 'Reconnected.', cloudTargetId: project.id }]);
      await check(false);
      reloadHere();
    } catch (failure) {
      setResults([{ projectId: project.projectId, ok: false, message: errorMessage(failure, 'Could not reconnect this project.') }]);
    } finally {
      setAdding(false);
    }
  }

  function submitManual(event: FormEvent) {
    event.preventDefault();
    const projectId = manualId.trim();
    if (!PROJECT_ID_PATTERN.test(projectId)) {
      setResults([{ projectId, ok: false, message: 'Enter a Google Cloud project ID, such as my-shop-prod.' }]);
      return;
    }
    if (!manualRegion) {
      setResults([{ projectId, ok: false, message: 'Choose the region where Soldeck creates new services for this project.' }]);
      return;
    }
    void manage([projectId], manualRegion).then(() => setManualId(''));
  }

  return (
    <div className="grid gap-5 pb-28">
      <p className="flex items-start gap-2 rounded-xl border border-border bg-muted/30 px-3 py-2.5 text-xs leading-relaxed text-foreground">
        <CheckCircle2 size={14} className="mt-0.5 shrink-0 text-success" aria-hidden="true" />
        <span>
          <strong className="font-medium">Choosing a project changes nothing in Google Cloud.</strong>{' '}
          Soldeck only remembers it and reads what is there, as your Google account
          {discovery ? <> (<Sensitive value={discovery.account} what="email address" className="break-all" />)</> : null}.
          {' '}Anything Soldeck changes later, such as turning on an API, it asks you about first.
        </span>
      </p>

      {loadError && (
        <div role="alert" className="grid gap-2 rounded-xl border border-destructive/30 bg-destructive/10 px-3 py-2.5 text-xs text-destructive">
          <p>{loadError}</p>
          <div><Button type="button" size="xs" variant="outline" onClick={() => void check(false)}>Try again</Button></div>
        </div>
      )}

      {!discovery && !loadError && (
        <p className="flex items-center gap-2 text-sm text-muted-foreground" role="status">
          <LoaderCircle size={15} className="animate-spin" aria-hidden="true" />
          Looking for the projects your Google account can see…
        </p>
      )}

      {discovery && (
        <>
          <section aria-label="Summary" className="grid gap-2">
            <p className="text-sm font-medium text-foreground" data-testid="access-summary">{summarySentence(discovery)}</p>
            {discovery.check.running && (
              <div className="grid gap-1" role="status">
                <p className="flex items-center gap-2 text-xs text-muted-foreground">
                  <LoaderCircle size={13} className="animate-spin" aria-hidden="true" />
                  Checking what your account can do: {discovery.check.checked} of {discovery.check.total}
                </p>
                <div className="h-1 overflow-hidden rounded-full bg-muted" aria-hidden="true">
                  <div className="h-full bg-primary transition-[width]"
                    style={{ width: `${discovery.check.total ? Math.round((discovery.check.checked / discovery.check.total) * 100) : 0}%` }} />
                </div>
              </div>
            )}
            {discovery.check.error && <p role="alert" className="text-xs text-destructive">{discovery.check.error}</p>}
            {discovery.noOrganization && discovery.projects.length > 0 && (
              <p className="text-xs text-muted-foreground">No organisation: these projects belong to your account directly.</p>
            )}
            {discovery.notes.map(note => <p key={note} className="text-xs text-muted-foreground">{note}</p>)}
            <div>
              <Button type="button" variant="outline" size="xs" disabled={checking || discovery.check.running}
                onClick={() => void check(true)}>
                <RefreshCw size={12} aria-hidden="true" />Check my access again
              </Button>
            </div>
          </section>

          <div className="flex flex-wrap items-end gap-2">
            <label className="grid min-w-0 flex-1 basis-56 gap-1 text-xs font-medium text-foreground">
              Search
              <span className="relative">
                <Search size={13} className="pointer-events-none absolute left-2.5 top-1/2 -translate-y-1/2 text-muted-foreground" aria-hidden="true" />
                <Input value={query} onChange={event => setQuery(event.target.value)} placeholder="Name or project ID" className="pl-8" />
              </span>
            </label>
            <label className="grid basis-44 gap-1 text-xs font-medium text-foreground">
              Show
              <NativeSelect value={filter} onChange={event => setFilter(event.target.value as Filter)}>
                <option value="all">All projects</option>
                <option value="full">Full control</option>
                <option value="partial">Partial control</option>
                <option value="read_only">Read-only</option>
                <option value="not_managed">Not managed yet</option>
              </NativeSelect>
            </label>
            <CreateProject account={discovery.account} onCreated={projectCreated} buttonClassName="h-8" preset={preset} />
            <span ref={setSetupSlot} className="contents" />
          </div>

          {/* One setup for the whole page: a panel while the account has no project, else a button in the row above. */}
          <FirstTimeSetup
            prominent={discovery.projects.length === 0} triggerContainer={setupSlot}
            projects={managedCount === 0 ? discovery.projects.filter(project => !project.managed && !project.missing) : []}
            onEditDetails={editSetupDetails} onCreated={projectCreated} onLookForProjects={lookForProjects}
            onUseProject={async (projectId, defaultRegion) =>
              (await manage([projectId], defaultRegion)).find(result => result.ok)?.cloudTargetId ?? null}
          />
          {discovery.projects.length === 0 && (
            <p className="empty">Your Google account cannot see any Google Cloud project. Create one, add one by its ID below, or sign in with another account.</p>
          )}
          {discovery.projects.length > 0 && visible.length === 0 && (
            <p className="text-sm text-muted-foreground">No project matches.</p>
          )}

          {groups.map(group => (
            <section
              key={group.key}
              aria-label={group.kind === 'organization' && hideSensitive ? 'Organisation' : group.label}
              className="grid gap-2"
            >
              <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
                <Building2 size={14} className="text-muted-foreground" aria-hidden="true" />
                {group.kind === 'organization'
                  ? <Sensitive value={group.label} what="organisation" />
                  : group.label}
              </h2>
              {group.sections.map(section => (
                <div key={section.path || 'root'} className="grid gap-1.5">
                  {section.path && (
                    <p className="flex items-center gap-1.5 text-xs text-muted-foreground">
                      <Folder size={12} aria-hidden="true" />
                      <Sensitive value={section.path} what="folder" />
                    </p>
                  )}
                  <ul className="divide-y divide-border overflow-hidden rounded-xl border border-border bg-card">
                    {section.projects.map(project => (
                      <ProjectRow
                        key={project.projectId}
                        project={project}
                        checking={discovery.check.running && !project.access}
                        selected={selected.has(project.projectId)}
                        disconnected={disconnectedByProject.get(project.projectId) ?? null}
                        disabled={adding}
                        onToggle={() => toggle(project.projectId)}
                        onReconnect={target => void reconnect(target)}
                      />
                    ))}
                  </ul>
                </div>
              ))}
            </section>
          ))}

          <form onSubmit={submitManual} className="grid gap-2 rounded-xl border border-dashed border-border p-3">
            <label className="grid gap-1 text-xs font-medium text-foreground">
              Add a project by its ID
              <span className="font-normal text-muted-foreground">For a project that is not in the list above.</span>
              <Input value={manualId} onChange={event => setManualId(event.target.value)} placeholder="my-shop-prod" maxLength={30} />
            </label>
            <label className="grid gap-1 text-xs font-medium text-foreground">
              Default region for new services
              <span className="font-normal text-muted-foreground">Where Soldeck creates new services in this project.</span>
              <NativeSelect value={manualRegion} onChange={event => setManualRegion(event.target.value)} disabled={adding}
                data-testid="manual-region">
                <option value="" disabled>Choose a region</option>
                {GCP_REGIONS.map(group => (
                  <optgroup key={group.group} label={group.group}>
                    {group.regions.map(entry => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
                  </optgroup>
                ))}
              </NativeSelect>
            </label>
            <div>
              <Button type="submit" size="sm" variant="outline" disabled={adding || !manualId.trim() || !manualRegion}>
                Manage with Soldeck
              </Button>
            </div>
          </form>
        </>
      )}

      {results.length > 0 && (
        <ul className="grid gap-1 text-xs" aria-live="polite" data-testid="add-results">
          {results.map(result => (
            <li key={result.projectId} className={result.ok ? 'text-foreground' : 'text-destructive'}>
              <span className="font-mono"><Sensitive value={result.projectId} what="project ID" kind="project-id" /></span>: {result.message}
              {result.ok && result.cloudTargetId && (
                <> <Link href={workspaceHref(result.cloudTargetId)} className="font-medium text-primary underline">Open</Link></>
              )}
            </li>
          ))}
        </ul>
      )}

      {(selected.size > 0 || managedCount > 0) && (
        <div className="sticky bottom-0 z-10 -mx-4 grid gap-2 border-t border-border bg-background/95 px-4 py-3 backdrop-blur sm:mx-0 sm:rounded-xl sm:border"
          data-testid="selection-bar">
          {selected.size > 0 ? (
            <div className="flex flex-wrap items-end gap-2">
              <p className="basis-full text-sm font-medium text-foreground sm:basis-auto sm:self-center">{plural(selected.size, 'project', 'projects')} selected</p>
              <label className="grid min-w-0 flex-1 basis-48 gap-1 text-xs font-medium text-foreground">
                Default region for new services
                <NativeSelect value={region} onChange={event => setRegion(event.target.value)} disabled={adding}>
                  {GCP_REGIONS.map(group => (
                    <optgroup key={group.group} label={group.group}>
                      {group.regions.map(entry => <option key={entry.id} value={entry.id}>{entry.label}</option>)}
                    </optgroup>
                  ))}
                </NativeSelect>
              </label>
              <Button type="button" className="primary" disabled={adding} onClick={() => void manage([...selected], region)}>
                {adding ? 'Adding…' : 'Manage with Soldeck'}
              </Button>
            </div>
          ) : (
            <div className="flex flex-wrap items-center justify-between gap-2">
              <p className="text-sm text-foreground">Soldeck manages {plural(managedCount, 'project', 'projects')}.</p>
              <Link href="/" className="text-sm font-medium text-primary underline">Go to Projects</Link>
            </div>
          )}
          <p className="text-[11px] text-muted-foreground">Choosing a project changes nothing in Google Cloud.</p>
        </div>
      )}
    </div>
  );
}

function ProjectRow({ project, checking, selected, disconnected, disabled, onToggle, onReconnect }: {
  project: DiscoveredProject;
  checking: boolean;
  selected: boolean;
  disconnected: DisconnectedProjectEnvironments | null;
  disabled: boolean;
  onToggle: () => void;
  onReconnect: (project: DisconnectedProjectEnvironments) => void;
}) {
  const { hideProjectIds } = useSensitivePreferences();
  const inputId = `project-${project.projectId}`;
  const displayMatchesId = project.displayName === project.projectId;
  return (
    <li className="grid gap-2 px-3 py-2.5 sm:px-4" data-testid="discovered-project">
      <div className="flex min-w-0 items-start gap-2.5">
        {project.managed ? (
          <CheckCircle2 size={16} className="mt-0.5 shrink-0 text-success" aria-label="Managed by Soldeck" />
        ) : disconnected ? (
          <span className="mt-0.5 size-4 shrink-0" aria-hidden="true" />
        ) : (
          <input id={inputId} type="checkbox" className="mt-1 size-4 shrink-0" checked={selected} disabled={disabled}
            onChange={onToggle} aria-label={hideProjectIds && displayMatchesId ? 'Manage project with Soldeck' : `Manage ${project.displayName} with Soldeck`} />
        )}
        <label htmlFor={project.managed || disconnected ? undefined : inputId} className="grid min-w-0 flex-1 gap-0.5">
          <span className="break-words text-sm font-medium text-foreground">
            {displayMatchesId
              ? <Sensitive value={project.displayName} what="project ID" kind="project-id" className="break-words" />
              : project.displayName}
          </span>
          <span className="break-all font-mono text-[11px] text-muted-foreground">
            <Sensitive value={project.projectId} what="project ID" kind="project-id" className="break-all" />
          </span>
        </label>
        <span className="flex shrink-0 flex-col items-end gap-1">
          {checking ? (
            <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground">
              <LoaderCircle size={11} className="animate-spin" aria-hidden="true" />Checking…
            </span>
          ) : (
            <AccessLevelBadge access={project.access} />
          )}
          {project.managed && (
            <Link href={workspaceHref(project.managed.cloudTargetId)} className="text-[11px] font-medium text-primary underline">
              Managed · Open
            </Link>
          )}
          {!project.managed && disconnected && (
            <Button type="button" size="xs" variant="outline" disabled={disabled} onClick={() => onReconnect(disconnected)}>
              Reconnect
            </Button>
          )}
        </span>
      </div>
      {project.missing && (
        <p className="text-[11px] text-muted-foreground">Google no longer lists this project for your account.</p>
      )}
      {project.access && <CapabilityChips access={project.access} className="sm:pl-6" />}
    </li>
  );
}
