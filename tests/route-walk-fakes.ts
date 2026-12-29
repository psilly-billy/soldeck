/**
 * What the tests that open every route and page share, so that each handler runs its main path
 * instead of failing early on something only a test lacks:
 *
 * - Fakes of what Google answers for the routes whose builders take no arguments and refuse to run
 *   in tests without them: project deletion (and the deleted-projects list) and project creation.
 *   A test file installs them with `vi.mock` (see `projectDeletionApiWithFakes`).
 * - The GitHub App, set up as if this install had one, with GitHub's REST answers faked.
 * - Rows besides the ones of `scope-fixtures.ts`: one Soldeck-made resource of every kind, so a
 *   database route is opened with a database and not with a service, a project deleted from
 *   Soldeck that Google no longer shows, and queued records requests.
 * - The value of every dynamic segment for the main path, and the query strings that reach a
 *   route's single-row path.
 * - `AllowList`: the answers other than a success a walk accepts, each with its reason, which fails
 *   the test when an entry stops happening (so the list cannot rot).
 */
import { vi } from 'vitest';
import type { Pool } from 'pg';

/** What these helpers need of a test's world: `ScopeWorld` (scope-fixtures.ts) has it, and a walk with its own seed can give it. */
export interface WalkWorld {
  pool: Pool;
  organizationId: string;
  /** The project the account reaches: its row ids by table, and the number of its Activity entry. */
  visible: { rows: Record<string, string>; auditEntry: string };
}
type AddressRules = typeof import('../apps/web/src/project-scope')['addressRules'];

type DeletionApi = typeof import('../apps/web/src/project-deletion-api');
type CreationApi = typeof import('../apps/web/src/project-creation-api');

/**
 * `vi.mock('../apps/web/src/project-deletion-api', async real => (await import('./route-walk-fakes')).projectDeletionApiWithFakes(real))`.
 * The route files build their routes with no arguments; these get the app's own fake-cloud
 * adapters (the runtime's `FakeProjectLifecycleAdapter`) and a contents read that answers like
 * Google for a project with nothing in it (`{ resources: [], coverage: [] }`, the shape of
 * `readProjectContents`).
 */
export async function projectDeletionApiWithFakes(importOriginal: <T>() => Promise<T>): Promise<DeletionApi> {
  const real = await importOriginal<DeletionApi>();
  return {
    ...real,
    projectDeletionRoutes: (load?: Parameters<DeletionApi['projectDeletionRoutes']>[0]) => real.projectDeletionRoutes(load ?? (async () => {
      const runtime = await import('../apps/web/src/runtime');
      return {
        deletions: runtime.getProjectDeletionsRuntime,
        lifecycle: runtime.getProjectLifecyclePort(),
        readContents: async () => ({ resources: [], coverage: [] }),
      };
    })),
  };
}

/** The same for project creation: the runtime's `FakeProjectCreationAdapter` and `FakeAccountAccessAdapter`. */
export async function projectCreationApiWithFakes(importOriginal: <T>() => Promise<T>): Promise<CreationApi> {
  const real = await importOriginal<CreationApi>();
  return {
    ...real,
    projectCreationRoutes: (load?: Parameters<CreationApi['projectCreationRoutes']>[0]) => real.projectCreationRoutes(load ?? (async () => {
      const runtime = await import('../apps/web/src/runtime');
      const { getAccountAccessPort } = await import('../apps/web/src/google-session');
      return {
        pool: (await runtime.getRuntime()).pool,
        accounts: await getAccountAccessPort(),
        creator: runtime.getProjectCreationPort(),
        targets: actor => runtime.getCloudTargets(actor),
      };
    })),
  };
}

/**
 * Sets this install up with a GitHub App and answers GitHub's REST API the way GitHub does: the
 * code exchange (`/login/oauth/access_token`), the installation (`/app/installations/{id}`), the
 * user who approved it (`/user`) and that user's installations (`/user/installations`). Any other
 * request to GitHub throws, so a route that asks for something else is seen. Returns the fetch spy
 * and `restore`.
 */
