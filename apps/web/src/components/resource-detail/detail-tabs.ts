/**
 * The tab contract of every resource detail page, in one pure module so the layout, the pages and
 * the tests read the same table.
 *
 *   Overview · {kind tabs, in this order} · Logs & Metrics (where the kind has it) · Settings
 *
 * Old `?tab=` ids keep working through `aliases`. An alias can also name a section inside the
 * new tab (for example the old Database `users` tab is now the Users section of Connections).
 */
// Detail pages exist for the kinds Soldeck can manage (not for a `schedule`, which is only listed).
import type { ManageableKind as ResourceKind } from '@/components/workspace/model';

export const OVERVIEW_TAB = 'overview';
export const OBSERVABILITY_TAB = 'observability';
export const SETTINGS_TAB = 'settings';
export const OVERVIEW_TAB_LABEL = 'Overview';
export const OBSERVABILITY_TAB_LABEL = 'Logs & Metrics';
export const SETTINGS_TAB_LABEL = 'Settings';

export interface DetailTabAlias {
  tab: string;
  /** Section inside the tab to scroll to and open, for tabs that group several sections. */
  section?: string;
}

export interface DetailTabSpec {
  /** Kind-specific tabs, between Overview and Logs & Metrics, in display order. */
  tabs: readonly { id: string; label: string }[];
  /** Whether the kind has a Logs & Metrics tab. */
  observability: boolean;
  /** Old tab ids mapped to the current tab (and section). */
  aliases: Readonly<Record<string, DetailTabAlias>>;
}

/** Sections of the Database Connections tab, in display order. */
export const DATABASE_CONNECTION_SECTIONS = [
  { id: 'connect', label: 'Connect' },
  { id: 'users', label: 'Users' },
  { id: 'databases', label: 'Databases' },
  { id: 'replicas', label: 'Replicas' },
  { id: 'migrations', label: 'Migration jobs' },
] as const;

/** Sections of the Database Backups & restore tab, in display order. */
export const DATABASE_BACKUP_SECTIONS = [
  { id: 'backups', label: 'Backups' },
  { id: 'transfer', label: 'Import / Export' },
] as const;

export type DatabaseSectionId =
  | typeof DATABASE_CONNECTION_SECTIONS[number]['id']
  | typeof DATABASE_BACKUP_SECTIONS[number]['id'];

export const DATABASE_CONNECTIONS_TAB = 'connections';
export const DATABASE_BACKUPS_TAB = 'backups';
export const SERVICE_DEPLOYMENTS_TAB = 'deployments';
export const SECRET_VERSIONS_TAB = 'versions';

const toObservability: DetailTabAlias = { tab: OBSERVABILITY_TAB };

export const DETAIL_TAB_SPECS: Readonly<Record<ResourceKind, DetailTabSpec>> = {
  service: {
    tabs: [{ id: SERVICE_DEPLOYMENTS_TAB, label: 'Deployments' }],
    observability: true,
    aliases: {
      revisions: { tab: SERVICE_DEPLOYMENTS_TAB },
      metrics: toObservability,
      logs: toObservability,
    },
  },
  job: {
    tabs: [
      { id: 'executions', label: 'Executions' },
      { id: 'schedule', label: 'Schedule' },
    ],
    observability: false,
    aliases: {
      // The Job page has no Logs & Metrics tab: execution logs live under Executions.
      logs: { tab: 'executions' },
      observability: { tab: 'executions' },
    },
  },
  database: {
    tabs: [
      { id: DATABASE_CONNECTIONS_TAB, label: 'Connections' },
      { id: DATABASE_BACKUPS_TAB, label: 'Backups & restore' },
    ],
    observability: true,
    aliases: {
      connect: { tab: DATABASE_CONNECTIONS_TAB, section: 'connect' },
      users: { tab: DATABASE_CONNECTIONS_TAB, section: 'users' },
      databases: { tab: DATABASE_CONNECTIONS_TAB, section: 'databases' },
      replicas: { tab: DATABASE_CONNECTIONS_TAB, section: 'replicas' },
      migrations: { tab: DATABASE_CONNECTIONS_TAB, section: 'migrations' },
      backups: { tab: DATABASE_BACKUPS_TAB, section: 'backups' },
      transfer: { tab: DATABASE_BACKUPS_TAB, section: 'transfer' },
      import: { tab: DATABASE_BACKUPS_TAB, section: 'transfer' },
      export: { tab: DATABASE_BACKUPS_TAB, section: 'transfer' },
      metrics: toObservability,
      logs: toObservability,
    },
  },
  secret: {
    tabs: [{ id: SECRET_VERSIONS_TAB, label: 'Versions' }],
    // No Logs & Metrics tab for Secrets . Its recent changes in GCP are listed under Versions.
    observability: false,
    aliases: {
      logs: { tab: SECRET_VERSIONS_TAB },
      observability: { tab: SECRET_VERSIONS_TAB },
    },
  },
  bucket: {
    tabs: [],
    observability: false,
    aliases: {},
  },
  topic: {
    tabs: [],
    observability: false,
    aliases: {},
  },
  alert: {
    tabs: [],
    observability: false,
    aliases: {},
  },
};

/** Every tab id of a kind, in display order. */
export function detailTabIds(kind: ResourceKind): string[] {
  const spec = DETAIL_TAB_SPECS[kind];
  return [
    OVERVIEW_TAB,
    ...spec.tabs.map(tab => tab.id),
    ...(spec.observability ? [OBSERVABILITY_TAB] : []),
    SETTINGS_TAB,
  ];
}

/** Every tab of a kind with its label, in display order. */
export function detailTabs(kind: ResourceKind): { id: string; label: string }[] {
  const spec = DETAIL_TAB_SPECS[kind];
  return [
    { id: OVERVIEW_TAB, label: OVERVIEW_TAB_LABEL },
    ...spec.tabs,
    ...(spec.observability ? [{ id: OBSERVABILITY_TAB, label: OBSERVABILITY_TAB_LABEL }] : []),
    { id: SETTINGS_TAB, label: SETTINGS_TAB_LABEL },
  ];
}

export interface ResolvedDetailTab {
  tab: string;
  section?: string;
  /** True when the raw id was an old id (or unknown) and the URL should be rewritten. */
  rewritten: boolean;
}

/**
 * The tab `?tab=` (and `?section=`) asks for. Old ids map through the kind's aliases; unknown
 * ids open the Overview. An explicit `section` wins over the alias's section.
 */
export function resolveDetailTab(
  kind: ResourceKind,
  raw: string | null | undefined,
  section?: string | null,
): ResolvedDetailTab {
  const clean = raw?.trim() || null;
  if (!clean) return { tab: OVERVIEW_TAB, rewritten: false };
  const ids = detailTabIds(kind);
  if (ids.includes(clean)) {
    return { tab: clean, ...(section ? { section } : {}), rewritten: false };
  }
  const alias = DETAIL_TAB_SPECS[kind].aliases[clean];
  if (alias && ids.includes(alias.tab)) {
    const resolvedSection = section || alias.section;
    return { tab: alias.tab, ...(resolvedSection ? { section: resolvedSection } : {}), rewritten: true };
  }
  return { tab: OVERVIEW_TAB, rewritten: true };
}
