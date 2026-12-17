/**
 * Google's own reason for a refusal, in plain language.
 *
 * Soldeck adds no restrictions of its own, so when Google Cloud refuses a call the user must see
 * Google's reason: the permission and resource when Google names them, or the organisation policy,
 * deny policy or IAM condition that blocked it. Pure: it only reads the error payload.
 */
import { GOOGLE_CLOUD_TERMS_URL, TERMS_NOT_ACCEPTED_MESSAGE } from '@soldeck/core';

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
  | 'terms_not_accepted' | 'other';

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
  /** Google's page for accepting its terms, for `terms_not_accepted`. */
  termsUrl?: string;
  /** The terms Google names for `terms_not_accepted` (`cloud`: Google Cloud's), when it names them. */
  tosId?: string;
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

/**
 * Google's wording when the account has not accepted the Google Cloud Terms of Service: seen as
 * "Callers must accept Terms of Service" (FAILED_PRECONDITION, HTTP 400) on `projects.create`, and
 * as "You must accept the (latest version of the Google Cloud Platform) Terms of Service", "agree to
 * the Google Cloud terms" or "Terms of Service must be agreed to". Only sentences that tie accepting
 * to the terms match, so a message that merely names the terms does not.
 */
const TERMS_NOUN = String.raw`(?:terms of service|\btos\b|google cloud(?: platform)? terms)`;
const TERMS_TEXT = new RegExp(
  String.raw`\b(?:accept(?:ed|ing|s)?|agree(?:d|s|ing)?)\b[^.\n]{0,80}?${TERMS_NOUN}`
  + String.raw`|${TERMS_NOUN}[^.\n]{0,80}?\b(?:(?:not|never)(?: yet)?(?: been)? (?:accepted|agreed)|(?:must|needs? to|has to|have to) be (?:accepted|agreed)|acceptance (?:is )?required)`,
  'i',
);
/** Other products' terms: accepting Google Cloud's would not help. */
const OTHER_PRODUCT = /\b(?:firebase|google play|play console|youtube|maps platform|google workspace|gemini|google ads|android|apps script|google analytics)\b/i;
const GOOGLE_CLOUD = /\b(?:google cloud|cloud platform|gcp)\b/i;
/** The exact codes Google uses for "accept the terms first". Not `TOS_VIOLATION` (a suspension: accepting would not help). */
const TERMS_CODES = new Set(['TOS', 'TOS_NOT_ACCEPTED', 'TERMS_OF_SERVICE_NOT_ACCEPTED', 'UREQ_TOS_NOT_ACCEPTED']);
/** A Help link to Google Cloud's terms page. */
const TERMS_LINK = /^https:\/\/(?:console\.cloud\.google\.com|cloud\.google\.com)\/(?:[\w/-]*\/)?(?:terms(?:of-?service)?|termsofservice|tos)(?:[/?#]|$)/i;
const HELP = 'type.googleapis.com/google.rpc.Help';

/**
 * The words of a message with what Google merely quotes taken out: quoted text, and names such as
 * resource paths, permissions, services and URLs (`projects/p/secrets/TERMS_OF_SERVICE_URL`,
 * `accept-tos`, `constraints/custom.terms_of_service`), so a name never reads as a sentence.
 */
function plainWords(text: string): string {
  return text
    .replace(/(?<!\w)'[^'\n]*'(?!\w)|"[^"\n]*"|`[^`\n]*`|\u2018[^\u2019\n]*\u2019|\u201c[^\u201d\n]*\u201d/g, ' ')
    .replace(/\S*\w[/_.:@-]\w\S*/g, ' ');
}

/** True when a sentence of Google's asks the account to accept Google Cloud's terms (not another product's). */
function termsSentence(text: string): boolean {
  const words = plainWords(text);
  // A suspension for breaking the terms: accepting them would not help.
  if (!TERMS_TEXT.test(words) || /\b(?:violat\w*|suspend\w*)\b/i.test(words)) return false;
  return !OTHER_PRODUCT.test(words) || GOOGLE_CLOUD.test(words);
}

/**
 * True when Google refused because the signed-in account has not accepted the Google Cloud Terms of
 * Service. Used only where that refusal is expected: creating a project and listing the account's
 * projects and billing accounts (gcp-project-creation.ts, gcp-account-access.ts, and the reason tag
 * `gcpErrorReason` those read), never to reword every refusal (explainGoogleRefusal does not use it).
 *
 * Reads Google's message (also the sentence Soldeck already wrote for it) and the details: an
 * ErrorInfo reason or PreconditionFailure violation of exactly `TOS` / `TOS_NOT_ACCEPTED`, a
 * violation description that says so, or a Help link to Google Cloud's terms page. A permission
 * refusal (IAM_PERMISSION_DENIED) or an organisation policy (`constraints/...`) is never this.
 */
export function isTermsOfServiceRefusal(message: string | undefined, details: unknown = undefined): boolean {
  if (message === TERMS_NOT_ACCEPTED_MESSAGE) return true;
  // Service Usage's refusal names the terms: only Google Cloud's (`cloud`, or none named) are these.
  // Another product's terms ("maps") are not, and accepting Google Cloud's would not help.
  if (message && SOLDECK_SERVICE_TERMS.test(message)) return SOLDECK_CLOUD_TERMS.test(message);
  const service = serviceTermsRefusal({ error: { message, details } });
  if (service) return !service.tosId || service.tosId === 'cloud';
  const list = (Array.isArray(details) ? details : []).filter((detail): detail is ErrorDetail => Boolean(detail) && typeof detail === 'object');
  const violations = list.flatMap(detail => (Array.isArray(detail.violations) ? detail.violations : []));
  if (list.some(detail => detail.reason === 'IAM_PERMISSION_DENIED')) return false;
  if (violations.some(violation => typeof violation?.type === 'string' && violation.type.startsWith('constraints/'))) return false;
  if (message && /\bconstraints\/[\w.]+/.test(message)) return false;
  if (list.some(detail => typeof detail.reason === 'string' && TERMS_CODES.has(detail.reason.toUpperCase()))) return true;
  for (const violation of violations) {
    if (typeof violation?.type === 'string' && TERMS_CODES.has(violation.type.toUpperCase())) return true;
    if (typeof violation?.description === 'string' && termsSentence(violation.description)) return true;
  }
  for (const detail of list) {
    if (detail['@type'] !== HELP) continue;
    const links = (detail as { links?: Array<{ url?: unknown; description?: unknown }> }).links;
    for (const link of Array.isArray(links) ? links : []) {
      if (typeof link?.url === 'string' && TERMS_LINK.test(link.url)) return true;
    }
  }
  return Boolean(message) && termsSentence(message!);
}

/**
 * Service Usage's refusal to turn an API on before the account accepted the terms, as a real
 * brand-new account got it (HTTP 400 FAILED_PRECONDITION):
 * "The terms of service 'cloud' for service(s) 'billingbudgets.googleapis.com' must be accepted.
 * Please visit the Developers Console to accept the terms of service
 * (https://console.developers.google.com/terms/cloud)." with ErrorInfo reason `UREQ_TOS_NOT_ACCEPTED`
 * (domain serviceusage.googleapis.com, metadata `tos_id` and `services`) and a PreconditionFailure
 * subject "?error_code=390003&tos_id=cloud&services=…". Its wording is read as it is, before quoted
 * text is taken out (plainWords would take out the terms' id and the services).
 */
const SERVICE_TERMS_REASON = 'UREQ_TOS_NOT_ACCEPTED';
const SERVICE_TERMS_TEXT = /\bterms of service '([\w-]+)' for service\(s\) '([^'\n]*)' (?:must|needs? to) be accepted\b/i;
/** Google's own page for accepting terms, as its message links it. */
const TERMS_PAGE_IN_TEXT = /https:\/\/console\.(?:developers|cloud)\.google\.com\/terms(?:\/[\w-]+)?(?![\w/-])/i;
const TOS_ID = /^[\w-]{1,64}$/;
/** The sentence serviceTermsMessage writes, read back (a stored message, a message passed on). */
const SOLDECK_SERVICE_TERMS = /^Google (?:Cloud )?needs you to accept (?:its|its "[\w-]+") terms once before APIs can be turned on\./;
/** The same sentence for Google Cloud's own terms. */
const SOLDECK_CLOUD_TERMS = /^Google Cloud needs you to accept its terms once before APIs can be turned on\./;

