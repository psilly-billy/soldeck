import { isUuid } from './applications';

export const DEFAULT_AUDIT_LOG_LIMIT = 25;
export const MAX_AUDIT_LOG_LIMIT = 100;
export const REDACTED_VALUE = '[REDACTED]';

export interface AuditLogEntry {
  id: string;
  organizationId: string;
  applicationId: string | null;
  applicationName: string | null;
  environmentId: string | null;
  environmentName: string | null;
  cloudTargetId: string | null;
  cloudTargetName: string | null;
  cloudTargetProjectId: string | null;
  actor: string;
  action: string;
  outcome: string;
  details: Record<string, unknown>;
  occurredAt: string;
}

export interface AuditLogFilter {
  applicationId?: string;
  environmentId?: string;
  cloudTargetId?: string;
  action?: string;
  outcome?: string;
  from?: string;
  to?: string;
  limit?: number;
  cursor?: string;
  /*
   * Read-only extras for the Activity view. They are only read from a filter object, never
   * from query parameters, so `/api/audit-log` keeps its contract.
   */
  /** Keep entries whose action is one of these. */
  actions?: string[];
  /** Drop entries whose action is one of these. */
  excludeActions?: string[];
  /** Keep entries whose `details[key]` equals one of `values`; any reference may match. */
  detailRefs?: AuditDetailRef[];
}

/** Detail keys that tie audit entries to one record, such as an Operation or a Deployment. */
export const AUDIT_DETAIL_REF_KEYS = [
  'operationId', 'deploymentId', 'teardownId', 'changeId', 'ownershipChangeId', 'mutationId', 'correlationId',
  // A cost scan and a connection check write a request and a completion entry.
  'auditId', 'verificationId',
] as const;
export type AuditDetailRefKey = typeof AUDIT_DETAIL_REF_KEYS[number];

export interface AuditDetailRef {
  key: AuditDetailRefKey;
  values: string[];
}

export interface AuditLogPage {
  entries: AuditLogEntry[];
  nextCursor: string | null;
}

export interface AuditLogFilterOptions {
  actions: string[];
  outcomes: string[];
  applications: Array<{ id: string; name: string }>;
  environments: Array<{
    id: string;
    applicationId: string;
    name: string;
    cloudTargetId?: string | null;
    projectId?: string | null;
    projectName?: string | null;
  }>;
  /** `disconnectedAt` is set for projects that were disconnected; their history stays filterable. */
  cloudTargets: Array<{ id: string; displayName: string; projectId: string; disconnectedAt?: string | Date | null }>;
}

export class InvalidAuditLogFilter extends Error {}
export class AuditLogEntryNotFound extends Error {}

const POSITIVE_INT_PATTERN = /^[1-9][0-9]*$/;
const CONTROL_CHAR_PATTERN = /[\u0000-\u001f\u007f]/;
const SENSITIVE_KEY_PATTERN = /(secret|password|passwd|token|private_?key|api_?key|access_?key|credential|authorization)/i;
const SENSITIVE_VALUE_KEY_PATTERN = /(^|[_-])value$|Value$/;

export function isValidAuditEntryId(value: unknown): value is string {
  return typeof value === 'string' && POSITIVE_INT_PATTERN.test(value);
}

export type AuditLogFilterInput = AuditLogFilter | Record<string, unknown> | URLSearchParams;

function readParam(source: AuditLogFilterInput, key: string): unknown {
  if (source instanceof URLSearchParams) {
    const val = source.get(key);
    return val === null ? undefined : val;
  }
  return Object.hasOwn(source, key) ? (source as Record<string, unknown>)[key] : undefined;
}

function parseOptionalString(value: unknown, label: string, maxLength: number): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new InvalidAuditLogFilter(`${label} must be a string.`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > maxLength || CONTROL_CHAR_PATTERN.test(trimmed)) {
    throw new InvalidAuditLogFilter(`${label} must be at most ${maxLength} characters with no control characters.`);
  }
  return trimmed;
}

function parseOptionalUuid(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !isUuid(value.trim())) {
    throw new InvalidAuditLogFilter(`${label} must be a valid UUID.`);
  }
  return value.trim();
}

function parseOptionalTimestamp(value: unknown, label: string): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string') {
    throw new InvalidAuditLogFilter(`${label} must be an ISO-8601 timestamp.`);
  }
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  const parsed = Date.parse(trimmed);
  if (Number.isNaN(parsed)) {
    throw new InvalidAuditLogFilter(`${label} must be a valid ISO-8601 timestamp.`);
  }
  return new Date(parsed).toISOString();
}

