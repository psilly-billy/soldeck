import fs from 'node:fs';
import path from 'node:path';
import { builtinModules } from 'node:module';
import { describe, expect, it } from 'vitest';
import { isGoogleRead } from '../packages/gcp/src/transient-read';

/**
 * Every Google Cloud API request goes through one of two places, which try a read again after a
 * quota answer (429) or a brief server error (5xx): `GcpUserTokenProvider.requestJson`
 * (packages/gcp/src/gcp-token-provider.ts) or `googleFetch` (packages/gcp/src/transient-read.ts).
 *
 * This scan fails when product code calls `fetch` (or a function typed as `fetch`) anywhere else.
 * A new Google read must use `requestJson` or `googleFetch` instead; a call that is not a Google
 * Cloud API request is added below with the reason, so a reviewer sees it.
 */

const ROOTS = ['apps/worker/src', 'apps/web/src', 'packages/core/src', 'packages/db/src', 'packages/gcp/src'];

/** File → number of direct fetch calls it may make, and why none of them is a Google Cloud API request that skips the retry. */
const ALLOWED: Record<string, { calls: number; why: string }> = {
  'packages/gcp/src/transient-read.ts': { calls: 1, why: 'googleFetch itself: the shared retry' },
  'packages/gcp/src/gcp-token-provider.ts': { calls: 1, why: 'GcpUserTokenProvider.rawFetch, used only by requestJson, which retries reads' },
  'packages/gcp/src/gcp-user-credentials.ts': { calls: 3, why: 'the sign-in itself: OAuth token refresh, metadata server, userinfo (not Google Cloud API reads)' },
  'packages/gcp/src/gcp-candidate-health.ts': { calls: 1, why: "the user's own Cloud Run testing URL, not a Google API (the Service read uses requestJson)" },
  'packages/gcp/src/github-app-build-source.ts': { calls: 2, why: 'GitHub archive download and its redirect' },
  'packages/core/src/github-app.ts': { calls: 1, why: 'GitHub API' },
  'apps/web/src/components/auth-gate.tsx': { calls: 1, why: "the browser calling Soldeck's own API" },
  'apps/worker/src/github-webhook-subscription.ts': { calls: 1, why: 'Secret Manager access and Pub/Sub pull/acknowledge of the GitHub webhook subscription: a background poller that waits 5 s to 60 s after any failure, a 429 included, and tries again; no step the user started fails on it' },
  'packages/core/src/deployments.ts': { calls: 1, why: 'GitHub API' },
  'apps/web/src/app/api/environments/[id]/observe/route.ts': { calls: 1, why: 'a fetch implementation handed to the worker adapters, which retry' },
  'apps/web/src/external-resources-api.ts': { calls: 1, why: 'a fetch implementation handed to the worker adapters, which retry' },
  'apps/web/src/lib/change-queue.ts': { calls: 1, why: "the browser calling Soldeck's own API" },
  'packages/gcp/src/oci-registry.ts': { calls: 1, why: 'public container registries (Docker Hub, ghcr.io, quay.io: their token services, registry APIs and tag lists), read anonymously: not Google, so never the Google token; every request has a 10 s limit, redirects refused (except the settings blob) and bodies stopped at 1 MB' },
};

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(dir, { withFileTypes: true }).flatMap(entry => {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) return entry.name === 'node_modules' || entry.name === '.next' ? [] : sourceFiles(full);
    return /\.tsx?$/.test(entry.name) && !/\.(test|spec)\.tsx?$/.test(entry.name) ? [full.replace(/\\/g, '/')] : [];
  });
}

