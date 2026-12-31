/**
 * The one place that builds workspace URLs.
 *
 * Canonical scheme:
 * - Environment workspace: `/projects/{projectRecordId}/environments/{environmentId}?tab=overview|resources|deployments|activity|settings`
 * - Project area: `/projects/{projectRecordId}?tab=map|billing|access|apis|settings` (with optional `&env={environmentId}`)
 * - Settings sections: `?tab=settings&section=…` on either scope (see `ENVIRONMENT_SETTINGS_SECTIONS`
 *   and `PROJECT_SETTINGS_SECTIONS`). The old `#section` hashes still resolve to the same place.
 * - `projectRecordId` is the Soldeck id of the connected project (the `cloud_targets.id` UUID),
 *   not the GCP project ID.
 * - `/projects/{projectRecordId}` with no tab (or an environment tab) opens the project's default environment.
 * - `/environments/{environmentId}` is the legacy URL. It still works and redirects to the
 *   canonical environment or project URL, keeping the query string. Use it only when the project is not known.
 */

type QueryValue = string | number | boolean | null | undefined;

/* ------------------------------------------------------------------ */
/* Workspace tab model                                                 */
/* ------------------------------------------------------------------ */

export type WorkspaceScope = 'environment' | 'project';

/** Tabs of an Environment workspace (`/projects/{id}/environments/{envId}?tab=…`). `overview` is the default. */
export const ENVIRONMENT_TAB_IDS = ['overview', 'resources', 'deployments', 'activity', 'settings'] as const;
export type EnvironmentTabId = (typeof ENVIRONMENT_TAB_IDS)[number];
export const DEFAULT_ENVIRONMENT_TAB: EnvironmentTabId = 'overview';

/** Tabs of the Project area (`/projects/{id}?tab=…`). `map` is the default. */
export const PROJECT_TAB_IDS = ['map', 'billing', 'access', 'apis', 'settings'] as const;
export type ProjectTabId = (typeof PROJECT_TAB_IDS)[number];
export const DEFAULT_PROJECT_TAB: ProjectTabId = 'map';

/** Project-only tab ids (never live under `/environments/{envId}`). */
const PROJECT_ONLY_TABS: ReadonlySet<string> = new Set(['map', 'billing', 'access', 'apis']);

/** All workspace tabs across both scopes. `overview` is the default for environment workspaces. */
export const WORKSPACE_TAB_IDS = ['overview', 'resources', 'deployments', 'map', 'billing', 'access', 'apis', 'activity', 'settings'] as const;
export type WorkspaceTabId = (typeof WORKSPACE_TAB_IDS)[number];
export const DEFAULT_WORKSPACE_TAB: WorkspaceTabId = 'overview';

/**
 * Kind filter of the Resources tab (`?tab=resources&kind=…`). A single kind matches one chip;
 * `workloads` (services + jobs) and `data` (databases + buckets + secrets) are group presets
 * kept for the old Workloads and Data & Secrets tabs. `schedule` is Cloud Scheduler jobs made
 * outside Soldeck that start something in the environment.
 */
export const RESOURCE_KIND_FILTERS = ['all', 'service', 'job', 'database', 'bucket', 'secret', 'topic', 'alert', 'schedule', 'workloads', 'data'] as const;
export type ResourceKindFilter = (typeof RESOURCE_KIND_FILTERS)[number];

/** View of the Map tab (`?tab=map&view=…`). `unassigned` lists project resources not in any environment; `changes` is the drift review ("Outside changes"). */
export const MAP_VIEWS = ['diagram', 'list', 'unassigned', 'changes'] as const;
export type MapView = (typeof MAP_VIEWS)[number];
/** Older `?view=` values, still accepted and rewritten: `attention` was the Outside changes view. */
export const LEGACY_MAP_VIEWS: Readonly<Record<string, MapView>> = { attention: 'changes' };
/** A Map view as callers may still name it (`attention` is the old name of `changes`). */
export type MapViewInput = MapView | 'attention';

