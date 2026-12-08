import fs from 'node:fs';
import path from 'node:path';
import { beforeEach, describe, expect, test, vi } from 'vitest';
import type { ActorContext } from '../packages/core/src/actor';
import { cacheForActor, deserializeActorKey, serializeActorKey } from '@/lib/cached-actor';

const HIDDEN_TARGET = '11111111-1111-4111-8111-111111111111';
const SECOND_HIDDEN = '22222222-2222-4222-8222-222222222222';
const RESOURCE_ID = '33333333-3333-4333-8333-333333333333';
const ORG_ID = '00000000-0000-4000-8000-000000000001';

const actorWithHidden: ActorContext = {
  organizationId: ORG_ID,
  actor: 'alice@example.com',
  googleEmail: 'alice@example.com',
  hiddenCloudTargetIds: [HIDDEN_TARGET],
};

const capturedActors: Record<string, ActorContext[]> = {
  buckets: [],
  jobs: [],
  cloudTargets: [],
  applications: [],
  resourceWorkspace: [],
};
const capturedServiceQueries: Array<{ sql: string; values: unknown[] }> = [];

vi.mock('@/server-auth', () => ({
  resolvePageAuth: vi.fn(async () => ({ status: 'authenticated' as const, actor: actorWithHidden })),
}));

vi.mock('@/lib/sensitive-server', () => ({
  readServerSensitivePreferences: vi.fn(async () => ({ hideProjectIds: false })),
}));

vi.mock('@/runtime', () => ({
  getBucketsRuntime: vi.fn(async (actor: ActorContext) => {
    capturedActors.buckets.push(actor);
    return {
      detail: async () => ({
        bucketName: 'visible-bucket',
        environment: null,
        target: { id: '44444444-4444-4444-8444-444444444444', projectId: 'example-visible-0001' },
      }),
    };
  }),
  getJobsRuntime: vi.fn(async (actor: ActorContext) => {
    capturedActors.jobs.push(actor);
    return {
      detail: async () => ({
        jobName: 'visible-job',
        environment: null,
        target: { id: '44444444-4444-4444-8444-444444444444', projectId: 'example-visible-0001' },
      }),
    };
  }),
  getCloudTargets: vi.fn(async (actor: ActorContext) => {
    capturedActors.cloudTargets.push(actor);
    return {
      list: async () => [
        { id: HIDDEN_TARGET, projectId: 'example-hidden-0001', displayName: 'Hidden' },
      ].filter(target => !(actor.hiddenCloudTargetIds ?? []).includes(target.id)),
    };
  }),
  getApplicationsRuntime: vi.fn(async (actor: ActorContext) => {
    capturedActors.applications.push(actor);
    return {
      findDefaultProjectEnvironment: async () => null,
      getEnvironmentOverview: async () => ({
        environment: { id: RESOURCE_ID, name: 'dev' },
        cloudTarget: { id: HIDDEN_TARGET, projectId: 'example-hidden-0001', disconnectedAt: null },
      }),
    };
  }),
  getRuntime: vi.fn(async () => ({
    pool: {
      query: async (sql: string, values: unknown[]) => {
        capturedServiceQueries.push({ sql, values });
        return { rows: [] };
      },
    },
  })),
}));

vi.mock('@/components/resource-detail/load-resource-workspace', () => ({
  loadResourceWorkspace: vi.fn(async (actor: ActorContext) => {
    capturedActors.resourceWorkspace.push(actor);
    return { status: 'not_found' as const };
  }),
}));

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

beforeEach(() => {
  for (const key of Object.keys(capturedActors)) capturedActors[key].length = 0;
  capturedServiceQueries.length = 0;
});

describe('cached-actor helper', () => {
  test('round-trips ActorContext including hiddenCloudTargetIds and normalizes cache key', () => {
    const key1 = serializeActorKey({ ...actorWithHidden, hiddenCloudTargetIds: [SECOND_HIDDEN, HIDDEN_TARGET, SECOND_HIDDEN] });
    const key2 = serializeActorKey({ ...actorWithHidden, hiddenCloudTargetIds: [HIDDEN_TARGET, SECOND_HIDDEN] });
    const keyNone = serializeActorKey({ organizationId: ORG_ID, actor: 'alice@example.com', googleEmail: 'alice@example.com' });

    expect(key1).toBe(key2);
    expect(key1).not.toBe(keyNone);
    expect(deserializeActorKey(key1)).toEqual({
      organizationId: ORG_ID,
      actor: 'alice@example.com',
      googleEmail: 'alice@example.com',
      hiddenCloudTargetIds: [HIDDEN_TARGET, SECOND_HIDDEN],
    });
    expect(deserializeActorKey(keyNone)).toEqual({
      organizationId: ORG_ID,
      actor: 'alice@example.com',
      googleEmail: 'alice@example.com',
    });
  });

  test('cacheForActor passes full actor with hiddenCloudTargetIds into the loader', () => {
    let seen: ActorContext | null = null;
    const load = cacheForActor((actor: ActorContext, id: string) => {
      seen = actor;
      return id;
    });
    expect(load(actorWithHidden, RESOURCE_ID)).toBe(RESOURCE_ID);
    expect(seen).toEqual(actorWithHidden);
  });
});

