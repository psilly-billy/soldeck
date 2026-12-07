/**
 * When Deploy is blocked, without React: shared by the workspace Deploy button and the service page.
 * Soldeck has no roles: only a disconnected project or a missing GCP permission blocks it.
 */

/** The GCP permission a Deploy needs: it rolls out a new revision of a Cloud Run service. */
export const DEPLOY_PERMISSION = 'run.services.update';

/**
 * Why Deploy is not available, or `null` when it is. `gate` is `useProjectAccess().gate`: it
 * answers "Your Google account doesn't have run.services.update in <project>." when the account
 * lacks the permission, and a neutral "checking" sentence while the check is loading.
 */
export function deployBlockedReason({ disconnected = false, gate }: {
  disconnected?: boolean;
  gate: (permission: string) => string | null;
}): string | null {
  if (disconnected) return 'Reconnect this GCP project from Projects to deploy a Service.';
  return gate(DEPLOY_PERMISSION);
}