function parseOptionalLimit(value: unknown): number {
  if (value === undefined || value === null || value === '') return DEFAULT_AUDIT_LOG_LIMIT;
  const numeric = typeof value === 'number'
    ? value
    : typeof value === 'string' && /^[0-9]+$/.test(value.trim())
      ? Number.parseInt(value.trim(), 10)
      : Number.NaN;
  if (!Number.isInteger(numeric) || numeric < 1 || numeric > MAX_AUDIT_LOG_LIMIT) {
    throw new InvalidAuditLogFilter(`Limit must be an integer between 1 and ${MAX_AUDIT_LOG_LIMIT}.`);
  }
  return numeric;
}

function parseOptionalCursor(value: unknown): string | undefined {
  if (value === undefined || value === null || value === '') return undefined;
  if (typeof value !== 'string' || !isValidAuditEntryId(value.trim())) {
    throw new InvalidAuditLogFilter('Cursor must be a valid positive integer.');
  }
  return value.trim();
}

export function parseAuditLogFilter(input: AuditLogFilterInput = {}): AuditLogFilter {
  if (input === null || typeof input !== 'object' || Array.isArray(input)) {
    throw new InvalidAuditLogFilter('Audit Log filter must be an object or query parameters.');
  }

  const applicationId = parseOptionalUuid(readParam(input, 'applicationId'), 'applicationId');
  const environmentId = parseOptionalUuid(readParam(input, 'environmentId'), 'environmentId');
  const cloudTargetId = parseOptionalUuid(readParam(input, 'cloudTargetId'), 'cloudTargetId');
  const action = parseOptionalString(readParam(input, 'action'), 'action', 120);
  const outcome = parseOptionalString(readParam(input, 'outcome'), 'outcome', 64);
  const from = parseOptionalTimestamp(readParam(input, 'from'), 'from');
  const to = parseOptionalTimestamp(readParam(input, 'to'), 'to');
  const limit = parseOptionalLimit(readParam(input, 'limit'));
  const cursor = parseOptionalCursor(readParam(input, 'cursor'));

  if (from && to && Date.parse(from) > Date.parse(to)) {
    throw new InvalidAuditLogFilter('The "from" timestamp must be earlier than or equal to "to".');
  }

  const filter: AuditLogFilter = { limit };
  if (applicationId) filter.applicationId = applicationId;
  if (environmentId) filter.environmentId = environmentId;
  if (cloudTargetId) filter.cloudTargetId = cloudTargetId;
  if (action) filter.action = action;
  if (outcome) filter.outcome = outcome;
  if (from) filter.from = from;
  if (to) filter.to = to;
  if (cursor) filter.cursor = cursor;
  if (!(input instanceof URLSearchParams)) {
    const actions = parseOptionalStringList(readParam(input, 'actions'), 'actions');
    const excludeActions = parseOptionalStringList(readParam(input, 'excludeActions'), 'excludeActions');
    const detailRefs = parseOptionalDetailRefs(readParam(input, 'detailRefs'));
    if (actions) filter.actions = actions;
    if (excludeActions) filter.excludeActions = excludeActions;
    if (detailRefs) filter.detailRefs = detailRefs;
  }
  return filter;
}

const MAX_FILTER_LIST = 500;

function parseOptionalStringList(value: unknown, label: string): string[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value) || value.length > MAX_FILTER_LIST) {
    throw new InvalidAuditLogFilter(`${label} must be a list of at most ${MAX_FILTER_LIST} strings.`);
  }
  return value.map(item => {
    const parsed = parseOptionalString(item, label, 120);
    if (!parsed) throw new InvalidAuditLogFilter(`${label} must only contain non-empty strings.`);
    return parsed;
  });
}

function parseOptionalDetailRefs(value: unknown): AuditDetailRef[] | undefined {
  if (value === undefined || value === null) return undefined;
  if (!Array.isArray(value)) throw new InvalidAuditLogFilter('detailRefs must be a list.');
  return value.map(item => {
    const ref = item as Partial<AuditDetailRef> | null;
    if (!ref || typeof ref !== 'object' || !(AUDIT_DETAIL_REF_KEYS as readonly string[]).includes(String(ref.key))) {
      throw new InvalidAuditLogFilter(`detailRefs keys must be one of ${AUDIT_DETAIL_REF_KEYS.join(', ')}.`);
    }
    return { key: ref.key as AuditDetailRefKey, values: parseOptionalStringList(ref.values, 'detailRefs values') ?? [] };
  });
}

