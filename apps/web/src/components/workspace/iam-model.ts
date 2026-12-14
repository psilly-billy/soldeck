import type { IamApiError, ProjectIamBinding } from '@soldeck/core';
import { ApiError } from '@/lib/api';
import { fetchWhenFree } from '@/lib/change-queue';
import { isGoogleServiceAgent } from '../../../../../packages/core/src/iam';
import { SERVICE_ACCOUNT_DISABLE_PERMISSION, SERVICE_ACCOUNT_ENABLE_PERMISSION } from '../../../../../packages/core/src/gcp-permissions';

export { isGoogleServiceAgent };

export class IamClientError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly correlationId: string | null,
    readonly retryAfterSeconds: number | null,
  ) {
    super(message);
    this.name = 'IamClientError';
  }
}

export async function iamRequestJson<T>(url: string, init?: RequestInit): Promise<T> {
  const response = await fetchWhenFree(url, {
    ...init,
    headers: {
      Accept: 'application/json',
      ...(init?.body ? { 'Content-Type': 'application/json' } : {}),
      ...(init?.headers ?? {}),
    },
  });
  let payload: unknown = null;
  try {
    payload = await response.json();
  } catch {
    payload = null;
  }
  if (!response.ok) {
    const body = payload && typeof payload === 'object' ? (payload as Partial<IamApiError>) : {};
    const headerRetry = Number(response.headers.get('retry-after') ?? '');
    const retryAfter = typeof body.retryAfterSeconds === 'number'
      ? body.retryAfterSeconds
      : Number.isFinite(headerRetry) && headerRetry > 0 ? headerRetry : null;
    throw new IamClientError(
      typeof body.error === 'string' && body.error.trim()
        ? body.error
        : `IAM request failed (HTTP ${response.status}).`,
      response.status,
      typeof body.code === 'string' ? body.code : null,
      typeof body.correlationId === 'string' ? body.correlationId : null,
      retryAfter,
    );
  }
  return payload as T;
}

export function newIamRequestId(): string {
  if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
    return crypto.randomUUID();
  }
  return '00000000-0000-4000-8000-000000000000'.replace(/[0]/g, () =>
    Math.floor(Math.random() * 16).toString(16),
  );
}

export function filterBindings(bindings: readonly ProjectIamBinding[], query: string): ProjectIamBinding[] {
  const needle = query.trim().toLowerCase();
  if (!needle) return [...bindings];
  return bindings.filter(binding => {
    if (binding.role.toLowerCase().includes(needle)) return true;
    if (binding.members.some(m => m.toLowerCase().includes(needle))) return true;
    if (binding.condition?.title.toLowerCase().includes(needle)) return true;
    if (binding.condition?.expression.toLowerCase().includes(needle)) return true;
    return false;
  });
}

export function isBroadProjectRole(role: string): boolean {
  return role === 'roles/owner' || role === 'roles/editor';
}

/** Shown next to a Google-managed service agent. Changing its access is allowed; Google decides. */
export const GOOGLE_AGENT_CAUTION = 'Managed by Google. Removing its access can break the service that uses it.';

function principalKey(value: string): string {
  return value.trim().toLowerCase().replace(/^serviceaccount:/, '');
}

/** Soldeck's own service accounts as the server lists them (`CloudTargetIam.systemServiceAccounts`). */
export type SystemServiceAccounts = ReadonlyArray<{ email: string; reason: string }> | null | undefined;

/** The server's "Soldeck system" entry for this member or account email, or null. */
export function systemServiceAccount(member: string, systemAccounts: SystemServiceAccounts) {
  const key = principalKey(member);
  return systemAccounts?.find(account => principalKey(account.email) === key) ?? null;
}

/**
 * A short caution to show next to a member before changing its access, or null. Nothing is locked:
 * the server asks "Are you sure?" where it matters and Google decides the rest.
 */
export function memberCaution(member: string, systemAccounts?: SystemServiceAccounts): string | null {
  if (isGoogleServiceAgent(member)) return GOOGLE_AGENT_CAUTION;
  return systemServiceAccount(member, systemAccounts)?.reason ?? null;
}

/** The GCP permission every project access change needs. */
export const SET_IAM_POLICY_PERMISSION = 'resourcemanager.projects.setIamPolicy';
/** The GCP permission creating a service account needs. */
export const CREATE_SERVICE_ACCOUNT_PERMISSION = 'iam.serviceAccounts.create';
/** The GCP permission Disable (or Enable) on a service account needs. */
export function serviceAccountStatePermission(currentlyDisabled: boolean): string {
  return currentlyDisabled ? SERVICE_ACCOUNT_ENABLE_PERMISSION : SERVICE_ACCOUNT_DISABLE_PERMISSION;
}

/** `code`, HTTP status and support reference of a failed IAM request (from `sendWithOverrides` or `iamRequestJson`). */
export function iamErrorDetails(error: unknown): { code: string | null; status: number | null; correlationId: string | null } {
  if (error instanceof IamClientError) return { code: error.code, status: error.status, correlationId: error.correlationId };
  if (error instanceof ApiError) {
    const body = (error.body ?? {}) as { correlationId?: unknown };
    return {
      code: error.code ?? null,
      status: error.status,
      correlationId: typeof body.correlationId === 'string' ? body.correlationId : null,
    };
  }
  return { code: null, status: null, correlationId: null };
}