export async function fakeGitHubApp(base: string) {
  const { generateKeyPairSync } = await import('node:crypto');
  const pem = generateKeyPairSync('rsa', { modulusLength: 2048 }).privateKey.export({ format: 'pem', type: 'pkcs1' }).toString();
  vi.stubEnv('SOLDECK_GITHUB_APP_BASE_URL', base);
  vi.stubEnv('SOLDECK_GITHUB_APP_SLUG', 'soldeck-readonly');
  vi.stubEnv('SOLDECK_GITHUB_APP_CLIENT_ID', 'Iv1.readonly');
  vi.stubEnv('SOLDECK_GITHUB_APP_CLIENT_SECRET', 'readonly-client-secret');
  vi.stubEnv('SOLDECK_GITHUB_APP_PRIVATE_KEY', pem);
  const installation = { id: 4242, account: { id: 99, login: 'octocat', type: 'User' }, suspended_at: null };
  const fetch = vi.spyOn(globalThis, 'fetch').mockImplementation(async url => {
    const address = String(url);
    if (address.includes('/login/oauth/access_token')) return Response.json({ access_token: 'github-user-token' });
    if (address.endsWith('/app/installations/4242')) return Response.json(installation);
    if (address.endsWith('/user')) return Response.json({ id: 99, login: 'octocat' });
    if (address.includes('/user/installations')) return Response.json({ installations: [installation] });
    throw new Error(`Unexpected GitHub request ${address}`);
  });
  return {
    installationId: installation.id,
    fetch,
    restore: () => {
      fetch.mockRestore();
      vi.unstubAllEnvs();
    },
  };
}

/** Rows added to a `WalkWorld` so every route and page of the visible project finds what it is about. */
export interface MainPathRows {
  /** One Soldeck-made resource of each kind in the visible project (`service` is the fixture's own). */
  kinds: Record<'service' | 'database' | 'bucket' | 'job' | 'secret' | 'topic', string>;
  /** A project deleted from Soldeck by this account 2 days ago, which Google shows to nobody now. */
  gone: { id: string; projectId: string };
  /** A records-copy listing and an environment rebuild the visible project queued, still waiting for the worker (none runs in tests). */
  recordsJobs: { list: string; rebuild: string };
}

/**
 * Adds the rows of `MainPathRows` to the visible project of `world`. The service gets `applied_spec`,
 * like every healthy resource Soldeck made, so its pages and routes read it as provisioned. The
 * deleted project is reported `NOT_VISIBLE` by the runtime's fake lifecycle (Google answers 403 or
 * 404 for it to every caller).
 */