/** Reads a `?view=` value, accepting the legacy `attention`. */
export function parseMapView(raw: string | null | undefined): MapView | undefined {
  if (!raw) return undefined;
  return oneOf(MAP_VIEWS, raw) ?? LEGACY_MAP_VIEWS[raw];
}

/**
 * Sections of Environment settings, in sub-navigation order (`?tab=settings&section=…`). The first
 * one opens when the URL names none, or names one this scope does not have.
 */
export const ENVIRONMENT_SETTINGS_SECTIONS = ['environment', 'protection', 'images', 'danger'] as const;
/** Sections of Project settings, in sub-navigation order. */
export const PROJECT_SETTINGS_SECTIONS = ['project', 'sync', 'environments', 'danger'] as const;

/**
 * Every Settings section id a URL can name, on either scope: the sections of both scopes plus
 * `access` and `apis`, which are their own Project tabs (old `#access` / `#apis` links).
 */
export const SETTINGS_SECTIONS = ['environment', 'protection', 'images', 'project', 'sync', 'environments', 'access', 'apis', 'danger'] as const;
export type SettingsSection = (typeof SETTINGS_SECTIONS)[number];
export type EnvironmentSettingsSection = (typeof ENVIRONMENT_SETTINGS_SECTIONS)[number];
export type ProjectSettingsSection = (typeof PROJECT_SETTINGS_SECTIONS)[number];

/** Sub-navigation labels of the Settings sections. */
export const SETTINGS_SECTION_LABELS: Readonly<Record<EnvironmentSettingsSection | ProjectSettingsSection, string>> = {
  environment: 'General',
  protection: 'Change protection',
  images: 'Image cleanup',
  project: 'Connection',
  sync: 'Sync schedule',
  environments: 'Environments',
  danger: 'Danger zone',
};

/** The sections of one scope's Settings tab, in order. */
export function settingsSectionsFor(scope: WorkspaceScope): readonly (EnvironmentSettingsSection | ProjectSettingsSection)[] {
  return scope === 'project' ? PROJECT_SETTINGS_SECTIONS : ENVIRONMENT_SETTINGS_SECTIONS;
}

/**
 * Reads a Settings section from `?section=` (preferred) or an old `#section` hash. Returns
 * `undefined` for a missing or unknown section.
 */