describe('page loaders preserve hiddenCloudTargetIds', () => {
  test('buckets detail loader forwards hiddenCloudTargetIds', async () => {
    const bucketPage = await import('@/app/buckets/[origin]/[id]/page');
    await bucketPage.generateMetadata({ params: Promise.resolve({ origin: 'external', id: RESOURCE_ID }) });
    expect(capturedActors.buckets.at(-1)?.hiddenCloudTargetIds).toEqual([HIDDEN_TARGET]);
  }, 15_000);

  test('jobs detail loader forwards hiddenCloudTargetIds', async () => {
    const jobPage = await import('@/app/jobs/[origin]/[id]/page');
    await jobPage.generateMetadata({ params: Promise.resolve({ origin: 'external', id: RESOURCE_ID }) });
    expect(capturedActors.jobs.at(-1)?.hiddenCloudTargetIds).toEqual([HIDDEN_TARGET]);
  }, 15_000);

  test('databases and secrets detail loaders forward hiddenCloudTargetIds', async () => {
    const dbPage = await import('@/app/databases/[origin]/[id]/page');
    await dbPage.generateMetadata({ params: Promise.resolve({ origin: 'external', id: RESOURCE_ID }) });
    expect(capturedActors.resourceWorkspace.at(-1)?.hiddenCloudTargetIds).toEqual([HIDDEN_TARGET]);

    const secretPage = await import('@/app/secrets/[origin]/[id]/page');
    await secretPage.generateMetadata({ params: Promise.resolve({ origin: 'external', id: RESOURCE_ID }) });
    expect(capturedActors.resourceWorkspace.at(-1)?.hiddenCloudTargetIds).toEqual([HIDDEN_TARGET]);
  }, 15_000);

  test('project and workspace page loaders forward hiddenCloudTargetIds and hide hidden environments', async () => {
    const projectPage = await import('@/app/projects/[id]/page');
    const projectMeta = await projectPage.generateMetadata({ params: Promise.resolve({ id: HIDDEN_TARGET }) });
    expect(capturedActors.cloudTargets.at(-1)?.hiddenCloudTargetIds).toEqual([HIDDEN_TARGET]);
    expect(projectMeta.title).toEqual({ absolute: 'Soldeck' });

    const workspacePage = await import('@/app/projects/workspace-page');
    const foundHiddenEnv = await workspacePage.findEnvironment(actorWithHidden, RESOURCE_ID);
    expect(capturedActors.applications.at(-1)?.hiddenCloudTargetIds).toEqual([HIDDEN_TARGET]);
    expect(foundHiddenEnv).toBeNull();
  }, 15_000);

  test('service detail SQL loaders filter out hiddenCloudTargetIds', async () => {
    const servicePage = await import('@/app/services/[origin]/[id]/page');
    await servicePage.generateMetadata({ params: Promise.resolve({ origin: 'managed', id: RESOURCE_ID }) });
    await servicePage.generateMetadata({ params: Promise.resolve({ origin: 'external', id: RESOURCE_ID }) });
    expect(capturedServiceQueries).toHaveLength(2);
    for (const query of capturedServiceQueries) {
      expect(query.sql).toMatch(/NOT \(\w+\.cloud_target_id = ANY\(\$3::uuid\[\]\)\)/);
      expect(query.values[2]).toEqual([HIDDEN_TARGET]);
    }
  }, 15_000);

  test('no page or component under apps/web/src/{app,components} uses raw cache() or rebuilds ActorContext without hiddenCloudTargetIds', () => {
    const root = path.resolve(process.cwd(), 'apps', 'web', 'src');
    const files = [
      ...walkTsFiles(path.join(root, 'app')),
      ...walkTsFiles(path.join(root, 'components')),
    ];
    const rawCacheHits: string[] = [];
    const actorRebuildHits: string[] = [];

    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(process.cwd(), file).replace(/\\/g, '/');
      if (/\bcache\s*\(/.test(content)) {
        rawCacheHits.push(rel);
      }
      if (/:\s*ActorContext\s*=\s*\{[\s\S]*?\}/.test(content)) {
        const matches = content.match(/:\s*ActorContext\s*=\s*\{[\s\S]*?\}/g) ?? [];
        for (const snippet of matches) {
          if (!snippet.includes('hiddenCloudTargetIds')) {
            actorRebuildHits.push(rel);
          }
        }
      }
    }

    expect(rawCacheHits).toEqual([]);
    expect(actorRebuildHits).toEqual([]);
  });
});