export async function seedMainPathRows(world: WalkWorld, tag: string): Promise<MainPathRows> {
  const { rows: [{ environment_id: environmentId }] } = await world.pool.query<{ environment_id: string }>(
    'SELECT environment_id FROM managed_resources WHERE id = $1', [world.visible.rows.managed_resources]);
  const kinds = { service: world.visible.rows.managed_resources! } as MainPathRows['kinds'];
  for (const kind of ['database', 'bucket', 'job', 'secret'] as const) {
    kinds[kind] = (await world.pool.query<{ id: string }>(`INSERT INTO managed_resources
        (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
      VALUES ($1, $2, $3, $4, '{}'::jsonb, '{}'::jsonb, 'healthy') RETURNING id`, [world.organizationId, environmentId, kind, `seen-${kind}`])).rows[0]!.id;
  }
  // A topic's page reads its name from its spec, as a saved topic always has it.
  kinds.topic = (await world.pool.query<{ id: string }>(`INSERT INTO managed_resources
      (organization_id, environment_id, resource_type, name, spec, applied_spec, status)
    VALUES ($1, $2, 'topic', 'seen-topic', '{"name":"seen-topic"}'::jsonb, '{"name":"seen-topic"}'::jsonb, 'healthy') RETURNING id`,
  [world.organizationId, environmentId])).rows[0]!.id;
  await world.pool.query(`UPDATE managed_resources SET applied_spec = spec WHERE id = $1`, [kinds.service]);
  // The fixture's database user change belongs to a database of its own: it is moved to this database,
  // so `/api/databases/{id}/mutations/{mutationId}` names a change of the database in its address.
  if (world.visible.rows.database_admin_mutations) {
    await world.pool.query('UPDATE database_admin_mutations SET database_id = $1 WHERE id = $2',
      [kinds.database, world.visible.rows.database_admin_mutations]);
  }
  const { cloudTargets } = await import('../packages/db/src/index');
  const runtime = await import('../apps/web/src/runtime');
  const gone = { id: '', projectId: `example-${tag}-gone-0001` };
  gone.id = (await cloudTargets(world.pool, (await runtime.getRuntime()).boss, world.organizationId)
    .register({ projectId: gone.projectId, displayName: 'Gone Project', defaultRegion: 'europe-west1' })).id;
  await world.pool.query(`UPDATE cloud_targets SET disconnected_at = clock_timestamp(), google_deleted_at = clock_timestamp() - interval '2 days',
      google_deleted_from = 'soldeck', google_deleted_by = 'you@example.com' WHERE id = $1`, [gone.id]);
  (runtime.getProjectLifecyclePort() as import('../packages/core/src/fakes/project-deletion').FakeProjectLifecycleAdapter)
    .states.set(gone.projectId, { state: 'NOT_VISIBLE', deleteTime: null });
  // Queued as "Find copies" and "Rebuild this environment here" queue them.
  const { RECORDS_COPY_LIST_QUEUE, ENVIRONMENT_REBUILD_QUEUE } = await import('../packages/db/src/records-rebuild');
  const { boss } = await runtime.getRuntime();
  const job = { organizationId: world.organizationId, cloudTargetId: world.visible.rows.cloud_targets!, actor: 'you@example.com' };
  const recordsJobs = { list: '', rebuild: '' };
  for (const [kind, queue] of [['list', RECORDS_COPY_LIST_QUEUE], ['rebuild', ENVIRONMENT_REBUILD_QUEUE]] as const) {
    if (!await boss.getQueue(queue)) await boss.createQueue(queue);
    recordsJobs[kind] = (await boss.send(queue, job))!;
  }
  return { kinds, gone, recordsJobs };
}

/** Values for the segments that are not the id of a stored row (`SEGMENTS_THAT_ARE_NOT_ROW_IDS`). */
export const OTHER_SEGMENT_VALUES: Record<string, string> = {
  origin: 'managed', stream: 'logs', domain: 'shop.example.com', executionName: 'seen-job-abc12',
  email: 'app@example.com', backupId: 'backup-1',
};

/**
 * The value of one dynamic segment for the main path of `template`: a resource of the kind the
 * address is about (a database for `/api/databases/...`), the visible project's Activity entry, a
 * value for a segment that is no row id, otherwise the visible project's row of the first table the
 * segment's rule names (project-scope.ts).
 */
export function mainPathSegment(world: WalkWorld, rows: MainPathRows, addressRules: AddressRules, template: string, name: string): string {
  const kind = /^(?:\/api)?\/(service|database|bucket|job|secret|topic)s\//.exec(template)?.[1] as keyof MainPathRows['kinds'] | undefined;
  if (name === 'id' && kind) return rows.kinds[kind];
  if (template.startsWith('/api/audit-log/') && name === 'id') return world.visible.auditEntry;
  if (OTHER_SEGMENT_VALUES[name]) return OTHER_SEGMENT_VALUES[name]!;
  const rule = addressRules(template).get(name)?.rule;
  if (rule && !('exempt' in rule)) {
    for (const table of rule) if (world.visible.rows[table]) return world.visible.rows[table]!;
  }
  return 'not-an-id';
}

