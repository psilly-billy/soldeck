/**
 * Every page, against a real database that holds a project the signed-in account cannot reach
 * (docs/adr/0006). Nothing is mocked but Next's own request plumbing: the pages run their real
 * account check and their real loaders.
 *
 * - What each page renders for the account names nothing of the hidden project. The same pages,
 *   opened by an account that reaches both projects, do show it: so the comparison can see a leak.
 * - A page's own loaders refuse an id of the hidden project even when the address check was given
 *   another address (the second layer).
 * - The Service page reads stored previews and summaries through the reader's filter.
 */
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import ts from 'typescript';
import { afterAll, beforeAll, describe, expect, test, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { cacheForActor, deserializeActorKey, serializeActorKey } from '@/lib/cached-actor';
import { accessCookie } from './access-cookie';
import { AllowList, REDIRECTING_PAGES } from './route-walk-fakes';
import { marksOf, startScopeWorld, type ScopeWorld } from './scope-fixtures';
import { createTestDatabase } from './test-database';

const nav = vi.hoisted(() => {
  class Navigation extends Error {
    constructor(readonly what: string) { super(what); }
  }
  const state = { path: '/', cookie: '' };
  return {
    Navigation,
    state,
    headers: () => ({
      headers: async () => new Headers({ host: '127.0.0.1:3999', cookie: state.cookie, 'x-soldeck-path': state.path }),
      cookies: async () => ({ get: () => undefined }),
    }),
    navigation: () => ({
      redirect: (url: string) => { throw new Navigation(`REDIRECT ${url}`); },
      notFound: () => { throw new Navigation('NOT FOUND'); },
      useRouter: () => ({ push() {}, refresh() {}, replace() {} }),
      usePathname: () => '/',
      useSearchParams: () => new URLSearchParams(),
    }),
  };
});
vi.mock('next/headers', nav.headers);
vi.mock('../apps/web/node_modules/next/headers.js', nav.headers);
vi.mock('next/navigation', nav.navigation);
vi.mock('../apps/web/node_modules/next/navigation.js', nav.navigation);

type PageModule = { default: (props: unknown) => unknown; generateMetadata?: (props: unknown) => unknown };
const pageModules = import.meta.glob<PageModule>('../apps/web/src/app/**/page.tsx');
const pages = new Map<string, () => Promise<PageModule>>(Object.entries(pageModules)
  .map(([file, load]) => [`/${file.replace(/^.*\/app\//, '').replace(/\/?page\.tsx$/, '')}`, load] as const));

const REGION = 'europe-west1';
const KINDS = ['secret', 'database', 'bucket', 'job'] as const;

let world: ScopeWorld;
/** More rows than the shared fixture has: one found resource of every kind in each project, and what the Service page reads. */
let seen: Record<string, string>;
let veiled: Record<string, string>;
let hiddenMarks: string[];

beforeAll(async () => {
  world = await startScopeWorld('pages', await createTestDatabase());
  nav.state.cookie = accessCookie();
  const { pool, organizationId: org, visible, hidden } = world;
  const one = async (sql: string, values: unknown[]) => String((await pool.query<{ id: string }>(sql, values)).rows[0]!.id);
  const found = (target: string, type: string, name: string) => one(`INSERT INTO external_resources
      (organization_id, cloud_target_id, resource_type, native_name, region) VALUES ($1, $2, $3, $4, $5) RETURNING id`,
  [org, target, type, name, type === 'secret' ? 'global' : REGION]);
  seen = {}; veiled = {};
  for (const kind of KINDS) {
    seen[kind] = await found(visible.rows.cloud_targets!, kind, `seen-${kind}`);
    veiled[kind] = await found(hidden.rows.cloud_targets!, kind, `veiled-${kind}`);
  }

  // What a service of the visible project refers to, as Google answered the account that asked:
  // two things in the hidden project (one with its inventory id), one named by project number,
  // and one in the visible project.
  const dependencies = [
    { resourceType: 'secret', nativeName: `projects/${hidden.projectId}/secrets/veiled-secret`, resolution: 'resolved', externalResourceId: veiled.secret, consoleUrl: 'https://console.cloud.google.com/' },
    { resourceType: 'database', nativeName: `${hidden.projectId}:${REGION}:veiled-database`, resolution: 'missing', consoleUrl: 'https://console.cloud.google.com/' },
    { resourceType: 'secret', nativeName: 'projects/123456789012/secrets/by-number', resolution: 'resolved', consoleUrl: 'https://console.cloud.google.com/' },
    { resourceType: 'secret', nativeName: `projects/${visible.projectId}/secrets/seen-secret`, resolution: 'resolved', externalResourceId: seen.secret, consoleUrl: 'https://console.cloud.google.com/' },
  ];
  // A found service with a change of ownership waiting for its confirmation.
  seen.change = await one(`INSERT INTO resource_ownership_changes (organization_id, environment_id, cloud_target_id, actor, request_id, request_digest,
      action, status, project_id, region, native_name, managed_resource_id, external_resource_id, preview, preview_digest, expires_at)
    VALUES ($1, $2, $3, 'other@example.com', $4, 'digest', 'adopt', 'awaiting_confirmation', $5, $6, 'seen-ext', $7, $8, $9::jsonb, 'preview-digest',
      clock_timestamp() + interval '1 hour') RETURNING id`,
  [org, visible.rows.environments, visible.rows.cloud_targets, randomUUID(), visible.projectId, REGION, randomUUID(), visible.rows.external_resources,
    JSON.stringify({ canConfirm: true, limitations: [], blockers: [], dependencies })]);
  // A service Soldeck took over earlier, with the summary kept with it.
  seen.adopted = await one(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, compute_driver, name, spec, applied_spec, status, adoption)
    VALUES ($1, $2, 'service', 'cloud_run', 'seen-taken', '{}'::jsonb, '{}'::jsonb, 'healthy', $3::jsonb) RETURNING id`,
  [org, visible.rows.environments, JSON.stringify({ identity: { projectId: visible.projectId, region: REGION, nativeName: 'seen-taken' }, dependencies })]);
  veiled.managed = hidden.rows.managed_resources!;
  hiddenMarks = [...marksOf(hidden), ...Object.values(veiled), 'veiled'];
}, 120_000);

afterAll(async () => {
  await world?.stop();
}, 60_000);

const isElement = (node: unknown): node is { type: unknown; props: Record<string, unknown> } =>
  Boolean(node) && typeof node === 'object' && typeof (node as { $$typeof?: unknown }).$$typeof === 'symbol' && 'props' in (node as object);

/**
 * What a page hands to the browser: the element tree it returns, with every async server
 * component in it run in turn (those are the ones that load data), as plain data.
 */
async function rendered(node: unknown, seenNodes = new WeakSet<object>()): Promise<unknown> {
  if (node === null || typeof node !== 'object') return typeof node === 'function' || typeof node === 'symbol' ? undefined : node;
  if (seenNodes.has(node)) return undefined;
  seenNodes.add(node);
  if (Array.isArray(node)) return Promise.all(node.map(item => rendered(item, seenNodes)));
  if (isElement(node)) {
    const { type, props } = node;
    if (typeof type === 'function' && type.constructor.name === 'AsyncFunction') {
      return rendered(await (type as (props: unknown) => Promise<unknown>)(props), seenNodes);
    }
    return { element: typeof type === 'string' ? type : ((type as { displayName?: string; name?: string })?.displayName ?? (type as { name?: string })?.name ?? 'component'), props: await rendered(props, seenNodes) };
  }
  if (node instanceof Date) return node.toISOString();
  const out: Record<string, unknown> = {};
  for (const [key, value] of Object.entries(node)) out[key] = await rendered(value, seenNodes);
  return out;
}

interface Opened { outcome: string; text: string; tree: unknown }

/**
 * Opens a page as the browser would: `address` is what the address check sees, `params` what the
 * page is given (the same ids, unless a test says otherwise).
 */
async function open(template: string, address: string, params: Record<string, string> = {}, seenAddress = address): Promise<Opened> {
  nav.state.path = seenAddress;
  const url = new URL(address, 'http://127.0.0.1');
  const props = { params: Promise.resolve(params), searchParams: Promise.resolve(Object.fromEntries(url.searchParams)) };
  const page = await pages.get(template)!();
  let title: unknown = null;
  if (page.generateMetadata) title = await Promise.resolve(page.generateMetadata(props)).catch(error => `threw ${(error as Error).message}`);
  try {
    const tree = await rendered(await page.default(props));
    return { outcome: 'RENDERED', tree, text: JSON.stringify({ title, tree }) };
  } catch (error) {
    if (!(error instanceof nav.Navigation)) throw error;
    return { outcome: error.what, tree: null, text: JSON.stringify({ title, outcome: error.what }) };
  }
}

function findProp(node: unknown, key: string): unknown {
  if (!node || typeof node !== 'object') return undefined;
  const record = node as Record<string, unknown>;
  if (key in record) return record[key];
  for (const value of Object.values(record)) {
    const found = findProp(value, key);
    if (found !== undefined) return found;
  }
  return undefined;
}

/** Every page with the addresses it is opened at: ids of the visible project, and the query each page reads. */
function addresses(of: { target: string; environment: string; service: string; managedService: string; adopted?: string } & Record<string, string>) {
  const detail = (kind: string, plural: string) => [
    [`/${plural}/[origin]/[id]`, `/${plural}/external/${of[kind]}`, { origin: 'external', id: of[kind]! }],
  ] as Array<[string, string, Record<string, string>]>;
  const list: Array<[string, string, Record<string, string>]> = [
    ['/', '/', {}],
    ['/', '/?add=1', {}],
    ['/activity', '/activity', {}],
    ['/activity', `/activity?projectId=${of.target}`, {}],
    ['/activity', `/activity?environmentId=${of.environment}`, {}],
    ['/applications', '/applications', {}],
    ['/audit-log', '/audit-log', {}],
    ['/blueprints', '/blueprints', {}],
    ['/blueprints', `/blueprints?projectId=${of.target}`, {}],
    ['/external-resources', '/external-resources', {}],
    ['/external-resources', `/external-resources?cloudTargetId=${of.target}`, {}],
    ['/operations', '/operations', {}],
    ['/settings', '/settings', {}],
    ['/status', '/status', {}],
    ['/environments/[id]', `/environments/${of.environment}`, { id: of.environment }],
    ['/environments/[id]/github-deploy', `/environments/${of.environment}/github-deploy`, { id: of.environment }],
    ['/projects/[id]', `/projects/${of.target}`, { id: of.target }],
    ['/projects/[id]', `/projects/${of.target}?tab=settings`, { id: of.target }],
    ['/projects/[id]', `/projects/${of.target}?tab=activity`, { id: of.target }],
    ['/projects/[id]/environments/[envId]', `/projects/${of.target}/environments/${of.environment}`, { id: of.target, envId: of.environment }],
    ['/projects/[id]/environments/[envId]', `/projects/${of.target}/environments/${of.environment}?tab=resources`, { id: of.target, envId: of.environment }],
    ['/projects/[id]/environments/[envId]/deploy', `/projects/${of.target}/environments/${of.environment}/deploy`, { id: of.target, envId: of.environment }],
    ['/projects/[id]/environments/[envId]/github-deploy', `/projects/${of.target}/environments/${of.environment}/github-deploy`, { id: of.target, envId: of.environment }],
    ['/services/[origin]/[id]', `/services/external/${of.service}`, { origin: 'external', id: of.service }],
    ['/services/[origin]/[id]', `/services/managed/${of.managedService}`, { origin: 'managed', id: of.managedService }],
    ...(of.adopted ? [['/services/[origin]/[id]', `/services/managed/${of.adopted}`, { origin: 'managed', id: of.adopted }] as [string, string, Record<string, string>]] : []),
    ...detail('secret', 'secrets'), ...detail('database', 'databases'), ...detail('bucket', 'buckets'), ...detail('job', 'jobs'),
  ];
  return list;
}

/**
 * A service's own configuration names what it refers to (`projects/<project>/secrets/<name>`), and
 * that name is the account's to read: it is the configuration of a service in a project it
 * reaches. What must not be passed on is whether the thing exists and its id (checked below, on
 * the Service page). So those two names are taken out before the text is searched.
 */
function withoutOwnReferences(text: string): string {
  return text
    .replaceAll(`projects/${world.hidden.projectId}/secrets/veiled-secret`, '<a name in its own configuration>')
    .replaceAll(`${world.hidden.projectId}:${REGION}:veiled-database`, '<a name in its own configuration>');
}

const visibleAddresses = () => addresses({
  target: world.visible.rows.cloud_targets!, environment: world.visible.rows.environments!, service: world.visible.rows.external_resources!,
  managedService: world.visible.rows.managed_resources!, adopted: seen.adopted!, ...seen,
});
const hiddenAddresses = () => addresses({
  target: world.hidden.rows.cloud_targets!, environment: world.hidden.rows.environments!, service: world.hidden.rows.external_resources!,
  managedService: world.hidden.rows.managed_resources!, ...veiled,
}).filter(([, address]) => /[0-9a-f]{8}-/.test(address));

describe('cached-actor helper', () => {
  const actorWithHidden: ActorContext = {
    organizationId: '00000000-0000-4000-8000-000000000001', actor: 'alice@example.com', googleEmail: 'alice@example.com',
    hiddenCloudTargetIds: ['11111111-1111-4111-8111-111111111111'],
  };
  const second = '22222222-2222-4222-8222-222222222222';

  test('round-trips ActorContext including hiddenCloudTargetIds and normalizes cache key', () => {
    const [first] = actorWithHidden.hiddenCloudTargetIds!;
    const key1 = serializeActorKey({ ...actorWithHidden, hiddenCloudTargetIds: [second, first!, second] });
    const key2 = serializeActorKey({ ...actorWithHidden, hiddenCloudTargetIds: [first!, second] });
    const keyNone = serializeActorKey({ organizationId: actorWithHidden.organizationId, actor: 'alice@example.com', googleEmail: 'alice@example.com' });
    expect(key1).toBe(key2);
    expect(key1).not.toBe(keyNone);
    expect(deserializeActorKey(key1)).toEqual({ ...actorWithHidden, hiddenCloudTargetIds: [first, second] });
    expect(deserializeActorKey(keyNone)).toEqual({ organizationId: actorWithHidden.organizationId, actor: 'alice@example.com', googleEmail: 'alice@example.com' });
  });

  test('cacheForActor passes full actor with hiddenCloudTargetIds into the loader', () => {
    let seenActor: ActorContext | null = null;
    const load = cacheForActor((actor: ActorContext, id: string) => {
      seenActor = actor;
      return id;
    });
    expect(load(actorWithHidden, second)).toBe(second);
    expect(seenActor).toEqual(actorWithHidden);
  });

  test('no module in apps/web/src uses React cache or unstable_cache outside cached-actor.ts', () => {
    const root = path.resolve(process.cwd(), 'apps', 'web', 'src');
    const walk = (dir: string, out: string[] = []): string[] => {
      for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
        const full = path.join(dir, entry.name);
        if (entry.isDirectory()) walk(full, out);
        else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
      }
      return out;
    };
    const hits: string[] = [];
    for (const file of walk(root)) {
      const rel = path.relative(process.cwd(), file).replace(/\\/g, '/');
      if (rel === 'apps/web/src/lib/cached-actor.ts') continue;
      const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      const visit = (node: ts.Node) => {
        if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
          const bindings = node.importClause?.namedBindings;
          if (bindings && ts.isNamedImports(bindings)) {
            for (const element of bindings.elements) {
              const imported = element.propertyName?.text ?? element.name.text;
              if (node.moduleSpecifier.text === 'react' && imported === 'cache') hits.push(`${rel}: imports cache from 'react'`);
              if (node.moduleSpecifier.text === 'next/cache' && imported === 'unstable_cache') hits.push(`${rel}: imports unstable_cache from 'next/cache'`);
            }
          }
        }
        if (ts.isIdentifier(node) && node.text === 'unstable_cache') hits.push(`${rel}: references unstable_cache`);
        ts.forEachChild(node, visit);
      };
      visit(source);
    }
    expect(hits).toEqual([]);
  }, 60_000); // Parses every source file; slow while the whole suite runs.
});

describe('every page, with a project the account cannot reach in the database', () => {
  test('every page.tsx is opened here', () => {
    const opened = new Set(visibleAddresses().map(([template]) => template));
    expect([...pages.keys()].filter(template => !opened.has(template)), 'add these pages to `addresses` in this file').toEqual([]);
    expect(pages.size).toBeGreaterThanOrEqual(20);
  });

  test('nothing of the hidden project is in what any page renders, in its title, or in where it redirects', async () => {
    const leaks: string[] = [];
    const outcomes: Record<string, string> = {};
    for (const [template, address, params] of visibleAddresses()) {
      const page = await open(template, address, params);
      outcomes[address.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')] = page.outcome.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>');
      for (const mark of hiddenMarks) {
        if (withoutOwnReferences(page.text).toLowerCase().includes(mark.toLowerCase())) leaks.push(`${address}: shows "${mark}"`);
      }
    }
    expect(leaks).toEqual([]);
    // The pages did their work: each was shown, or sent the browser on as listed (an older address),
    // so the comparison above is of pages that ran their loaders. A listed redirect no longer given fails.
    const redirects = new AllowList(REDIRECTING_PAGES);
    const notShown = visibleAddresses().filter(([template, address]) => {
      const outcome = outcomes[address.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')]!;
      return outcome !== 'RENDERED' && !redirects.accepts(template, outcome);
    }).map(([, address]) => `${address.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')}: ${outcomes[address.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>')]}`);
    expect(notShown).toEqual([]);
    expect(redirects.unused(), 'listed as sending the browser on, but now shown').toEqual([]);
    for (const address of ['/', '/activity', '/settings', '/services/external/<id>', '/services/managed/<id>', '/secrets/external/<id>',
      '/databases/external/<id>', '/buckets/external/<id>', '/jobs/external/<id>', '/projects/<id>/environments/<id>', '/projects/<id>?tab=settings']) {
      expect(outcomes[address], address).toBe('RENDERED');
    }
  }, 240_000);

  test('the same pages do show the project to an account that reaches it, so a leak would be seen', async () => {
    await world.setHiddenReachable(true);
    try {
      const showing: string[] = [];
      for (const [template, address, params] of visibleAddresses()) {
        const page = await open(template, address, params);
        if (hiddenMarks.some(mark => withoutOwnReferences(page.text).toLowerCase().includes(mark.toLowerCase())) || page.text.includes(veiled.secret!)) showing.push(address.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/g, '<id>'));
      }
      // The lists across projects, and the Service page's stored preview and summary.
      expect(showing).toEqual(expect.arrayContaining(['/activity', '/blueprints', '/services/external/<id>', '/services/managed/<id>']));
      // And the hidden project's own pages open.
      for (const [template, address, params] of hiddenAddresses()) {
        expect((await open(template, address, params)).outcome, address).not.toBe('NOT FOUND');
      }
    } finally {
      await world.setHiddenReachable(false);
    }
  }, 240_000);

  test('a page about something in the hidden project is "not found", and a page only filtered to it opens exactly as for an id that names nothing', async () => {
    const nothing: Record<string, string> = { [world.hidden.rows.cloud_targets!]: randomUUID(), [world.hidden.rows.environments!]: randomUUID() };
    const filtered: string[] = [];
    for (const [template, address, params] of hiddenAddresses()) {
      const page = await open(template, address, params);
      for (const mark of ['veiled', world.hidden.projectId]) expect(page.text.toLowerCase(), address).not.toContain(mark);
      if (Object.keys(params).length) {
        // The id is in the path: it is the address of the page.
        expect(page.outcome, address).toBe('NOT FOUND');
        continue;
      }
      // The id only narrows what the page lists (docs/adr/0006): nothing of the project is listed,
      // and the page is, id for id, the one an id of nothing gets.
      filtered.push(address.replace(/[0-9a-f]{8}-[0-9a-f-]{27}/, '<id>'));
      let withNothing = address;
      let text = page.text;
      let outcome = page.outcome;
      for (const [hiddenId, randomId] of Object.entries(nothing)) {
        withNothing = withNothing.replaceAll(hiddenId, randomId);
        text = text.replaceAll(hiddenId, randomId);
        outcome = outcome.replaceAll(hiddenId, randomId);
      }
      expect(withNothing, address).not.toBe(address);
      const other = await open(template, withNothing, params);
      expect(outcome, address).toBe(other.outcome);
      expect(text, address).toBe(other.text);
    }
    expect(filtered.sort()).toEqual(['/activity?environmentId=<id>', '/activity?projectId=<id>', '/blueprints?projectId=<id>', '/external-resources?cloudTargetId=<id>']);
  }, 120_000);

  test('second layer: a page\'s own loaders refuse an id of the hidden project even when the address check saw another address', async () => {
    const leaks: string[] = [];
    for (const [template, address, params] of hiddenAddresses()) {
      // The address check is shown the home page; the page is still handed the hidden ids.
      const page = await open(template, address, params, '/');
      for (const mark of hiddenMarks.filter(mark => !Object.values(params).includes(mark) && !address.includes(mark))) {
        if (page.text.toLowerCase().includes(mark.toLowerCase())) leaks.push(`${address}: ${page.outcome.slice(0, 40)} shows "${mark}"`);
      }
      if (page.outcome === 'RENDERED' && Object.keys(params).length) leaks.push(`${address}: rendered`);
    }
    expect(leaks).toEqual([]);
  }, 120_000);
});

describe('the Service page reads what was stored through the reader\'s filter', () => {
  type Dependency = { nativeName: string; resolution: string; externalResourceId?: string };
  const unread = (names: Dependency[]) => names.map(({ nativeName, resolution, externalResourceId }) =>
    `${nativeName} ${resolution}${externalResourceId ? ' with id' : ''}`);
  const expectedForRestricted = () => [
    `projects/${world.hidden.projectId}/secrets/veiled-secret unread`,
    `${world.hidden.projectId}:${REGION}:veiled-database unread`,
    'projects/123456789012/secrets/by-number unread',
    `projects/${world.visible.projectId}/secrets/seen-secret resolved with id`,
  ];
  const stored = () => [
    `projects/${world.hidden.projectId}/secrets/veiled-secret resolved with id`,
    `${world.hidden.projectId}:${REGION}:veiled-database missing`,
    'projects/123456789012/secrets/by-number resolved',
    `projects/${world.visible.projectId}/secrets/seen-secret resolved with id`,
  ];

  test('a change of ownership waiting for confirmation: what Google answered about another project is not passed on', async () => {
    const address = `/services/external/${world.visible.rows.external_resources}`;
    const params = { origin: 'external', id: world.visible.rows.external_resources! };
    const page = await open('/services/[origin]/[id]', address, params);
    const change = findProp(page.tree, 'activeOwnershipChange') as { id: string; preview: { dependencies: Dependency[] } };
    expect(change.id).toBe(seen.change);
    expect(unread(change.preview.dependencies)).toEqual(expectedForRestricted());
    expect(page.text).not.toContain(veiled.secret);

    await world.setHiddenReachable(true);
    try {
      const full = findProp((await open('/services/[origin]/[id]', address, params)).tree, 'activeOwnershipChange') as typeof change;
      expect(unread(full.preview.dependencies)).toEqual(stored());
    } finally {
      await world.setHiddenReachable(false);
    }
  }, 60_000);

  test('the summary kept with a service Soldeck took over is read the same way', async () => {
    const address = `/services/managed/${seen.adopted}`;
    const params = { origin: 'managed', id: seen.adopted! };
    const page = await open('/services/[origin]/[id]', address, params);
    const adoption = findProp(page.tree, 'adoption') as { identity: { nativeName: string }; dependencies: Dependency[] };
    expect(adoption.identity.nativeName).toBe('seen-taken');
    expect(unread(adoption.dependencies)).toEqual(expectedForRestricted());
    expect(page.text).not.toContain(veiled.secret);

    await world.setHiddenReachable(true);
    try {
      const full = findProp((await open('/services/[origin]/[id]', address, params)).tree, 'adoption') as typeof adoption;
      expect(unread(full.dependencies)).toEqual(stored());
    } finally {
      await world.setHiddenReachable(false);
    }
  }, 60_000);
});
