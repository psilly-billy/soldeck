/**
 * Shared dynamic page title formatters used by Next.js `generateMetadata` functions.
 * The root layout (`app/layout.tsx`) supplies the `%s · Soldeck` template and plain `Soldeck`
 * fallback, so formatters return the page-specific prefix (e.g. `Resources · default · my-proj`).
 */
import type { Metadata } from 'next';
import {
  DEFAULT_PROJECT_TAB, DEFAULT_WORKSPACE_TAB, type ProjectTabId, type WorkspaceTabId,
} from './workspace-urls';
import { maskProjectText } from './sensitive-preferences';

/** Fallback metadata when unauthenticated or when a requested record is not found. */
export const PLAIN_TITLE_METADATA: Metadata = {
  title: { absolute: 'Soldeck' },
};

export const WORKSPACE_TAB_TITLES: Readonly<Record<WorkspaceTabId, string>> = {
  overview: 'Overview',
  resources: 'Resources',
  deployments: 'Deployments',
  map: 'Map',
  billing: 'Cost & Billing',
  access: 'Access & setup',
  apis: 'APIs',
  activity: 'Activity',
  settings: 'Settings',
};

export const PROJECT_TAB_TITLES: Readonly<Record<ProjectTabId, string>> = {
  map: 'Map',
  billing: 'Cost & Billing',
  access: 'Access & setup',
  apis: 'APIs',
  settings: 'Settings',
};

function joinTitleParts(parts: readonly (string | null | undefined)[]): string {
  return parts.map(part => part?.trim() ?? '').filter(Boolean).join(' · ');
}

/** Root layout title template suffix (`app/layout.tsx`: `%s · Soldeck`). */
export const TITLE_SUFFIX = ' · Soldeck';

/** Applies the root layout's `%s · Soldeck` template so client `document.title` matches server metadata. */
export function formatDocumentTitle(pageTitle: string): string {
  const trimmed = pageTitle.trim();
  return trimmed ? `${trimmed}${TITLE_SUFFIX}` : 'Soldeck';
}

export function formatWorkspaceTitle(input: {
  tab?: WorkspaceTabId | null;
  environmentName?: string | null;
  projectId?: string | null;
  hideProjectId?: boolean;
}): string {
  const tabLabel = WORKSPACE_TAB_TITLES[input.tab ?? DEFAULT_WORKSPACE_TAB] ?? WORKSPACE_TAB_TITLES[DEFAULT_WORKSPACE_TAB];
  return joinTitleParts([tabLabel, input.environmentName, input.hideProjectId ? null : input.projectId]);
}

export function formatProjectTitle(input: {
  tab?: ProjectTabId | null;
  projectId?: string | null;
  hideProjectId?: boolean;
}): string {
  const tabLabel = PROJECT_TAB_TITLES[input.tab ?? DEFAULT_PROJECT_TAB] ?? PROJECT_TAB_TITLES[DEFAULT_PROJECT_TAB];
  return joinTitleParts([tabLabel, input.hideProjectId ? null : input.projectId]);
}

export function formatDeployTitle(input: {
  environmentName?: string | null;
  projectId?: string | null;
  hideProjectId?: boolean;
}): string {
  return joinTitleParts(['Deploy', input.environmentName, input.hideProjectId ? null : input.projectId]);
}

export function formatResourceTitle(input: {
  name?: string | null;
  environmentName?: string | null;
  projectId?: string | null;
  hideProjectId?: boolean;
}): string {
  // A name can hold the project ID (a bucket called `<project>-tfstate`): the tab title hides it too.
  const name = input.hideProjectId && input.name ? maskProjectText(input.name, input.projectId) : input.name;
  return joinTitleParts([name, input.environmentName, input.hideProjectId ? null : input.projectId]);
}
