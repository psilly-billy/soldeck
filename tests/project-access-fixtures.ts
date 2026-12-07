/**
 * Answers for `GET /api/cloud-targets/{id}/access` in UI tests: what the signed-in Google account
 * may do in a project. Reset the client cache (`resetProjectAccessCache()`) after each test.
 */
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';

export function accessAnswer({
  cloudTargetId = 'target-1', projectId = 'proj', name = 'Project', granted = ALL_CHECKED_PERMISSIONS, error,
}: {
  cloudTargetId?: string;
  projectId?: string;
  name?: string;
  granted?: readonly string[];
  error?: string;
} = {}) {
  const access = summarizeProjectAccess(projectId, granted, 'you@example.com', '2026-12-06T10:00:00.000Z');
  return { project: { cloudTargetId, projectId, name }, access: error ? { ...access, error } : access };
}

/** Every checked permission except these. */
export function allBut(...missing: string[]): string[] {
  return ALL_CHECKED_PERMISSIONS.filter(permission => !missing.includes(permission));
}

/** The exact sentence a control shows when the account lacks a permission. */
export function deniedReason(permission: string, project = 'Project'): string {
  return `Your Google account doesn't have ${permission} in ${project}.`;
}

/** Whether a control is visibly blocked (natively disabled, or a GatedButton). */
export function isBlocked(element: Element): boolean {
  return (element as HTMLButtonElement).disabled || element.getAttribute('aria-disabled') === 'true';
}

/** The reason a GatedButton shows (its hover text), or null. */
export function gatedReason(element: Element): string | null {
  return element.closest('[data-gated]')?.getAttribute('title') ?? null;
}