export function parseSettingsSection(
  section: string | null | undefined,
  hash?: string | null,
): SettingsSection | undefined {
  return oneOf(SETTINGS_SECTIONS, section?.trim()) ?? oneOf(SETTINGS_SECTIONS, hash?.replace(/^#/, '').trim());
}

/** True for an old Settings hash (`#danger`, `#access`, …) that should be rewritten to `?section=`. */
export function isLegacySettingsHash(hash: string | null | undefined): boolean {
  return Boolean(oneOf(SETTINGS_SECTIONS, hash?.replace(/^#/, '').trim()));
}

/** Where in the workspace a URL points: the tab plus that tab's own sub-state. */
export interface WorkspaceLocation {
  tab: WorkspaceTabId;
  /** Resources tab only. Omitted means `all`. */
  kind?: ResourceKindFilter;
  /** Map tab only. Omitted means `diagram`. */
  view?: MapView;
  /** Settings tab only. Omitted means the first section. */
  section?: SettingsSection;
}

/** Where in the project area a URL points (`/projects/{id}?tab=…`). */
export interface ProjectLocation {
  tab: ProjectTabId;
  /** Map tab only. Omitted means `diagram`. */
  view?: MapView;
  /** Settings tab only (for example `danger`). */
  section?: SettingsSection;
  /** Access tab only: `advanced` opens "Advanced: IAM bindings & service accounts" (`?section=advanced`). */
  accessSection?: AccessSection;
}

/** The one addressable part of the Access tab: `?tab=access&section=advanced`. */
export const ACCESS_ADVANCED_SECTION = 'advanced';
export type AccessSection = typeof ACCESS_ADVANCED_SECTION;

/**
 * Tab ids of the old ten-tab workspace, mapped to the current tabs. Old links and bookmarks
 * keep working through this table.
 */
export const LEGACY_WORKSPACE_TABS: Readonly<Record<string, WorkspaceLocation>> = {
  workloads: { tab: 'resources', kind: 'workloads' },
  data: { tab: 'resources', kind: 'data' },
  architecture: { tab: 'map', view: 'diagram' },
  drift: { tab: 'map', view: 'changes' },
  iam: { tab: 'access' },
  apis: { tab: 'apis' },
};

/** Legacy tab ids that belong to the Project area and redirect to canonical project tabs. */
const LEGACY_PROJECT_TAB_ALIASES: Readonly<Record<string, ProjectLocation>> = {
  architecture: { tab: 'map' },
  drift: { tab: 'map', view: 'changes' },
  iam: { tab: 'access' },
};

function oneOf<T extends string>(values: readonly T[], raw: string | null | undefined): T | undefined {
  return raw && (values as readonly string[]).includes(raw) ? (raw as T) : undefined;
}

/** True for tabs that live exclusively in the Project area (`map`, `billing`, `access`, `apis`). */
export function isProjectOnlyTab(tab: string | null | undefined): tab is Exclude<ProjectTabId, 'settings'> {
  return Boolean(tab && PROJECT_ONLY_TABS.has(tab));
}

/** True for any tab valid in the Project area (`map`, `billing`, `access`, `apis`, `settings`). */
export function isProjectTab(tab: string | null | undefined): tab is ProjectTabId {
  return Boolean(oneOf(PROJECT_TAB_IDS, tab));
}

/** True for any tab valid in an Environment workspace (`overview`, `resources`, `deployments`, `activity`, `settings`). */
export function isEnvironmentTab(tab: string | null | undefined): tab is EnvironmentTabId {
  return Boolean(oneOf(ENVIRONMENT_TAB_IDS, tab));
}

/**
 * Maps a Settings section that Environment settings does not have to the Project area tab that
 * holds it: `access` and `apis` are their own Project tabs, and `project`, `sync` and
 * `environments` are Project settings sections. Returns `null` for sections that stay on
 * Environment settings (`environment`, `protection`, `images`, `danger`). Accepts an old `#hash` too.
 */
export function projectTabForSettingsSection(section: string | null | undefined): ProjectTabId | null {
  const clean = section?.replace(/^#/, '').trim();
  if (clean === 'access') return 'access';
  if (clean === 'apis') return 'apis';
  if (clean === 'project' || clean === 'sync' || clean === 'environments') return 'settings';
  return null;
}

/**
 * Resolves `?tab=`, `?view=` and `?section=` (or an old `#section` hash) on `/projects/{id}` to a
 * Project area location. Understands canonical project tabs (`map`, `billing`, `access`, `apis`,
 * `settings`) and legacy project aliases (`architecture`, `drift`, `iam`). Returns `undefined` for
 * missing, unknown, or environment-only tabs (`overview`, `resources`, `deployments`, `activity`,
 * `workloads`, `data`). Settings `access` / `apis` open those Project tabs; a section Project
 * settings does not have is dropped, so the first section opens.
 */
export function resolveProjectLocation(input: {
  tab?: string | null; view?: string | null; section?: string | null; hash?: string | null;
}): ProjectLocation | undefined {
  const raw = input.tab?.trim();
  if (!raw) return undefined;
  const legacy = LEGACY_PROJECT_TAB_ALIASES[raw];
  const tab = legacy?.tab ?? oneOf(PROJECT_TAB_IDS, raw);
  if (!tab) return undefined;
  const location: ProjectLocation = { tab };
  if (tab === 'map') {
    const view = parseMapView(input.view) ?? legacy?.view;
    if (view && view !== 'diagram') location.view = view;
  }
  if (tab === 'settings') {
    const section = parseSettingsSection(input.section, input.hash);
    if (section === 'access' || section === 'apis') return { tab: section };
    if (section && (PROJECT_SETTINGS_SECTIONS as readonly string[]).includes(section)) location.section = section;
  }
  if (tab === 'access' && input.section?.trim() === ACCESS_ADVANCED_SECTION) location.accessSection = ACCESS_ADVANCED_SECTION;
  return location;
}

/**
 * Resolves `?tab=`, `?kind=`, `?view=` and `?section=` (or an old `#section` hash) to a workspace
 * location. Understands current and legacy tab ids across both scopes; returns `undefined` for a
 * missing or unknown tab. A Settings section keeps any known id, including the ones that live in
 * the Project area (`projectTabForSettingsSection` routes those); unknown sections are dropped.
 */
export function resolveWorkspaceLocation(input: {
  tab?: string | null; kind?: string | null; view?: string | null; section?: string | null; hash?: string | null;
}): WorkspaceLocation | undefined {
  const raw = input.tab?.trim();
  if (!raw) return undefined;
  const legacy = LEGACY_WORKSPACE_TABS[raw];
  const tab = legacy?.tab ?? oneOf(WORKSPACE_TAB_IDS, raw);
  if (!tab) return undefined;
  const location: WorkspaceLocation = { tab };
  if (tab === 'resources') {
    const kind = oneOf(RESOURCE_KIND_FILTERS, input.kind) ?? legacy?.kind;
    if (kind && kind !== 'all') location.kind = kind;
  }
  if (tab === 'map') {
    const view = parseMapView(input.view) ?? legacy?.view;
    if (view && view !== 'diagram') location.view = view;
  }
  if (tab === 'settings') {
    const section = parseSettingsSection(input.section, input.hash) ?? legacy?.section;
    if (section) location.section = section;
  }
  return location;
}

/** Sets `?section=` for a Settings location and removes it otherwise, keeping its position. */
function applySettingsSection(params: URLSearchParams, tab: string, section: SettingsSection | undefined) {
  if (tab === 'settings' && section) params.set('section', section);
  else params.delete('section');
}

/**
 * Writes a workspace location into `params` (tab, kind, view, section). Returns the hash to keep,
 * without `#`: always empty, because Settings sections are query parameters now and an old
 * `#section` hash is dropped once it has been read.
 */
export function applyWorkspaceLocation(params: URLSearchParams, location: WorkspaceLocation): string {
  params.set('tab', location.tab);
  params.delete('kind');
  params.delete('view');
  if (location.tab === 'resources' && location.kind && location.kind !== 'all') params.set('kind', location.kind);
  if (location.tab === 'map' && location.view && location.view !== 'diagram') params.set('view', location.view);
  applySettingsSection(params, location.tab, location.section);
  return '';
}

/** Writes a project-area location into `params` (tab, view, section, optional env). Returns the hash to keep: always empty. */
export function applyProjectLocation(
  params: URLSearchParams,
  location: ProjectLocation,
  env?: string | null,
): string {
  params.set('tab', location.tab);
  params.delete('kind');
  params.delete('view');
  if (location.tab === 'map' && location.view && location.view !== 'diagram') params.set('view', location.view);
  applySettingsSection(params, location.tab, location.section);
  if (location.tab === 'access' && location.accessSection) params.set('section', location.accessSection);
  if (env !== undefined) {
    if (env) params.set('env', env);
    else params.delete('env');
  }
  return '';
}

export interface ProjectHrefOptions {
  /** Project tab (`map`, `billing`, `access`, `apis`, `settings`, or legacy `architecture`, `drift`, `iam`). Defaults to `map`. */
  tab?: string | null;
  /** Map tab: which view to open (`diagram`, `list`, `unassigned`, `changes`; `attention` still works). */
  view?: MapViewInput | null;
  /** Environment the visitor came from, kept across project tabs for "back to environment". */
  env?: string | null;
  /** Settings tab: section to open (`?section=`, e.g. `danger`). */
  section?: SettingsSection | null;
  /** Access tab: `advanced` opens the Advanced IAM section (`?section=advanced`). */
  accessSection?: AccessSection | null;
  /** Any other query parameters. Empty values are left out. */
  query?: Record<string, QueryValue>;
}

/**
 * The Project area URL: `/projects/{projectRecordId}?tab=map|billing|access|apis|settings`.
 * Always includes `?tab=` so `/projects/{id}` with no tab stays reserved for opening the default environment.
 */
export function projectHref(projectRecordId: string, options?: ProjectHrefOptions): string {
  const base = `/projects/${encodeURIComponent(projectRecordId)}`;
  const resolved = resolveProjectLocation({
    tab: options?.tab ?? DEFAULT_PROJECT_TAB,
    view: options?.view,
    section: options?.section ?? options?.accessSection,
  }) ?? { tab: DEFAULT_PROJECT_TAB };
  const params = new URLSearchParams();
  const hash = applyProjectLocation(params, resolved, options?.env ?? undefined);
  for (const [key, value] of Object.entries(options?.query ?? {})) {
    if (value === null || value === undefined || value === '') continue;
    params.set(key, String(value));
  }
  const search = params.toString();
  return `${base}${search ? `?${search}` : ''}${hash ? `#${hash}` : ''}`;
}

/**
 * When an environment route (`/projects/{id}/environments/{envId}` or `/environments/{envId}`)
 * receives a project-only tab (`map`, `billing`, `access`, `apis`, or legacy `architecture`,
 * `drift`, `iam`), returns the canonical Project area redirect URL preserving `view`, `env`, and
 * any extra query parameters. Returns `null` for environment tabs (including `settings`).
 */
export function projectRedirectFromEnvQuery(
  projectRecordId: string,
  environmentId: string,
  searchParams?: PageSearchParams | null,
): string | null {
  if (!searchParams) return null;
  const rawTab = firstSearchParam(searchParams.tab);
  if (!rawTab) return null;
  // `settings` on an environment URL stays on environment settings, unless `?section=` names a
  // section that lives in the Project area (old `#hash` forms are redirected on the client).
  if (rawTab === 'settings') {
    const section = parseSettingsSection(firstSearchParam(searchParams.section));
    const projectTab = projectTabForSettingsSection(section);
    if (!projectTab) return null;
    const params = new URLSearchParams();
    applyProjectLocation(params, {
      tab: projectTab,
      ...(projectTab === 'settings' && section ? { section } : {}),
    }, environmentId);
    for (const [key, value] of Object.entries(searchParams)) {
      if (value === undefined || ['tab', 'view', 'kind', 'env', 'section'].includes(key)) continue;
      for (const item of Array.isArray(value) ? value : [value]) params.append(key, item);
    }
    return `/projects/${encodeURIComponent(projectRecordId)}?${params.toString()}`;
  }
  const projectLoc = resolveProjectLocation({ tab: rawTab, view: firstSearchParam(searchParams.view) });
  if (!projectLoc) return null;
  const params = new URLSearchParams();
  applyProjectLocation(params, projectLoc, environmentId);
  for (const [key, value] of Object.entries(searchParams)) {
    if (value === undefined || key === 'tab' || key === 'view' || key === 'kind' || key === 'env') continue;
    for (const item of Array.isArray(value) ? value : [value]) params.append(key, item);
  }
  return `/projects/${encodeURIComponent(projectRecordId)}?${params.toString()}`;
}

/**
 * When `/projects/{id}` receives a legacy project tab alias (`architecture`, `drift`, `iam`),
 * returns the canonical Project area redirect URL preserving `view`, `env`, and other query params.
 * Returns `null` when no redirect is needed.
 */
export function canonicalProjectAliasRedirect(
  projectRecordId: string,
  searchParams?: PageSearchParams | null,
): string | null {
  if (!searchParams) return null;
  const rawTab = firstSearchParam(searchParams.tab);
  if (!rawTab || !(rawTab in LEGACY_PROJECT_TAB_ALIASES)) return null;
  const projectLoc = resolveProjectLocation({ tab: rawTab, view: firstSearchParam(searchParams.view) });
  if (!projectLoc) return null;
  const params = new URLSearchParams();
  applyProjectLocation(params, projectLoc, firstSearchParam(searchParams.env) ?? undefined);
  for (const [key, value] of Object.entries(searchParams)) {
    if (value === undefined || key === 'tab' || key === 'view' || key === 'kind' || key === 'env') continue;
    for (const item of Array.isArray(value) ? value : [value]) params.append(key, item);
  }
  return `/projects/${encodeURIComponent(projectRecordId)}?${params.toString()}`;
}

export interface WorkspaceHrefOptions {
  /**
   * Workspace tab, for example `resources` or `deployments`. Project-level tabs (`map`, `billing`,
   * `access`, `apis`, or legacy `architecture`, `drift`, `iam`) automatically return the Project area URL.
   * Legacy environment ids (`workloads`, `data`) are rewritten to `resources`.
   */
  tab?: string | null;
  /** Resources tab: kind filter preset. */
  kind?: ResourceKindFilter | null;
  /** Map tab: which view to open (`attention` still works and becomes `changes`). */
  view?: MapViewInput | null;
  /**
   * Settings tab: section to open (`?section=`). Sections that live in the Project area (`access`,
   * `apis`, `project`, `sync`, `environments`) route there.
   */
  section?: SettingsSection | null;
  /** Any other query parameters. Empty values are left out. */
  query?: Record<string, QueryValue>;
}

function withQuery(path: string, options?: WorkspaceHrefOptions): string {
  const params = new URLSearchParams();
  if (options?.tab) {
    const location = resolveWorkspaceLocation({
      tab: options.tab, kind: options.kind, view: options.view, section: options.section,
    });
    if (location) applyWorkspaceLocation(params, location);
    else params.set('tab', options.tab);
  }
  for (const [key, value] of Object.entries(options?.query ?? {})) {
    if (value === null || value === undefined || value === '') continue;
    params.set(key, String(value));
  }
  const search = params.toString();
  return `${path}${search ? `?${search}` : ''}`;
}

/**
 * The workspace URL. Without an environment and without a project tab, `/projects/{id}` opens the
 * project's default environment. Calls requesting a project-level tab (`map`, `billing`, `access`,
 * `apis`, legacy `architecture`/`drift`/`iam`) or a project settings section (`access`, `apis`,
 * `project`) return the canonical Project area URL, carrying `?env=` when `environmentId` is given.
 */
export function workspaceHref(
  projectRecordId: string,
  environmentId?: string | null,
  options?: WorkspaceHrefOptions,
): string {
  if (options?.tab) {
    const location = resolveWorkspaceLocation({
      tab: options.tab, kind: options.kind, view: options.view, section: options.section,
    });
    if (location) {
      if (isProjectOnlyTab(location.tab)) {
        return projectHref(projectRecordId, {
          tab: location.tab,
          view: location.view,
          env: environmentId ?? undefined,
          query: options.query,
        });
      }
      if (location.tab === 'settings') {
        const mappedProjectTab = projectTabForSettingsSection(location.section);
        if (mappedProjectTab) {
          return projectHref(projectRecordId, {
            tab: mappedProjectTab,
            section: mappedProjectTab === 'settings' ? location.section : undefined,
            env: environmentId ?? undefined,
            query: options.query,
          });
        }
        if (!environmentId) {
          return projectHref(projectRecordId, {
            tab: 'settings',
            section: location.section,
            query: options.query,
          });
        }
      }
    }
  }
  const base = `/projects/${encodeURIComponent(projectRecordId)}`;
  return withQuery(environmentId ? `${base}/environments/${encodeURIComponent(environmentId)}` : base, options);
}

/**
 * The "Deploy from GitHub" URL of one environment. It opens the Deploy flow with the GitHub
 * source preselected. The GitHub App setup return (`?githubSetup=`) lands here through the
 * legacy `/environments/{id}/github-deploy` redirect, so the path must keep working.
 */
export function githubDeployHref(
  projectRecordId: string,
  environmentId: string,
  options?: WorkspaceHrefOptions,
): string {
  return withQuery(
    `/projects/${encodeURIComponent(projectRecordId)}/environments/${encodeURIComponent(environmentId)}/github-deploy`,
    options,
  );
}

/** Where the code of a Deploy comes from: a GitHub repository, a container image, or a Blueprint template. */
export const DEPLOY_SOURCES = ['github', 'image', 'template'] as const;
export type DeploySource = (typeof DEPLOY_SOURCES)[number];

/** Reads `?source=`; unknown or missing values return `undefined`. */
export function parseDeploySource(raw: string | null | undefined): DeploySource | undefined {
  return oneOf(DEPLOY_SOURCES, raw?.trim());
}

/** The Deploy flow of one environment: `/projects/{id}/environments/{envId}/deploy`, optionally with `?source=`. */
export function deployHref(
  projectRecordId: string,
  environmentId: string,
  options?: { source?: DeploySource | null; query?: Record<string, QueryValue> },
): string {
  return withQuery(
    `/projects/${encodeURIComponent(projectRecordId)}/environments/${encodeURIComponent(environmentId)}/deploy`,
    { query: { source: options?.source, ...options?.query } },
  );
}

/**
 * The Blueprints catalog. With a project (and environment), the launch sheet preselects them.
 * `projectId` (or legacy alias `targetId`) is the project record id; `environmentId` must belong
 * to that project or it is ignored.
 */
export function blueprintsHref(options?: {
  projectId?: string | null;
  /** @deprecated Use `projectId`. */
  targetId?: string | null;
  environmentId?: string | null;
  /** Surface the visitor arrived from, used for the Blueprints Back link. */
  from?: 'deploy' | null;
}): string {
  const projectId = options?.projectId ?? options?.targetId;
  return withQuery('/blueprints', {
    query: {
      projectId,
      environmentId: projectId ? options?.environmentId : undefined,
      from: projectId ? options?.from : undefined,
    },
  });
}

/**
 * Link to an environment when only its id is known, for example from an old audit entry.
 * The server redirects it to the canonical workspace URL.
 */
export function legacyEnvironmentHref(environmentId: string, options?: WorkspaceHrefOptions): string {
  return withQuery(`/environments/${encodeURIComponent(environmentId)}`, options);
}

/* ------------------------------------------------------------------ */
/* Resource detail pages                                               */
/* ------------------------------------------------------------------ */

/**
 * The resource kinds that have a detail page: every kind Soldeck can manage. A `schedule` (a Cloud
 * Scheduler job made outside Soldeck) is only listed, so it has none.
 */
export type ResourceDetailKind = 'service' | 'job' | 'database' | 'secret' | 'bucket' | 'topic';
export type ResourceDetailOrigin = 'managed' | 'external';

/** First path segment of each kind's detail page: `/{segment}/{origin}/{id}`. */
export const RESOURCE_DETAIL_SEGMENTS: Readonly<Record<ResourceDetailKind, string>> = {
  service: 'services', job: 'jobs', database: 'databases', secret: 'secrets', bucket: 'buckets', topic: 'topics',
};

/**
 * Tabs every detail page shares. Kind-specific tabs sit between `overview` and `observability`
 * and use their own ids (for example `revisions`, `backups`, `versions`).
 */
export const RESOURCE_DETAIL_SHARED_TABS = ['overview', 'observability', 'settings'] as const;

export interface ResourceDetailHrefOptions {
  /** Tab to open (`?tab=`): `overview`, a kind-specific tab id, `observability` or `settings`. */
  tab?: string | null;
  /** Action to start on arrival (`?action=`), for example `run` on a Job or `rotate` on a Secret. */
  action?: string | null;
  /**
   * The environment the visitor came from (`?env=`). Only meaningful for a resource that exists
   * only in GCP: it has no environment of its own, so this keeps "back" pointing at the workspace
   * the visitor left. Ignored for Managed resources.
   */
  environmentId?: string | null;
  /** Any other query parameters. Empty values are left out. */
  query?: Record<string, QueryValue>;
}

/**
 * The detail page of one resource: `/{services|jobs|databases|secrets|buckets}/{origin}/{id}`.
 * Every resource kind has a detail page; this is the only place that builds its URL.
 */
export function resourceDetailHref(
  resource: { kind: ResourceDetailKind; origin: ResourceDetailOrigin; id: string },
  options?: ResourceDetailHrefOptions,
): string {
  const params = new URLSearchParams();
  if (options?.tab && options.tab !== 'overview') params.set('tab', options.tab);
  if (options?.action) params.set('action', options.action);
  if (options?.environmentId && resource.origin === 'external') params.set('env', options.environmentId);
  for (const [key, value] of Object.entries(options?.query ?? {})) {
    if (value === null || value === undefined || value === '') continue;
    params.set(key, String(value));
  }
  const search = params.toString();
  const path = `/${RESOURCE_DETAIL_SEGMENTS[resource.kind]}/${resource.origin}/${encodeURIComponent(resource.id)}`;
  return search ? `${path}?${search}` : path;
}

export function hasResourceDetailPage(kind: string): kind is ResourceDetailKind {
  return Object.hasOwn(RESOURCE_DETAIL_SEGMENTS, kind);
}

/** `resourceDetailHref`, or null for a kind that has no detail page. */
export function resourceDetailHrefIfAny(
  resource: { kind: string; origin: ResourceDetailOrigin; id: string },
  options?: ResourceDetailHrefOptions,
): string | null {
  return hasResourceDetailPage(resource.kind)
    ? resourceDetailHref({ kind: resource.kind, origin: resource.origin, id: resource.id }, options) : null;
}

/** True for a path that is a resource detail page. Used to keep "Projects" active in the sidebar. */
export function isResourceDetailPath(pathname: string): boolean {
  return Object.values(RESOURCE_DETAIL_SEGMENTS).some(segment => pathname.startsWith(`/${segment}/`));
}

/** Query of a Next.js page, as `searchParams` resolves it. */
export type PageSearchParams = Record<string, string | string[] | undefined>;

/**
 * Appends every parameter of `searchParams` to `href`, keeping repeated keys and values that
 * `href` already sets. Used by redirects that must keep the whole query string.
 */
export function withSearchParams(href: string, searchParams?: PageSearchParams | null): string {
  const [path, existing = ''] = href.split('?', 2);
  const params = new URLSearchParams(existing);
  for (const [key, value] of Object.entries(searchParams ?? {})) {
    if (value === undefined || params.has(key)) continue;
    for (const item of Array.isArray(value) ? value : [value]) params.append(key, item);
  }
  const search = params.toString();
  return search ? `${path}?${search}` : path;
}

function firstSearchParam(value: string | string[] | undefined): string | undefined {
  const raw = Array.isArray(value) ? value[0] : value;
  const trimmed = raw?.trim();
  return trimmed ? trimmed : undefined;
}

/**
 * Legacy `/audit-log` → `/activity` redirect target, preserving supported query parameters unchanged.
 */
export function auditLogRedirectHref(searchParams?: PageSearchParams | null): string {
  return withSearchParams('/activity', searchParams);
}

/**
 * Legacy `/operations` → `/activity?category=operations` redirect target.
 * Passes through `environmentId` (and compatible `/activity` filters), maps `status` → `outcome`,
 * and drops obsolete parameters (`operationType`, `ownership`).
 */
export function operationsRedirectHref(searchParams?: PageSearchParams | null): string {
  const params = new URLSearchParams();
  params.set('category', 'operations');
  if (searchParams) {
    const projectId = firstSearchParam(searchParams.projectId) ?? firstSearchParam(searchParams.cloudTargetId);
    const environmentId = firstSearchParam(searchParams.environmentId);
    const rawStatus = firstSearchParam(searchParams.status);
    const outcome = firstSearchParam(searchParams.outcome) ?? (rawStatus && rawStatus !== 'all' ? rawStatus : undefined);
    const from = firstSearchParam(searchParams.from);
    const to = firstSearchParam(searchParams.to);
    const raw = firstSearchParam(searchParams.raw);
    const operationId = firstSearchParam(searchParams.operationId);
    if (projectId) params.set('projectId', projectId);
    if (environmentId) params.set('environmentId', environmentId);
    if (outcome) params.set('outcome', outcome);
    if (from) params.set('from', from);
    if (to) params.set('to', to);
    if (raw) params.set('raw', raw);
    if (operationId) params.set('operationId', operationId);
  }
  return `/activity?${params.toString()}`;
}