/** The address of `template` with every segment filled by `mainPathSegment`, unless `fill` names it. */
export function mainPathAddress(world: WalkWorld, rows: MainPathRows, addressRules: AddressRules, template: string, fill: Record<string, string> = {}) {
  const params: Record<string, string> = {};
  const parts: string[] = [];
  for (const part of template.split('/').filter(Boolean)) {
    const name = /^\[(.+)\]$/.exec(part)?.[1];
    if (name) {
      params[name] = fill[name] ?? mainPathSegment(world, rows, addressRules, template, name);
      parts.push(encodeURIComponent(params[name]!));
    } else parts.push(part);
  }
  return { pathname: `/${parts.join('/')}`, params };
}

/**
 * Query strings without which a GET route answers a refusal by design (it names no row, or no
 * time window): with them, its main path runs. Template to query, without the `?`.
 */
export function mainPathQuery(world: WalkWorld, rows: MainPathRows): Record<string, string> {
  return {
    '/api/cloud-targets/[id]/records-copies': `job=${rows.recordsJobs.list}`,
    '/api/cloud-targets/[id]/records-copies/rebuild': `job=${rows.recordsJobs.rebuild}`,
    '/api/environments/[id]/observe': `resourceId=${world.visible.rows.managed_resources}`,
    '/api/deployments/[id]/diagnostics': 'phase=build',
    '/api/github/app/picker': `serviceId=${world.visible.rows.managed_resources}`,
    '/api/images/tags': `projectId=${world.visible.rows.cloud_targets}&ref=nginx`,
    '/api/images/resolve': `projectId=${world.visible.rows.cloud_targets}&ref=${encodeURIComponent('nginx:1.27')}`,
    '/api/services/[origin]/[id]/observability/[stream]':
      `startTime=${encodeURIComponent('2026-12-01T00:00:00.000Z')}&endTime=${encodeURIComponent('2026-12-01T01:00:00.000Z')}`,
  };
}

/**
 * The answers other than a success a walk accepts, by key (`GET /api/...`, a page template), each
 * with the status (or the start of a page outcome) and why it is what a real user would see in the
 * same state. `check` says whether an answer is accepted; `unused` names the entries no answer
 * matched, which the test expects to be empty: an entry that stops happening is taken off the list.
 */
export class AllowList {
  private readonly met = new Set<string>();
  private readonly considered = new Set<string>();
  constructor(private readonly entries: Record<string, { answer: number | string; why: string }>) {
    for (const [key, { why }] of Object.entries(entries)) if (why.length < 20) throw new Error(`${key}: give the reason`);
  }

  /** True when `key` is listed with this answer (a status, or a page outcome that starts with the listed text). */
  accepts(key: string, answer: number | string): boolean {
    const entry = this.entries[key];
    this.considered.add(key);
    if (!entry) return false;
    const matches = typeof entry.answer === 'number' ? entry.answer === answer : String(answer).startsWith(entry.answer);
    if (matches) this.met.add(key);
    return matches;
  }

  /**
   * The listed entries that no answer matched. With `onlyAsked`, only among the keys that were asked
   * about: for a walk that opens some of the listed routes (another walk opens them all).
   */
  unused(onlyAsked = false): string[] {
    return Object.keys(this.entries).filter(key => !this.met.has(key) && (!onlyAsked || this.considered.has(key)));
  }
}

/**
 * Pages that, opened for something the account reaches, send the browser to its current address
 * instead of being shown: by template, the start of where they send it, and why.
 */
