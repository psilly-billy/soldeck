/**
 * Google's own reason for a refusal, in plain language.
 *
 * Soldeck adds no restrictions of its own, so when Google Cloud refuses a call the user must see
 * Google's reason: the permission and resource when Google names them, or the organisation policy,
 * deny policy or IAM condition that blocked it. Pure: it only reads the error payload.
 */

interface ErrorDetail {
  '@type'?: string;
  reason?: string;
  domain?: string;
  metadata?: Record<string, string>;
  violations?: Array<{ type?: string; subject?: string; description?: string }>;
}

export interface GoogleErrorPayload {
  error?: {
    code?: number;
    message?: string;
    status?: string;
    details?: ErrorDetail[];
    errors?: Array<{ message?: string; reason?: string; domain?: string }>;
  };
}

export type GoogleRefusalKind =
  | 'permission' | 'org_policy' | 'deny_policy' | 'iam_condition' | 'service_disabled' | 'user_project_denied' | 'billing_disabled'
  | 'other';

export interface GoogleRefusal {
  kind: GoogleRefusalKind;
  /** The ErrorInfo reason (`IAM_PERMISSION_DENIED`, `SERVICE_DISABLED`, ...) when Google sent one. */
  reason?: string;
  permission?: string;
  resource?: string;
  /** `constraints/...` for an organisation policy refusal. */
  constraint?: string;
  /** The API that is off, for SERVICE_DISABLED. */
  service?: string;
  /** The project named in the refusal (`consumer` / `containerInfo`), without the `projects/` prefix. */
  project?: string;
  /** One or two plain sentences, ending with Google's own words when they add anything. */
  message: string;
}

/**
 * A Google call failed. `message` is what Google said, in plain words (`googleRefusalMessage`),
 * so it can be stored and shown to the user as it is.
 */
export class GoogleCallError extends Error {
  constructor(message: string, readonly status: number, options?: ErrorOptions) {
    super(message, options);
    this.name = 'GoogleCallError';
  }
}

const ERROR_INFO = 'type.googleapis.com/google.rpc.ErrorInfo';
const PRECONDITION_FAILURE = 'type.googleapis.com/google.rpc.PreconditionFailure';

function trimSentence(text: string) {
  const trimmed = text.trim().replace(/\s+/g, ' ');
  return trimmed && !/[.!?]$/.test(trimmed) ? `${trimmed}.` : trimmed;
}