export interface ServiceTermsRefusal {
  /** The terms Google names (`cloud` for Google Cloud's), when it names them. */
  tosId?: string;
  /** The APIs Google would not turn on. */
  services: string[];
  /** The page to accept them on: the link in Google's message, else the terms page of `tosId`. */
  url: string;
}

function servicesOf(value: string | undefined): string[] {
  return (value ?? '').split(/[\s,]+/).filter(name => /^[a-z0-9][a-z0-9.-]*\.googleapis\.com$/.test(name));
}

/**
 * Google's "accept the terms before this API can be turned on" refusal, or null. Matched on what
 * only that refusal carries: the ErrorInfo reason `UREQ_TOS_NOT_ACCEPTED`, a PreconditionFailure
 * subject naming a `tos_id`, or Google's exact sentence. A permission refusal or an organisation
 * policy is never this; neither is a suspension (TOS_VIOLATION).
 */
export function serviceTermsRefusal(payload: unknown): ServiceTermsRefusal | null {
  const error = (payload as GoogleErrorPayload | undefined)?.error;
  if (!error || typeof error !== 'object') return null;
  const message = typeof error.message === 'string' ? error.message : '';
  const details = (Array.isArray(error.details) ? error.details : [])
    .filter((detail): detail is ErrorDetail => Boolean(detail) && typeof detail === 'object');
  const violations = details.flatMap(detail => (Array.isArray(detail.violations) ? detail.violations : []))
    .filter(violation => Boolean(violation) && typeof violation === 'object');
  if (details.some(detail => detail.reason === 'IAM_PERMISSION_DENIED' || detail.reason === 'TOS_VIOLATION')) return null;
  if (violations.some(violation => typeof violation.type === 'string' && violation.type.startsWith('constraints/'))) return null;

  const info = details.find(detail => detail.reason === SERVICE_TERMS_REASON);
  const subject = violations.map(violation => (typeof violation.subject === 'string' ? violation.subject : ''))
    .find(text => /(?:^|[?&])tos_id=[\w-]+/.test(text));
  const sentence = SERVICE_TERMS_TEXT.exec(message);
  if (!info && !subject && !sentence) return null;

  const query = subject ? new URLSearchParams(subject.replace(/^[^?]*\?/, '')) : null;
  const metadata = info?.metadata && typeof info.metadata === 'object' ? info.metadata : {};
  const tosId = [metadata.tos_id, query?.get('tos_id') ?? undefined, sentence?.[1]]
    .find((value): value is string => typeof value === 'string' && TOS_ID.test(value));
  const services = [...new Set([...servicesOf(metadata.services), ...servicesOf(query?.get('services') ?? undefined), ...servicesOf(sentence?.[2])])];
  const linked = TERMS_PAGE_IN_TEXT.exec(message)?.[0];
  const url = linked ?? (tosId && tosId !== 'cloud' ? `https://console.developers.google.com/terms/${tosId}` : GOOGLE_CLOUD_TERMS_URL);
  return { ...(tosId && { tosId }), services, url };
}