export const REDIRECTING_PAGES: Record<string, { answer: string; why: string }> = {
  '/applications': { answer: 'REDIRECT /', why: 'an older address: Applications are shown on the start page' },
  '/audit-log': { answer: 'REDIRECT /activity', why: 'an older address: the audit log is part of Activity' },
  '/external-resources': { answer: 'REDIRECT /', why: 'an older address: found resources are shown in their project' },
  '/operations': { answer: 'REDIRECT /activity?category=operations', why: 'an older address: operations are part of Activity' },
  '/environments/[id]': { answer: 'REDIRECT /projects/', why: 'an older address: an Environment is shown under its project' },
  '/environments/[id]/github-deploy': { answer: 'REDIRECT /projects/', why: 'an older address: an Environment is shown under its project' },
  '/projects/[id]': { answer: 'REDIRECT /projects/', why: "a project's address opens its Environment (its default one) unless a project tab is asked for" },
};

const isElement = (node: unknown): node is { type: unknown; props: Record<string, unknown> } =>
  Boolean(node) && typeof node === 'object' && typeof (node as { $$typeof?: unknown }).$$typeof === 'symbol' && 'props' in (node as object);

/**
 * What a page hands to the browser, rendered as Next.js renders it: a page's function returns
 * elements, and an `async` component among them (one that reads the database itself, such as the
 * records-copy line of an environment) runs only when the tree is rendered. Calling the page's
 * function alone would never run it, so a write, a thrown error or a difference in what it shows
 * would go unseen. Each `async` component is called with its props and replaced by what it returns,
 * rendered in turn; other components are client components (or markup) and are not called, but the
 * props handed to them are rendered. The result is plain data (`{ element, props }` for an element,
 * functions and symbols left out, dates as text). The name of every async component that ran is
 * added to `ran`. A thrown error (`notFound()` included) is passed on.
 */
export async function renderServerTree(node: unknown, ran: string[] = [], seen = new WeakSet<object>()): Promise<unknown> {
  if (node === null || typeof node !== 'object') return typeof node === 'function' || typeof node === 'symbol' ? undefined : node;
  if (seen.has(node)) return undefined;
  seen.add(node);
  if (Array.isArray(node)) {
    const out: unknown[] = [];
    for (const item of node) out.push(await renderServerTree(item, ran, seen));
    return out;
  }
  if (isElement(node)) {
    const { type, props } = node;
    if (typeof type === 'function' && type.constructor.name === 'AsyncFunction') {
      ran.push(type.name);
      return renderServerTree(await (type as (props: unknown) => Promise<unknown>)(props ?? {}), ran, seen);
    }
    const name = typeof type === 'string' ? type
      : (type as { displayName?: string; name?: string } | null)?.displayName ?? (type as { name?: string } | null)?.name ?? 'component';
    return { element: name, props: await renderServerTree(props, ran, seen) };
  }
  if (node instanceof Date) return node.toISOString();
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) out[key] = await renderServerTree(value, ran, seen);
  return out;
}

/**
 * The failure message when an async server component never ran in a walk. `renderServerTree` calls
 * only `async` components: it cannot tell a plain server component from a client one, so it does not
 * call a plain one, and an async component that only a plain server component renders is never reached.
 */
export const ASYNC_NOT_RUN = 'These async server components never ran in a walked page. Show each in a page the walk ' +
  'renders, or, if it is rendered only inside a plain (not async) server component, make that component async or render ' +
  'it from the page directly: the walk calls only async components (renderServerTree in tests/route-walk-fakes.ts).';

/**
 * The names of the `async` server components the web app defines outside its pages and layouts
 * (`export async function Name(` in a .tsx file): a walk that renders every page must have run
 * each of them, or a component of that kind was added that no walked page shows.
 */
export async function asyncServerComponentNames(): Promise<string[]> {
  const fs = await import('node:fs');
  const path = await import('node:path');
  const root = path.resolve(import.meta.dirname, '../apps/web/src');
  const names: string[] = [];
  const visit = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) visit(full);
      else if (entry.name.endsWith('.tsx') && !/^(page|layout)\.tsx$/.test(entry.name)) {
        for (const match of fs.readFileSync(full, 'utf8').matchAll(/^export (?:default )?async function ([A-Z]\w*)/gm)) names.push(match[1]!);
      }
    }
  };
  visit(root);
  return names.sort();
}