function projectOf(value: string | undefined) {
  if (!value) return undefined;
  return value.replace(/^projects\//, '');
}

/**
 * Google's wording when the project has no open billing account: ErrorInfo `BILLING_DISABLED`, a 403
 * "billing account … is disabled", or a 400/404 "Billing account for project … is not found".
 * Checked before the permission and not-found readings, which would send the user after an IAM role
 * or a missing resource. A permission on a billing account (`billing.resourceAssociate`) is not this.
 */
const BILLING_TEXT = /BILLING_DISABLED|billing account[^.\n]{0,80}(?:not found|disabled|closed|is not open)|billing (?:must|needs to) be enabled|requires billing|billing (?:to be|is not|has not been|isn't) enabled|billing is disabled|enable billing on project/i;

function billingDisabled(project: string | undefined, said: string): GoogleRefusal {
  return {
    kind: 'billing_disabled', reason: 'BILLING_DISABLED', project,
    message: `Billing is turned off for ${project ?? 'this project'}, or it has no billing account. `
      + `Link an open billing account to it (Cost & Billing links to the Google Cloud billing page), then try again.${said}`,
  };
}

/** Pulls the permission and resource out of Google's message when ErrorInfo does not carry them. */
function permissionFromText(text: string): { permission?: string; resource?: string } {
  // "Permission 'run.services.list' denied on resource 'projects/x/locations/y/services' (or resource may not exist)."
  const quoted = /Permission '([a-z][\w.]+)' denied on resource '([^']+)'/i.exec(text);
  if (quoted) return { permission: quoted[1], resource: quoted[2] };
  // Cloud Storage: "x@y does not have storage.buckets.list access to the Google Cloud project."
  const storage = /does not have ([a-z][\w]*\.[\w.]+) access to (?:the Google Cloud project|([^.]+?))(?:\.|$)/i.exec(text);
  if (storage) return { permission: storage[1], resource: storage[2]?.trim() };
  // "The caller does not have permission" style messages sometimes end with "(permission: x.y.z)".
  const named = /\b(?:missing|requires?|needs?)\s+(?:the\s+)?(?:permission\s+)?['"]?([a-z]+\.[a-zA-Z]+\.[a-zA-Z]+)['"]?/i.exec(text);
  if (named) return { permission: named[1] };
  return {};
}

/**
 * Explains a Google refusal. `status` is the HTTP status, `payload` the parsed JSON body (any shape).
 * Returns `null` when the payload is not a refusal this formatter knows (the caller keeps
 * Google's raw message).
 */
export function explainGoogleRefusal(status: number, payload: unknown): GoogleRefusal | null {
  const error = (payload as GoogleErrorPayload | undefined)?.error;
  const googleMessage = typeof error?.message === 'string' ? error.message : '';
  const details = Array.isArray(error?.details) ? error.details : [];
  const info = details.find(detail => detail?.['@type'] === ERROR_INFO && typeof detail.reason === 'string');
  const reason = info?.reason;
  const metadata = info?.metadata ?? {};
  const said = googleMessage ? ` Google said: ${trimSentence(googleMessage)}` : '';

  if (reason === 'SERVICE_DISABLED') {
    const service = metadata.service;
    const project = projectOf(metadata.consumer ?? metadata.containerInfo);
    const title = metadata.serviceTitle ? `The ${metadata.serviceTitle} (${service ?? 'API'})` : `The ${service ?? 'required'} API`;
    return {
      kind: 'service_disabled', reason, service, project,
      message: `${title} is turned off${project ? ` in ${project}` : ''}. Turn it on in APIs, then try again.`,
    };
  }

  if (reason === 'USER_PROJECT_DENIED') {
    const project = projectOf(metadata.consumer ?? metadata.containerInfo);
    return {
      kind: 'user_project_denied', reason, project, permission: 'serviceusage.services.use',
      message: `Your Google account can't use ${project ?? 'that project'} for API quota (it doesn't have serviceusage.services.use there).`,
    };
  }

  if (reason === 'BILLING_DISABLED' || BILLING_TEXT.test(googleMessage)) {
    return billingDisabled(projectOf(metadata.consumer ?? metadata.containerInfo), said);
  }

  // Organisation policy: FAILED_PRECONDITION (or 400/403) with a constraints/... violation.
  const violation = details.filter(detail => detail?.['@type'] === PRECONDITION_FAILURE)
    .flatMap(detail => detail.violations ?? [])
    .find(entry => typeof entry?.type === 'string' && entry.type.startsWith('constraints/'));
  const textConstraint = /\b(constraints\/[\w.]+)/.exec(googleMessage)?.[1];
  const constraint = violation?.type ?? textConstraint;
  if (constraint || /organi[sz]ation polic(y|ies)/i.test(googleMessage)) {
    const description = violation?.description ? ` ${trimSentence(violation.description)}` : '';
    return {
      kind: 'org_policy', reason, constraint,
      message: `An organization policy${constraint ? ` (${constraint})` : ''} does not allow this.${description || said}`,
    };
  }

  const legacy = Array.isArray(error?.errors) ? error.errors[0] : undefined;
  const denied = status === 403 || error?.status === 'PERMISSION_DENIED' || reason === 'IAM_PERMISSION_DENIED';
  if (!denied) return null;

  const fromText = permissionFromText(googleMessage || legacy?.message || '');
  const permission = metadata.permission ?? fromText.permission;
  const resource = metadata.resource ?? fromText.resource;

  if (/deny polic(y|ies)/i.test(googleMessage)) {
    return {
      kind: 'deny_policy', reason, permission, resource,
      message: `An IAM deny policy blocks ${permission ?? 'this action'} for your Google account${resource ? ` on ${resource}` : ''}.${said}`,
    };
  }
  if (/\b(iam condition|conditional (role|binding|access)|condition (was |is )?not (met|satisfied))/i.test(googleMessage)) {
    return {
      kind: 'iam_condition', reason, permission, resource,
      message: `Your Google account's access${permission ? ` to ${permission}` : ''} has an IAM condition that does not match this request.${said}`,
    };
  }
  if (permission) {
    return {
      kind: 'permission', reason, permission, resource,
      message: `Your Google account doesn't have ${permission}${resource ? ` on ${resource}` : ''}.`,
    };
  }
  return {
    kind: 'permission', reason,
    message: `Google Cloud refused this for your Google account.${said || ' It did not say which permission is missing.'}`,
  };
}

/** The message to show for a failed Google call: the explanation when there is one, else Google's own words. */
export function googleRefusalMessage(status: number, payload: unknown, fallback = `Google Cloud answered HTTP ${status}.`): string {
  const explained = explainGoogleRefusal(status, payload);
  if (explained) return explained.message;
  const raw = (payload as GoogleErrorPayload | undefined)?.error?.message;
  return typeof raw === 'string' && raw.trim() ? raw : fallback;
}

/**
 * The same explanation for an OpenTofu (Google provider) failure, from its text:
 * "googleapi: Error 403: Permission 'run.services.create' denied on resource ..., forbidden".
 * Returns null when the text holds no Google refusal.
 */
export function explainProviderRefusal(detail: string): string | null {
  const match = /googleapi: Error (\d{3}):\s*(.+?)(?:,\s*(?:forbidden|PERMISSION_DENIED|failedPrecondition|badRequest)\b|\s*Details:|$)/i.exec(detail);
  if (!match) return null;
  if (isProviderUserProjectDenied(detail)) {
    // The modules and the provider send no quota project; the records bucket gets the one in the
    // sign-in file (see initTofuSession). So this is that setting, and the user can change it.
    const project = /required permission to use project ([\w.:-]+?)[.,]?(?:\s|$)/i.exec(detail)?.[1]
      ?? /consumer\\?['"]?\s*:\s*\\?['"]?projects\/([\w.:-]+)/.exec(detail)?.[1];
    const named = project ?? 'the quota project of your sign-in';
    return `Your Google account can't use ${named} for API quota (it doesn't have serviceusage.services.use there). `
      + 'OpenTofu sends the quota project named in your sign-in file (quota_project_id, which gcloud writes) with every request for its records. '
      + `Choose a project you can use with "gcloud auth application-default set-quota-project PROJECT_ID", or ask for serviceusage.services.use on ${named}.`;
  }
  const status = Number(match[1]);
  const message = match[2]!.trim();
  if (BILLING_TEXT.test(detail)) return billingDisabled(undefined, ` Google said: ${trimSentence(message)}`).message;
  const statusText = /SERVICE_DISABLED|has not been used in project|it is disabled/i.test(detail) ? 'SERVICE_DISABLED' : undefined;
  if (statusText) {
    const api = /([a-z0-9-]+\.googleapis\.com)/.exec(detail)?.[1];
    const project = /in project (\S+?) before|consumer['"]?:\s*['"]?projects\/([\w-]+)/.exec(detail);
    return `The ${api ?? 'required'} API is turned off${project ? ` in ${project[1] ?? project[2]}` : ''}. Turn it on in APIs, then try again.`;
  }
  if (status !== 403 && !/constraints\//.test(detail)) return null;
  const explained = explainGoogleRefusal(status, { error: { message: /constraints\//.test(detail) ? detail : message, status: status === 403 ? 'PERMISSION_DENIED' : undefined } });
  return explained?.message ?? null;
}

/** True for Google's "you can't use this project for quota" answer in an OpenTofu (provider or backend) error text. */
function isProviderUserProjectDenied(detail: string): boolean {
  return /\bUSER_PROJECT_DENIED\b/.test(detail)
    || (/serviceusage\.services\.use/.test(detail) && /(user project|quota project|required permission to use project)/i.test(detail));
}

/** The ErrorInfo reason of a Google error payload, or undefined. */
export function googleErrorReason(payload: unknown): string | undefined {
  const details = (payload as GoogleErrorPayload | undefined)?.error?.details;
  if (!Array.isArray(details)) return undefined;
  return details.find(detail => detail?.['@type'] === ERROR_INFO && typeof detail.reason === 'string')?.reason
    ?? details.find(detail => typeof detail?.reason === 'string')?.reason;
}

/** True for Google's "you can't use this project for quota" answer, in either error format. */
export function isUserProjectDenied(payload: unknown): boolean {
  if (googleErrorReason(payload) === 'USER_PROJECT_DENIED') return true;
  const error = (payload as GoogleErrorPayload | undefined)?.error;
  const text = [error?.message, ...(error?.errors ?? []).map(entry => entry?.message)].filter(Boolean).join(' ');
  return /serviceusage\.services\.use/.test(text) && /(user project|quota project|required permission to use project)/i.test(text);
}
