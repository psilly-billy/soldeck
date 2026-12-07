/**
 * Shared user-facing wording. Import these instead of retyping the strings so
 * every screen says the same thing.
 */

/** Where a resource comes from. `managed` = created by Soldeck, `external` = found in the GCP project. */
export type UiOrigin = 'managed' | 'external';

/** Full origin labels, for filters, tooltips, and headings. */
export const ORIGIN_LABELS: Record<UiOrigin, string> = {
  managed: 'Managed by Soldeck',
  external: 'Existing in GCP',
};

/** Compact origin labels, for badges inside dense rows. */
export const ORIGIN_SHORT_LABELS: Record<UiOrigin, string> = {
  managed: 'Soldeck',
  external: 'GCP',
};

/** One-sentence explanation of each origin, for tooltips and help text. */
export const ORIGIN_DESCRIPTIONS: Record<UiOrigin, string> = {
  managed: 'Managed by Soldeck: Soldeck created this resource and manages its configuration.',
  external: 'Existing in GCP: Soldeck found this resource in the project. It can observe and operate it but never changes its structure.',
};

/**
 * The two verbs for talking to GCP.
 * - Sync: pull the current resources from the GCP project into Soldeck.
 * - Check connection: verify that Soldeck can still reach the GCP project and has the access it needs.
 */
export const VERBS = {
  sync: 'Sync',
  syncing: 'Syncing…',
  scheduledSync: 'Sync schedule',
  checkConnection: 'Check connection',
  checkingConnection: 'Checking connection…',
  retryConnectionCheck: 'Retry connection check',
} as const;

/** What users call a connected GCP project. Never "Cloud Target" in UI copy. */
export const PROJECT_NOUN = { singular: 'Project', plural: 'Projects' } as const;
