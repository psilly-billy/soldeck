import type { JobErrorResponse } from '@soldeck/core';
import {
  CONFIRM_OVERRIDES_FIELD, CONFIRMATION_REQUIRED_CODE, type OverridableWarning, type OverrideCode,
} from '../../../../../packages/core/src/overrides';
import { OverrideCancelledError } from '@/lib/api';
import { requestOverrideConfirmation } from '@/lib/override-confirmation';
import { fetchWhenFree } from '@/lib/change-queue';

export class JobApiError extends Error {
  constructor(
    message: string,
    readonly status: number,
    readonly code: string | null,
    readonly correlationId: string | null,
    /** The warnings of a 409 `confirmation_required` answer. */
    readonly warnings: OverridableWarning[] = [],
  ) {
    super(message);
    this.name = 'JobApiError';
  }
}

export function isAbortError(error: unknown): boolean {
  return error instanceof DOMException && error.name === 'AbortError';
}

export async function jobFetchJson<T>(url: string, init?: RequestInit): Promise<T> {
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
    const errBody = payload && typeof payload === 'object' ? (payload as Partial<JobErrorResponse>) : {};
    throw new JobApiError(
      typeof errBody.error === 'string' && errBody.error.trim()
        ? errBody.error
        : `Request failed with HTTP ${response.status}.`,
      response.status,
      typeof errBody.code === 'string' ? errBody.code : null,
      typeof errBody.correlationId === 'string' ? errBody.correlationId : null,
      readWarnings((payload as { warnings?: unknown } | null)?.warnings),
    );
  }
  return payload as T;
}

function readWarnings(value: unknown): OverridableWarning[] {
  if (!Array.isArray(value)) return [];
  return value.filter((warning): warning is OverridableWarning =>
    Boolean(warning) && typeof warning.code === 'string' && typeof warning.message === 'string');
}

/** Rounds of "Are you sure?" for one action before giving up (the server keeps asking). */
const MAX_OVERRIDE_ROUNDS = 5;

/**
 * POSTs a Job action. When the server answers 409 `confirmation_required`, the shared "Are you
 * sure?" dialog lists the warnings and, on Continue, the same request is sent again with
 * `confirmOverrides`. Cancel rejects with `OverrideCancelledError` (callers say nothing).
 */
export async function jobPostJson<T>(url: string, body: unknown): Promise<T> {
  const confirmed = new Set<OverrideCode>();
  for (let round = 0; ; round++) {
    const payload = confirmed.size === 0
      ? body
      : body && typeof body === 'object' && !Array.isArray(body)
        ? { ...(body as Record<string, unknown>), [CONFIRM_OVERRIDES_FIELD]: [...confirmed] }
        : { [CONFIRM_OVERRIDES_FIELD]: [...confirmed] };
    try {
      return await jobFetchJson<T>(url, { method: 'POST', body: JSON.stringify(payload) });
    } catch (error) {
      if (!(error instanceof JobApiError) || error.status !== 409 || error.code !== CONFIRMATION_REQUIRED_CODE ||
        error.warnings.length === 0) throw error;
      const fresh = error.warnings.filter(warning => !confirmed.has(warning.code));
      if (!fresh.length || round >= MAX_OVERRIDE_ROUNDS) throw error;
      const accepted = await requestOverrideConfirmation(error.warnings);
      if (accepted === null) throw error;
      if (!accepted) throw new OverrideCancelledError();
      for (const warning of error.warnings) confirmed.add(warning.code);
    }
  }
}