/** The source without comments (a comment may mention fetch). Strings stay: a URL holds `//`. */
function withoutComments(source: string) {
  return source.replace(/\/\*[\s\S]*?\*\//g, '').replace(/^\s*\/\/.*$/gm, '').replace(/([;,{}()])\s*\/\/.*$/gm, '$1');
}

/** Calls of `fetch`, of `globalThis.fetch`, and of every name typed or assigned as `fetch` in the file. */
export function directFetchCalls(source: string): string[] {
  const code = withoutComments(source);
  const names = new Set(['fetch', 'fetchImpl', 'fetcher']);
  for (const match of code.matchAll(/\b(\w+)\??\s*:\s*(?:typeof\s+(?:globalThis\.)?fetch|GcpFetch)\b/g)) names.add(match[1]!);
  for (const match of code.matchAll(/\b(\w+)\s*=\s*(?:[\w.]+\s*\?\?\s*)?(?:globalThis\.)?fetch\b(?![\w(])/g)) names.add(match[1]!);
  const calls: string[] = [];
  for (const name of names) {
    for (const match of code.matchAll(new RegExp(`(?<![\\w.])(?:this\\.|globalThis\\.)?${name}\\s*\\(`, 'g'))) {
      // A declaration (`function fetch(`, `get fetchImpl(`), or a pass-through default (`(...args) => fetch(...args)`), sends nothing.
      if (/(?:function|async|get)\s+$/.test(code.slice(Math.max(0, match.index - 10), match.index))) continue;
      if (/\(\.\.\.(\w+)\)\s*=>\s*$/.test(code.slice(Math.max(0, match.index - 20), match.index))) continue;
      calls.push(match[0].replace(/\s*\($/, ''));
    }
  }
  // `(options.fetchImpl ?? globalThis.fetch)(...)`
  for (const match of code.matchAll(/\?\?\s*(?:globalThis\.)?fetch\)\s*\(/g)) calls.push(match[0]);
  return calls;
}

describe('every Google Cloud request goes through the shared retry', () => {
  const found = Object.fromEntries(ROOTS.flatMap(sourceFiles)
    .map(file => [file, directFetchCalls(fs.readFileSync(file, 'utf8')).length] as const)
    .filter(([, calls]) => calls > 0));

  it('no file calls fetch directly, except the ones listed with a reason', () => {
    const unexpected = Object.entries(found).filter(([file, calls]) => calls > (ALLOWED[file]?.calls ?? 0))
      .map(([file, calls]) => `${file}: ${calls} direct fetch call(s). Send Google Cloud requests through requestJson or googleFetch (transient-read.ts).`);
    expect(unexpected).toEqual([]);
  });

  it('the list holds no stale entries', () => {
    const stale = Object.entries(ALLOWED).filter(([file, { calls }]) => (found[file] ?? 0) !== calls)
      .map(([file, { calls }]) => `${file}: listed with ${calls}, found ${found[file] ?? 0}`);
    expect(stale).toEqual([]);
  });

  it('the scan finds the kinds of direct call it must refuse', () => {
    expect(directFetchCalls("await fetch('https://run.googleapis.com/v2/x');")).toHaveLength(1);
    expect(directFetchCalls('const r = await this.fetchImpl(url, init);')).toHaveLength(1);
    expect(directFetchCalls('function f(request: typeof fetch) { return request(url); }')).toHaveLength(1);
    expect(directFetchCalls('const send = options.fetchImpl ?? fetch; await send(url);')).toHaveLength(1);
    expect(directFetchCalls('await (this.options.fetchImpl ?? globalThis.fetch)(url, {});')).toHaveLength(1);
    expect(directFetchCalls('await googleFetch(this.fetchImpl, url, {}); // fetch(url) in a comment')).toHaveLength(0);
    expect(directFetchCalls('constructor(private readonly fetcher: typeof fetch = (...args) => fetch(...args)) {}')).toHaveLength(0);
  });
});

/**
 * Writes are sent once, except an IAM policy write or a Cloud Run traffic change that carries the
 * etag of a fresh read (`isEtagGuardedWrite` in transient-read.ts): that one is sent again after
 * 429/503 only, and a 409/412 goes back to the caller, which reads again and stops or recomputes.
 * Modules do not choose this themselves: only the two shared senders turn it on, by the shape of
 * the request. Every place that sends such a write is listed with where its etag comes from and
 * what it does on a 409/412, so a new one is reviewed.
 */
const WRITE_ROOTS = ['apps/worker/src', 'packages/core/src', 'packages/db/src', 'packages/gcp/src'];

/** Addresses of IAM policy and Cloud Run traffic writes and of revision deletes, in code (not comments). */
function guardedWriteSites(source: string): number {
  return [...withoutComments(source).matchAll(/:setIamPolicy[`'"]|\/iam`|updateMask=traffic|\/revisions\/\$\{[^}]+\}`, \{ method: 'DELETE' \}/g)].length;
}

const GUARDED_WRITES: Record<string, { sites: number; why: string }> = {
  'packages/gcp/src/gcp-iam.ts': { sites: 1, why: "setProjectPolicy: the etag of the policy the IAM page showed; 409/412 is 'Project IAM policy changed. Refresh and retry.'" },
  'packages/gcp/src/gcp-legacy-operator.ts': { sites: 2, why: 'project and bucket policy: read first, refused without an etag; 409/412 reads again and recomputes (POLICY_ATTEMPTS)' },
  'packages/gcp/src/gcp-day2-operations-adapter.ts': { sites: 2, why: 'bucket grants (read first, refused without an etag, 409/412 reads again) and the Cloud Run traffic change (etag of the prepared read; 409/412 is "the Service changed. Refresh")' },
  'packages/gcp/src/gcp-deployment-adapter.ts': { sites: 1, why: 'rollout traffic steps: the same requestJson and etag rule as the Cloud Run traffic change' },
  'packages/gcp/src/image-cleanup.ts': { sites: 1, why: 'old revision delete: no etag (Cloud Run ignores one there); guarded by a fresh read of its service right before it and by Cloud Run refusing the latest or a serving revision; a retry that finds it gone (404) counts it as deleted' },
  'apps/worker/src/image-build-dependencies.ts': { sites: 1, why: 'repository policy: read first, refused without an etag; 409/412 reads again' },
  'packages/gcp/src/runtime-iam-reconciler.ts': { sites: 1, why: 'project policy: read first; 409/412 reads again and recomputes' },
  'packages/gcp/src/structural-service-traffic.ts': { sites: 1, why: 'setTraffic: the etag of the service just read; after any failure the callers read the service again' },
};

describe('writes are tried again only where an etag guards them', () => {
  const files = WRITE_ROOTS.flatMap(sourceFiles).filter(file => !file.endsWith('/transient-read.ts'));

  it('every IAM policy or Cloud Run traffic write is listed, and the list holds no stale entries', () => {
    const found = Object.fromEntries(files.map(file => [file, guardedWriteSites(fs.readFileSync(file, 'utf8'))] as const)
      .filter(([, sites]) => sites > 0));
    const listed = Object.fromEntries(Object.entries(GUARDED_WRITES).map(([file, { sites }]) => [file, sites]));
    expect(found).toEqual(listed);
  });

  it('only the shared senders turn on the write retry, and only BigQuery queries are retried as idempotent', () => {
    const optIn = files.filter(file => /notDoneOnly|sendEtagGuardedWrite/.test(withoutComments(fs.readFileSync(file, 'utf8'))));
    expect(optIn).toEqual(['packages/gcp/src/gcp-token-provider.ts']);
    // `idempotent: true`, or the shorthand `{ ...options, idempotent }` of a variable.
    const idempotent = files.filter(file => /idempotent\s*:\s*true|[{,]\s*(?:\.\.\.[\w.]+,\s*)*idempotent\s*[,}]/
      .test(withoutComments(fs.readFileSync(file, 'utf8'))));
    expect(idempotent).toEqual(['packages/gcp/src/gcp-billing.ts']);
  });

  it('the requestJson sender decides by the shape of the request, not by its caller', () => {
    const adapter = withoutComments(fs.readFileSync('packages/gcp/src/gcp-token-provider.ts', 'utf8'));
    expect(adapter).toMatch(/const guarded = !read && isEtagGuardedWrite\(init\.method, url, init\.body\);/);
    expect(adapter).toMatch(/guarded \? sendEtagGuardedWrite\(sendOnce, readBack, init\.method, url, init\.body, retry\)/);
    const shared = withoutComments(fs.readFileSync('packages/gcp/src/transient-read.ts', 'utf8'));
    expect(shared).toMatch(/if \(isEtagGuardedWrite\(init\.method, url, init\.body\)\) \{/);
    expect(shared).toMatch(/return sendEtagGuardedWrite\(sendOnce, readBack, init\.method, url, init\.body, \{ \.\.\.retry, deadlineAt, signal: caller \}\);/);
    // A 409/412 after a resend is read back before it is answered (review #8).
    expect(shared).toMatch(/if \(tries < 2 \|\| \(response\.status !== 409 && response\.status !== 412\)\) return response;/);
  });
});

describe('one time budget per Google read (review #16)', () => {
  it('no module stacks its own retry loop or budget around the shared one', () => {
    // Every module that sends a read either goes through requestJson / googleFetch (one budget each)
    // or passes the shared deadline to every googleFetch of one logical read (structural-artifact-store).
    const own = WRITE_ROOTS.flatMap(sourceFiles).filter(file => !file.endsWith('/transient-read.ts'))
      .filter(file => /TRANSIENT_READ_DELAYS_MS|MAX_TRANSIENT_READ_WAIT_MS/.test(withoutComments(fs.readFileSync(file, 'utf8'))));
    expect(own).toEqual([]);
    const adapter = withoutComments(fs.readFileSync('packages/gcp/src/gcp-token-provider.ts', 'utf8'));
    expect(adapter).toMatch(/const deadlineAt = \(this\.readRetry\.now \?\? Date\.now\)\(\) \+ MAX_GOOGLE_READ_MS;/);
    expect(adapter).toMatch(/const retry = \{ \.\.\.this\.readRetry, signal: init\.signal, deadlineAt \};/);
  });
});

/**
 * A Google read sent by POST (`…:getIamPolicy`, `…:testIamPermissions`) is retried only when
 * `isGoogleRead` knows its method. Every `:method` that Soldeck sends is listed here as a read or
 * as a write, so a new read method cannot slip past the retry unnoticed (it would fail on the first
 * 429), and a write is never mistaken for a read.
 */
const METHOD_ROOTS = ['packages/gcp/src', 'apps/worker/src'];
/** Read by POST: must be retried. */
const POST_READS = ['getIamPolicy', 'getEffectiveOrgPolicy', 'testIamPermissions', 'entries:list', 'search', 'batchGet'];
/** Read by GET (retried as every GET is). */
const GET_READS = ['access'];
/** Changes: sent once, or etag-guarded (setIamPolicy, see above). */
const WRITES = ['addVersion', 'batchEnable', 'cancel', 'destroy', 'disable', 'run', 'setIamPolicy', 'undelete', 'pull', 'acknowledge'];
/** Matches that are not a Google method: an image tag (`…:latest`). */
const NOT_METHODS = ['latest'];

/** `:method` at the end of an address in code (`…/jobs/x:run'`, `${url}:disable`), Node built-ins (`node:fs`) left out. */
function googleMethods(source: string): string[] {
  const builtins = new Set(builtinModules.map(name => name.replace(/^node:/, '')));
  // Cloud Logging's `entries:list` is kept whole: `:list` elsewhere would be another method.
  return [...withoutComments(source).matchAll(/(?:(\bentries)|[\w}]):([a-z][A-Za-z]{2,})(?=[`'"?])/g)]
    .map(match => (match[1] ? 'entries:' : '') + match[2]!).filter(name => !builtins.has(name) && !/^https?$/.test(name));
}

describe('every Google method sent is known as a read or a write', () => {
  const found = new Map<string, string[]>();
  for (const file of METHOD_ROOTS.flatMap(sourceFiles)) {
    for (const method of googleMethods(fs.readFileSync(file, 'utf8'))) found.set(method, [...found.get(method) ?? [], file]);
  }

  it('no method is unlisted', () => {
    const known = new Set([...POST_READS, ...GET_READS, ...WRITES, ...NOT_METHODS]);
    const unknown = [...found].filter(([method]) => !known.has(method))
      .map(([method, files]) => `:${method} (${[...new Set(files)].join(', ')}): add it to POST_READS (and to READ_ONLY_POST in transient-read.ts) or to WRITES.`);
    expect(unknown).toEqual([]);
  });

  it('reads sent by POST are retried, and writes are not taken for reads', () => {
    // `entries:list` is Cloud Logging's search (`https://logging.googleapis.com/v2/entries:list`).
    const url = (method: string) => method.includes(':') ? `https://logging.googleapis.com/v2/${method}`
      : `https://example.googleapis.com/v1/projects/p/resources/r:${method}`;
    expect(POST_READS.filter(method => !isGoogleRead('POST', url(method)))).toEqual([]);
    expect(WRITES.filter(method => isGoogleRead('POST', url(method)))).toEqual([]);
  });

  it('the scan finds methods and leaves Node built-ins and addresses out', () => {
    expect(googleMethods("await send(`${url}:getAncestry`, { method: 'POST' });")).toEqual(['getAncestry']);
    expect(googleMethods("const u = 'https://x.googleapis.com/v1/projects/p:testIamPermissions?alt=json';")).toEqual(['testIamPermissions']);
    expect(googleMethods("import fs from 'node:fs'; const a = 'https://x'; // ${u}:run'")).toEqual([]);
    expect(googleMethods("post('https://logging.googleapis.com/v2/entries:list');")).toEqual(['entries:list']);
    expect(googleMethods('post(`${base}/jobs:list`);')).toEqual(['list']);
  });
});
