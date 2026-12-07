/**
 * Why an action is blocked, in one set of words (round 17). No React: shared by `GatedButton`
 * call sites and tests.
 *
 * Soldeck has no roles. A control is disabled only when the signed-in Google account lacks the
 * GCP permission in that project ("Your Google account doesn't have run.services.update in
 * Shop"), or when the project is disconnected. While the check is loading the reason is a neutral
 * "Checking what your Google account can do…"; when Google could not be asked nothing is blocked
 * (Google decides when the action runs).
 *
 * Get `access` (and `project`) from `useProjectAccess()`; or call its `gate(permission)` directly.
 */
import { permissionGateReason, type GcpProjectAccess } from '../../../../packages/core/src/gcp-permissions';

export interface GateInput {
  /** What the account may do in the project, from `useProjectAccess()`. `undefined`/`null`: not known. */
  access?: Pick<GcpProjectAccess, 'granted' | 'error'> | null;
  /** The GCP permission the action needs, or several that are all needed. No permission: never blocked by access. */
  permission?: string | readonly string[];
  /** The project's display name, for the sentence. */
  project?: string;
  /** What the user wants to do, as a verb phrase: "roll back this deployment". Used for the disconnected reason. */
  action?: string;
  /** The project is disconnected from Soldeck. */
  disconnected?: boolean;
  /** The access check has not answered yet. */
  loading?: boolean;
}

/** `null` when the action is allowed, otherwise the sentence to show. */
export function gateReason({ access, permission, project, action, disconnected = false, loading = false }: GateInput): string | null {
  if (disconnected) {
    return action ? `Reconnect this GCP project from Projects to ${action}.` : 'Reconnect this GCP project from Projects first.';
  }
  if (!permission || (Array.isArray(permission) && permission.length === 0)) return null;
  return permissionGateReason({ access, permission, project: project || 'this project', loading });
}
