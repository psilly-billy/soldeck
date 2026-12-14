import {
  PROJECT_DELETE_PERMISSION, PROJECT_UNDELETE_PERMISSION, ProjectLifecycleRefused,
  type GoogleProjectLifecycle, type ProjectLifecyclePort, type ProjectLifecycleRefusalKind,
} from '@soldeck/core';
import { explainGoogleRefusal } from './gcp-denied';
import { GcpApiError } from './gcp-api-error';
import { GcpUserTokenProvider, type GcpOpsAdapterOptions } from './gcp-token-provider';
import { isSignInRequiredError } from './gcp-user-credentials';

const CRM = 'https://cloudresourcemanager.googleapis.com';
const PROJECT_ID = /^[a-z][a-z0-9-]{4,28}[a-z0-9]$/;

type Tokens = Pick<GcpUserTokenProvider, 'requestJson'>;

export interface GcpProjectLifecycleOptions extends GcpOpsAdapterOptions {
  tokens?: Tokens;
  /** Wait between two looks at Google's operation (default 1 s). */
  pollIntervalMs?: number;
  /** How long Soldeck waits for Google's operation to finish (default 60 s). */
  pollTimeoutMs?: number;
  sleep?: (ms: number) => Promise<void>;
  now?: () => number;
}

interface RpcStatus { code?: number; message?: string; details?: unknown[] }
interface GoogleOperation { name?: string; done?: boolean; error?: RpcStatus }

/** google.rpc.Code → the HTTP status Google uses for it. */
const RPC_HTTP: Record<number, { status: string; http: number }> = {
  3: { status: 'INVALID_ARGUMENT', http: 400 },
  5: { status: 'NOT_FOUND', http: 404 },
  7: { status: 'PERMISSION_DENIED', http: 403 },
  9: { status: 'FAILED_PRECONDITION', http: 400 },
  13: { status: 'INTERNAL', http: 500 },
  14: { status: 'UNAVAILABLE', http: 503 },
};

const LIEN_TEXT = /\blien/i;
const ORG_POLICY_TEXT = /organi[sz]ation polic(y|ies)|constraints\//i;
const NOT_ACTIVE_TEXT = /not active|already (been )?(deleted|marked for deletion)|DELETE_REQUESTED|lifecycle state/i;

function sentence(text: string): string {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  return trimmed && !/[.!?]$/.test(trimmed) ? `${trimmed}.` : trimmed;
}

function googleSaid(message: string): string {
  return message.trim() ? ` Google said: ${sentence(message)}` : '';
}

/**
 * One refusal for both ways Google says no: an HTTP error on the call, or `error` in the
 * long-running operation. `explained` means the message already says, in plain words, which
 * permission is missing or which organisation policy refused (packages/gcp/src/gcp-denied.ts).
 */
function refusal(action: 'delete' | 'restore', projectId: string, http: number, message: string, explained: boolean): ProjectLifecycleRefused {
  const permission = action === 'delete' ? PROJECT_DELETE_PERMISSION : PROJECT_UNDELETE_PERMISSION;
  let kind: ProjectLifecycleRefusalKind;
  if (LIEN_TEXT.test(message)) kind = 'lien';
  else if (ORG_POLICY_TEXT.test(message)) kind = 'org_policy';
  else if (http === 403) kind = 'permission';
  else if (http === 404) kind = action === 'restore' ? 'not_restorable' : 'permission';
  else if (http === 400 || http === 409) kind = action === 'restore' ? 'not_restorable' : NOT_ACTIVE_TEXT.test(message) ? 'not_active' : 'other';
  else if (http >= 500) kind = 'unavailable';
  else kind = 'other';
  switch (kind) {
    case 'lien':
      return new ProjectLifecycleRefused(
        `Google will not delete ${projectId}: something in the project holds a lien on it, which protects it from deletion. ` +
        `Remove the lien in Google Cloud first.${googleSaid(message)}`, kind, 400);
    case 'org_policy':
      return new ProjectLifecycleRefused(explained ? message : `An organisation policy refused this.${googleSaid(message)}`, kind, 403);
    case 'permission':
      return new ProjectLifecycleRefused(
        explained && http === 403 ? message
          : `Google Cloud refused this for your Google account. It needs ${permission} in ${projectId}.${googleSaid(message)}`,
        kind, 403);
    case 'not_restorable':
      return new ProjectLifecycleRefused(
        `Google could not restore ${projectId}. It may already be deleted for good.${googleSaid(message)}`, kind, 409);
    case 'not_active':
      return new ProjectLifecycleRefused(`Google says ${projectId} is not an active project.${googleSaid(message)}`, kind, 409);
    case 'unavailable':
      return new ProjectLifecycleRefused('Google Cloud did not answer. Try again in a minute.', kind, 503);
    default:
      return new ProjectLifecycleRefused(
        message.trim() ? sentence(message) : `Google Cloud refused to ${action} the project.`, kind, 400);
  }
}

/**
 * "Delete project" and "Restore project" as the signed-in Google account.
 *
 * Changes, only when the user confirmed: Resource Manager v3 `projects.delete` and
 * `projects.undelete`. Reads: `projects.get` and `projects.testIamPermissions`. It makes no other
 * call. No call names a quota project: a deleted project cannot be one.
 *
 * Every method refuses a project ID that does not look like one before anything is sent.
 */