/** The plain sentence for a ServiceTermsRefusal. It names the page, so it still helps where no button can be shown. */
export function serviceTermsMessage(refusal: Pick<ServiceTermsRefusal, 'tosId' | 'url'>): string {
  const whose = !refusal.tosId || refusal.tosId === 'cloud' ? 'Google Cloud needs you to accept its terms' : `Google needs you to accept its "${refusal.tosId}" terms`;
  return `${whose} once before APIs can be turned on. Open Google's terms page (${refusal.url}), accept them, then try again.`;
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

  // Checked first: Service Usage answers it as FAILED_PRECONDITION, which no other reading below fits.
  const terms = serviceTermsRefusal(payload);
  if (terms) {
    return {
      kind: 'terms_not_accepted', reason: reason ?? SERVICE_TERMS_REASON, service: terms.services[0], termsUrl: terms.url,
      ...(terms.tosId && { tosId: terms.tosId }), message: serviceTermsMessage(terms),
    };
  }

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

  if (reason === 'BILLING_DISABLED' || reason === 'UREQ_PROJECT_BILLING_NOT_FOUND' || BILLING_TEXT.test(googleMessage)) {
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
  const terms = serviceTermsRefusal({ error: { message: detail } });
  if (terms) return serviceTermsMessage(terms);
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