function isSensitiveKey(key: string): boolean {
  return SENSITIVE_KEY_PATTERN.test(key) || SENSITIVE_VALUE_KEY_PATTERN.test(key);
}

/*
 * Rules for secrets in free text of audit details. Every rule runs in time linear in the text: a
 * rule that fails at one place must not scan the rest of the text again from the next place.
 * The same rules as the worker's redaction of OpenTofu output (`redactSensitiveText`), which also
 * removes email addresses and local paths; here those stay, because audit details name the people
 * and resources an entry is about.
 */

/**
 * A private key block. The words around PRIVATE KEY are bounded (`RSA`, `ENCRYPTED`), and a block
 * without its last line is removed to the end of the text: searching for an END line after every
 * BEGIN line was quadratic on text with many BEGIN lines and no END line.
 */
const PRIVATE_KEY_BLOCK = /-----BEGIN [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z0-9 ]{0,40}-----[\s\S]*?(?:-----END [A-Z0-9 ]{0,40}PRIVATE KEY[A-Z0-9 ]{0,40}-----|$)/g;

/**
 * The password in a PostgreSQL or MySQL connection string. User and password are bounded so a
 * string without `@` is not scanned again from every `postgres://` or `mysql://` in it.
 */
const POSTGRES_PASSWORD = /((?:postgres(?:ql)?|mysql):\/\/[^:\s/@]{1,128}:)[^@\s]{1,512}(@)/gi;

/** A setting value: quoted (also inside escaped JSON, `\"...\"`), or one word. */
const SETTING_VALUE = String.raw`(?:\\"[^"\\]*\\"|"[^"]*"|'[^']*'|[^\s,;&}]+)`;

/** `client_secret=...`, `access_token: ...`, `api_key "..."`: the value always goes. */
const SECRET_SETTING = new RegExp(
  String.raw`((?:\\?["'])?\b(?:[A-Za-z0-9]+[_-])*(?:secret|token|api[_-]?key|access[_-]?key)(?:\\?["'])?\s*[:=]\s*)` + SETTING_VALUE,
  'gi');

/**
 * `password` and `private_key` are also ordinary words in messages ("password: must be at least 12
 * characters"): after `:` only a quoted value is a value; after `=` any value is.
 */
const SECRET_WORD_SETTING = new RegExp(
  String.raw`((?:\\?["'])?\b(?:[A-Za-z0-9]+[_-])*(?:password|passwd|private[_-]?key)(?:\\?["'])?\s*(?:[:=]\s*(?=\\?["'])|=\s*))` + SETTING_VALUE,
  'gi');

function sanitizeString(text: string): string {
  return text
    .replace(PRIVATE_KEY_BLOCK, REDACTED_VALUE)
    .replace(/\b(Bearer\s+)[A-Za-z0-9._~+/=-]+/gi, `$1${REDACTED_VALUE}`)
    .replace(POSTGRES_PASSWORD, `$1${REDACTED_VALUE}$2`)
    .replace(SECRET_SETTING, `$1${REDACTED_VALUE}`)
    .replace(SECRET_WORD_SETTING, `$1${REDACTED_VALUE}`);
}

function sanitizeValue(value: unknown, seen: WeakSet<object>): unknown {
  if (typeof value === 'string') {
    return sanitizeString(value);
  }
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (value instanceof Date) {
    return value.toISOString();
  }
  if (seen.has(value)) {
    return REDACTED_VALUE;
  }
  seen.add(value);

  if (Array.isArray(value)) {
    return value.map(item => sanitizeValue(item, seen));
  }

  const sanitized: Record<string, unknown> = {};
  for (const [key, entryValue] of Object.entries(value as Record<string, unknown>)) {
    if (isSensitiveKey(key)) {
      sanitized[key] = REDACTED_VALUE;
    } else {
      sanitized[key] = sanitizeValue(entryValue, seen);
    }
  }
  return sanitized;
}

export function sanitizeAuditDetails(details: unknown): Record<string, unknown> {
  if (details === null || details === undefined || typeof details !== 'object' || Array.isArray(details)) {
    return {};
  }
  return sanitizeValue(details, new WeakSet<object>()) as Record<string, unknown>;
}