export class GcpProjectLifecycleAdapter implements ProjectLifecyclePort {
  private readonly tokens: Tokens;
  private readonly pollIntervalMs: number;
  private readonly pollTimeoutMs: number;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;

  constructor(options: GcpProjectLifecycleOptions = {}) {
    this.tokens = options.tokens ?? new GcpUserTokenProvider(options);
    this.pollIntervalMs = options.pollIntervalMs ?? 1_000;
    this.pollTimeoutMs = options.pollTimeoutMs ?? 60_000;
    this.sleep = options.sleep ?? (ms => new Promise(resolve => setTimeout(resolve, ms)));
    this.now = options.now ?? Date.now;
  }

  private url(projectId: string, suffix = ''): string {
    if (!PROJECT_ID.test(projectId)) throw new ProjectLifecycleRefused('That is not a Google Cloud project ID.', 'other', 400);
    return `${CRM}/v3/projects/${projectId}${suffix}`;
  }

  private send<T>(url: string, init: RequestInit, signal?: AbortSignal): Promise<T> {
    return this.tokens.requestJson<T>(null, url, { ...init, ...(signal ? { signal } : {}) });
  }

  async readProject(projectId: string, signal?: AbortSignal): Promise<GoogleProjectLifecycle> {
    let url: string;
    try {
      url = this.url(projectId);
    } catch {
      return { state: 'UNKNOWN', deleteTime: null };
    }
    try {
      const project = await this.send<{ projectId?: string; state?: string; deleteTime?: string }>(url, {}, signal);
      if (project.projectId !== projectId) return { state: 'UNKNOWN', deleteTime: null };
      if (project.state === 'DELETE_REQUESTED') {
        return { state: 'DELETE_REQUESTED', deleteTime: typeof project.deleteTime === 'string' ? project.deleteTime : null };
      }
      return { state: project.state === 'ACTIVE' || !project.state ? 'ACTIVE' : 'UNKNOWN', deleteTime: null };
    } catch (error) {
      // Google answers 403 or 404 for a project that is gone, and for one this account may not see.
      if (error instanceof GcpApiError && (error.status === 403 || error.status === 404)) return { state: 'NOT_VISIBLE', deleteTime: null };
      return { state: 'UNKNOWN', deleteTime: null };
    }
  }

  /** Sends the one changing call and waits for Google's operation. Never retried: one click asks Google once. */
  private async change(action: 'delete' | 'restore', projectId: string, signal?: AbortSignal): Promise<void> {
    const url = this.url(projectId, action === 'restore' ? ':undelete' : '');
    let operation: GoogleOperation;
    try {
      operation = await this.send<GoogleOperation>(url, action === 'restore' ? { method: 'POST', body: '{}' } : { method: 'DELETE' }, signal);
    } catch (error) {
      signal?.throwIfAborted();
      if (isSignInRequiredError(error)) throw error;
      // GcpUserTokenProvider already explained a 403 and an organisation policy in plain words.
      if (error instanceof GcpApiError) throw refusal(action, projectId, error.status, error.message, true);
      throw new ProjectLifecycleRefused('Soldeck could not ask Google Cloud. Try again in a minute.', 'unavailable', 503);
    }
    const deadline = this.now() + this.pollTimeoutMs;
    let failures = 0;
    for (;;) {
      if (operation?.error) {
        const known = RPC_HTTP[operation.error.code ?? 0];
        const http = known?.http ?? 400;
        const explained = explainGoogleRefusal(http, {
          error: { code: http, message: operation.error.message, status: known?.status, details: operation.error.details },
        });
        throw refusal(action, projectId, http, explained?.message ?? operation.error.message ?? '', Boolean(explained));
      }
      // An answer without an operation name, or a finished one: Google is done.
      if (!operation?.name || operation.done || !/^operations\/[A-Za-z0-9._-]+$/.test(operation.name)) return;
      // Google accepted the request. If its operation cannot be followed any further, the caller reads the project's state.
      if (this.now() >= deadline || failures >= 5) return;
      await this.sleep(this.pollIntervalMs);
      try {
        operation = { name: operation.name, ...await this.send<GoogleOperation>(`${CRM}/v3/${operation.name}`, {}, signal) };
        failures = 0;
      } catch (error) {
        signal?.throwIfAborted();
        if (isSignInRequiredError(error)) throw error;
        failures++;
      }
    }
  }

  deleteProject(projectId: string, signal?: AbortSignal): Promise<void> {
    return this.change('delete', projectId, signal);
  }

  restoreProject(projectId: string, signal?: AbortSignal): Promise<void> {
    return this.change('restore', projectId, signal);
  }

  async canRestore(projectId: string, signal?: AbortSignal): Promise<boolean | null> {
    try {
      const body = await this.send<{ permissions?: string[] }>(this.url(projectId, ':testIamPermissions'), {
        method: 'POST', body: JSON.stringify({ permissions: [PROJECT_UNDELETE_PERMISSION] }),
      }, signal);
      return Array.isArray(body.permissions) && body.permissions.includes(PROJECT_UNDELETE_PERMISSION);
    } catch {
      // The check itself failed: nothing is disabled, Google decides when the project is restored.
      return null;
    }
  }
}
