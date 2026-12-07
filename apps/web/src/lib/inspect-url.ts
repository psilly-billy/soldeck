/**
 * The inspector URL contract: `?inspect=operation:{id}`, `?inspect=deployment:{id}` or
 * `?inspect=activity:{auditEntryId}` opens the one inspector side sheet on any page that shows it
 * (environment workspace tabs, the project area, the org-wide /activity page). Every other query
 * parameter is kept. The legacy `?operationId={id}` still opens the Operation.
 *
 * Ids are checked here, before anything is fetched: Operations and Deployments are UUIDs, activity
 * entries are positive integers (the audit log id). A malformed value parses to `{ valid: false }`,
 * which the inspector shows as "not found" without calling the API.
 *
 * Pure module: no React and no Node APIs.
 */
import { isUuid, isValidAuditEntryId } from '@soldeck/core';

export const INSPECT_PARAM = 'inspect';
/** Legacy deep link to an Operation, from before the inspector URL existed. */
export const LEGACY_OPERATION_PARAM = 'operationId';

export const INSPECT_KINDS = ['operation', 'deployment', 'activity'] as const;
export type InspectKind = (typeof INSPECT_KINDS)[number];

export interface InspectTarget {
  kind: InspectKind;
  id: string;
}

/** What the URL asks the inspector to show. `valid` is false for an unknown kind or a malformed id. */
export interface InspectRequest {
  kind: InspectKind | null;
  id: string;
  valid: boolean;
  /** True when it came from the legacy `?operationId=` parameter. */
  legacy?: boolean;
}

const MAX_RAW_LENGTH = 200;

export function isInspectKind(value: string | null | undefined): value is InspectKind {
  return (INSPECT_KINDS as readonly string[]).includes(value ?? '');
}

/** True when `id` has the shape the API uses for `kind`. Checked before any fetch. */
export function isValidInspectId(kind: InspectKind, id: string): boolean {
  if (kind === 'activity') return id.length <= 19 && isValidAuditEntryId(id);
  return isUuid(id);
}

/** `operation:{id}`. */
export function serializeInspectTarget(target: InspectTarget): string {
  return `${target.kind}:${target.id}`;
}

/** Parses one `inspect` value. Returns null for an empty value. */
export function parseInspectValue(raw: string | null | undefined): InspectRequest | null {
  const value = (raw ?? '').trim();
  if (!value) return null;
  if (value.length > MAX_RAW_LENGTH) return { kind: null, id: '', valid: false };
  const separator = value.indexOf(':');
  const kind = separator > 0 ? value.slice(0, separator).toLowerCase() : value.toLowerCase();
  const id = separator > 0 ? value.slice(separator + 1).trim() : '';
  if (!isInspectKind(kind)) return { kind: null, id, valid: false };
  return { kind, id, valid: isValidInspectId(kind, id) };
}

type QuerySource = URLSearchParams | string | Record<string, string | string[] | undefined> | null | undefined;

function toParams(source: QuerySource): URLSearchParams {
  if (!source) return new URLSearchParams();
  if (source instanceof URLSearchParams) return source;
  if (typeof source === 'string') return new URLSearchParams(source.startsWith('?') ? source.slice(1) : source);
  const params = new URLSearchParams();
  for (const [key, value] of Object.entries(source)) {
    const single = Array.isArray(value) ? value[0] : value;
    if (typeof single === 'string') params.set(key, single);
  }
  return params;
}

/** What the query asks to inspect: `inspect` first, then the legacy `operationId`. */
export function parseInspectParam(source: QuerySource): InspectRequest | null {
  const params = toParams(source);
  const inspect = parseInspectValue(params.get(INSPECT_PARAM));
  if (inspect) return inspect;
  const legacy = (params.get(LEGACY_OPERATION_PARAM) ?? '').trim();
  if (!legacy) return null;
  return { kind: 'operation', id: legacy, valid: legacy.length <= MAX_RAW_LENGTH && isValidInspectId('operation', legacy), legacy: true };
}

/**
 * The query with `target` set (or removed when null). Every other parameter is kept in its order;
 * the legacy `operationId` is dropped, since `inspect` replaces it. Returns the query without `?`.
 */
export function withInspectParam(source: QuerySource, target: InspectTarget | null): string {
  const params = new URLSearchParams(toParams(source));
  params.delete(LEGACY_OPERATION_PARAM);
  if (target) params.set(INSPECT_PARAM, serializeInspectTarget(target));
  else params.delete(INSPECT_PARAM);
  return readableInspectQuery(params.toString());
}

/** Shows the `kind:id` separator as `:` rather than `%3A`; both parse the same. */
export function readableInspectQuery(query: string): string {
  return query.replace(new RegExp(`(^|&)${INSPECT_PARAM}=(${INSPECT_KINDS.join('|')})%3A`), `$1${INSPECT_PARAM}=$2:`);
}

/** `href` with `target` in its query, keeping its path, other parameters and hash. */
export function inspectHref(href: string, target: InspectTarget | null): string {
  const hashIndex = href.indexOf('#');
  const hash = hashIndex >= 0 ? href.slice(hashIndex) : '';
  const beforeHash = hashIndex >= 0 ? href.slice(0, hashIndex) : href;
  const queryIndex = beforeHash.indexOf('?');
  const path = queryIndex >= 0 ? beforeHash.slice(0, queryIndex) : beforeHash;
  const query = withInspectParam(queryIndex >= 0 ? beforeHash.slice(queryIndex + 1) : '', target);
  return `${path}${query ? `?${query}` : ''}${hash}`;
}
