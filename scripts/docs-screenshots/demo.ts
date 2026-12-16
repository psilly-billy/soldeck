// The demo data the screenshots show, and the steps that build it through Soldeck's own pages, in the fake
// cloud mode. Every name is made up: no real project, account or address appears.
import { createRequire } from 'node:module';
import path from 'node:path';
import { expect, type Page } from '@playwright/test';
import type pg from 'pg';
import { estimateScannedCost } from '../../packages/core/src/cost-estimate';
import { GCP_CAPABILITIES, GCP_CAPABILITY_IDS, PROJECT_VISIBLE_PERMISSION, summarizeProjectAccess } from '../../packages/core/src/gcp-permissions';
import type { ArchitectureCoverage, ArchitectureEdge, ArchitectureNode, ProjectArchitecture } from '../../packages/core/src/project-architecture';
import { upsertProjectAccess } from '../../packages/db/src/account-access';
import { DEFAULT_ORGANIZATION_ID } from '../../packages/db/src/index';
import { saveProjectArchitecture } from '../../packages/db/src/project-architecture';
import { recordStateBucket } from '../../packages/db/src/state-location';
import { ROOT_DIR } from './server';

/** The three projects on the Projects page. The first one holds everything; the last one can only be looked at. */
export const PROJECTS = [
  { id: 'demo-project', region: 'europe-west1' },
  { id: 'demo-staging', region: 'europe-west1' },
  { id: 'demo-sandbox', region: 'us-central1' },
] as const;
export const MAIN_PROJECT = PROJECTS[0].id;
export const READ_ONLY_PROJECT = PROJECTS[2].id;
/** The Google account of the fake cloud mode (packages/core/src/fakes/gcp-permissions.ts). Shown blurred. */
const FAKE_ACCOUNT = 'you@example.com';

/** Where things are, once created: filled in as the demo is built. */
export interface DemoPlaces {
  projectUrl: string;
  environmentUrl: string;
}

const LONG = { timeout: 120_000 };

/** The environment page of a project, from the Projects page. */
export async function openEnvironment(page: Page, base: string, projectId: string): Promise<string> {
  await page.goto(`${base}/`);
  await page.getByRole('link', { name: projectId, exact: true }).first().click();
  await page.waitForURL(/\/projects\/[0-9a-f-]{36}\/environments\/[0-9a-f-]{36}/, LONG);
  await expect(page.locator('main').getByRole('heading', { name: projectId }).first()).toBeVisible(LONG);
  await page.waitForLoadState('networkidle').catch(() => undefined);
  return page.url().split('?')[0];
}

/** A tab of the environment page (`?tab=resources` and so on). */
export async function openEnvironmentTab(page: Page, environmentUrl: string, tab: 'Overview' | 'Resources' | 'Deployments' | 'Activity' | 'Settings') {
  await page.goto(`${environmentUrl}?tab=${tab.toLowerCase()}`);
  const sections = page.getByRole('tablist', { name: 'Environment sections' });
  await expect(sections.getByRole('tab', { name: tab, exact: true })).toHaveAttribute('aria-selected', 'true', LONG);
  await expect(page.getByRole('tabpanel', { name: tab })).toBeVisible(LONG);
  await page.waitForLoadState('networkidle').catch(() => undefined);
}

const PROJECT_TABS = { 'Map': 'map', 'Cost & Billing': 'billing', 'Access & setup': 'access', 'APIs': 'apis', 'Settings': 'settings' } as const;

/** A tab of the project page (`/projects/<id>?tab=...`; without a tab the address opens the environment). */
export async function openProjectTab(page: Page, projectUrl: string, tab: keyof typeof PROJECT_TABS) {
  await page.goto(`${projectUrl}?tab=${PROJECT_TABS[tab]}`);
  const sections = page.getByRole('tablist', { name: 'Project sections' });
  await expect(sections.getByRole('tab', { name: tab, exact: true })).toHaveAttribute('aria-selected', 'true', LONG);
  await expect(page.getByRole('tabpanel', { name: tab })).toBeVisible(LONG);
  await page.waitForLoadState('networkidle').catch(() => undefined);
}

/** Signs in as the fake Google account, from the first screen. */
export async function signIn(page: Page) {
  await page.getByRole('button', { name: /^Continue (as|with your Google account)/ }).click();
  await expect(page.getByRole('heading', { name: 'Choose your projects' })).toBeVisible(LONG);
}

/** Adds the demo projects by their ID, as a person would on "Add projects". */
export async function addProjects(page: Page, base: string) {
  for (const project of PROJECTS) {
    await page.goto(`${base}/?add=1`);
    await page.getByLabel(/Add a project by its ID/).fill(project.id);
    await page.getByTestId('manual-region').selectOption(project.region);
    await page.getByRole('button', { name: 'Manage with Soldeck' }).click();
    await expect(page.getByTestId('add-results')).toContainText('Added.', LONG);
  }
  await page.goto(`${base}/`);
  for (const project of PROJECTS) await expect(page.getByRole('link', { name: project.id, exact: true }).first()).toBeVisible(LONG);
  // The worker checks each new project; the cards say "Connected" once it has.
  await expect(page.locator('main').getByText('Connected', { exact: true })).toHaveCount(PROJECTS.length, LONG);
}

/**
 * Waits until the environment has nothing running and nothing waiting for approval: its Activity tab
 * shows no "In progress" section and the header no "N running". Checked twice, a few seconds apart,
 * because a Blueprint's database setup starts a follow-up change of its own right after the first one.
 */
export async function waitUntilSettled(page: Page, environmentUrl: string) {
  let quiet = 0;
  for (let attempt = 0; attempt < 60 && quiet < 2; attempt++) {
    await page.goto(`${environmentUrl}?tab=activity`);
    await expect(page.getByRole('tabpanel', { name: 'Activity' })).toBeVisible(LONG);
    await page.waitForLoadState('networkidle').catch(() => undefined);
    await page.waitForTimeout(1500);
    const busy = await page.getByText('In progress', { exact: true }).count()
      + await page.getByRole('button', { name: /^\d+ running$/ }).count()
      + await page.getByRole('button', { name: 'Apply change' }).count();
    quiet = busy === 0 ? quiet + 1 : 0;
    if (quiet < 2) await page.waitForTimeout(2000);
  }
  if (quiet < 2) throw new Error(`${environmentUrl} still has work running after a few minutes.`);
}

/** Opens the change awaiting approval on the Activity tab. */
export async function openChangeAwaitingApproval(page: Page, environmentUrl: string) {
  await page.goto(`${environmentUrl}?tab=activity`);
  await expect(page.getByRole('button', { name: 'Apply change' })).toBeVisible(LONG);
  // The button works once the page has loaded its scripts.
  await page.waitForLoadState('networkidle').catch(() => undefined);
}

/** Applies the change awaiting approval and waits until it, and anything it starts, has finished. */
export async function applyChange(page: Page, environmentUrl: string) {
  await openChangeAwaitingApproval(page, environmentUrl);
  const confirmed = page.waitForResponse(response => response.request().method() === 'POST'
    && /^\/api\/changes\/[^/]+\/confirm$/.test(new URL(response.url()).pathname), LONG);
  await page.getByRole('button', { name: 'Apply change' }).click();
  const answer = await confirmed;
  if (!answer.ok()) throw new Error(`Apply change answered ${answer.status()}: ${(await answer.text()).slice(0, 300)}`);
  await waitUntilSettled(page, environmentUrl);
}

/** Opens "New resource" and one of its kinds; answers the drawer that opens. */
export async function openNewResource(page: Page, kind: 'Service' | 'Job' | 'Database' | 'Secret' | 'Bucket') {
  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.getByRole('button', { name: 'New resource' }).click();
  await page.getByRole('menuitem', { name: new RegExp(`^${kind}`) }).click();
  const drawer = page.getByRole('dialog');
  await expect(drawer).toBeVisible(LONG);
  return drawer;
}

/** Ticks "Anyone on the internet can open this service" when a form asks for it after choosing Public. */
export async function choosePublic(scope: ReturnType<Page['getByRole']>) {
  await scope.getByText('Public', { exact: true }).click();
  const confirm = scope.getByLabel(/Anyone on the internet can open/);
  if (await confirm.count()) await confirm.check();
}

/** Opens the launch form of one Blueprint from the Blueprints page. */
export async function openBlueprint(page: Page, base: string, title: string) {
  await page.goto(`${base}/blueprints`);
  await page.waitForLoadState('networkidle').catch(() => undefined);
  const card = page.getByRole('heading', { name: title, exact: true })
    .locator('xpath=ancestor::*[.//button[normalize-space()="Configure & launch"]][1]');
  await card.getByRole('button', { name: 'Configure & launch' }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet).toBeVisible(LONG);
  return sheet;
}

/** Launches a Blueprint into the main project's environment; the change then waits for approval. */
export async function launchBlueprint(page: Page, base: string, title: string, prefix: string, options: { public?: boolean } = {}) {
  const sheet = await openBlueprint(page, base, title);
  await sheet.getByLabel(/Name prefix/).fill(prefix);
  if (options.public) await choosePublic(sheet);
  await sheet.getByRole('button', { name: 'Launch blueprint' }).click();
  await page.waitForURL(/tab=activity/, LONG);
  await expect(page.getByRole('button', { name: 'Apply change' })).toBeVisible(LONG);
}

function pgModule(): typeof pg {
  const required = createRequire(path.join(ROOT_DIR, 'packages/db/package.json'))('pg') as typeof pg & { default?: typeof pg };
  return required.default ?? required;
}

async function withDatabase<T>(databaseUrl: string, run: (pool: pg.Pool) => Promise<T>): Promise<T> {
  const pool = new (pgModule().Pool)({ connectionString: databaseUrl, application_name: 'soldeck-docs-screenshots' });
  try {
    return await run(pool);
  } finally {
    await pool.end();
  }
}

/**
 * Makes the fake Google account read-only in one project: it may see every kind of resource, and read
 * costs, logs and metrics, but change nothing. Written to this run's own database, as Soldeck stores the
 * answer of Google's permission check (kept 15 minutes, so take the picture soon after).
 */
export async function makeReadOnly(databaseUrl: string, projectId: string) {
  const granted = [PROJECT_VISIBLE_PERMISSION, ...GCP_CAPABILITY_IDS.flatMap(id => GCP_CAPABILITIES[id].view)];
  await withDatabase(databaseUrl, pool => upsertProjectAccess(pool, summarizeProjectAccess(projectId, granted, FAKE_ACCOUNT)));
}

/**
 * A secret someone made by hand in the demo project before Soldeck: what a sync of a real project finds
 * besides Soldeck's own resources. Fake cloud mode's sync finds nothing, so the overview would say
 * "0 resources found in the GCP project" beside eight resources. Stored as the sync stores what it finds
 * (`persistInventory` in packages/db/src/external-resources.ts). Call it after the last sync: a sync in
 * fake mode removes it again.
 */
export const FOUND_SECRET = 'legacy-api-key';

export async function addFoundSecret(databaseUrl: string, cloudTargetId: string) {
  await withDatabase(databaseUrl, pool => pool.query(
    `INSERT INTO external_resources (organization_id, cloud_target_id, resource_type, native_name, region, status, metadata, last_synced_at)
     VALUES ($1, $2, 'secret', $3, 'global', 'active', $4, clock_timestamp())
     ON CONFLICT (organization_id, cloud_target_id, resource_type, region, native_name) DO NOTHING`,
    [DEFAULT_ORGANIZATION_ID, cloudTargetId, FOUND_SECRET,
      { createTime: '2026-03-02T09:00:00Z', replicaLocations: [], replication: 'automatic', labels: {} }]));
}

/**
 * The project's records bucket, by the name Soldeck gives it (`stateBucketNameCandidates`): in a real
 * project the first change creates it. Fake cloud mode creates none, so the environment page would say
 * "Fake cloud mode keeps no records bucket". Once it is recorded, the worker saves the records copy into
 * fake mode's in-memory bucket within a minute, and the page shows it saved, as a real install does.
 */
export async function recordRecordsBucket(databaseUrl: string, cloudTargetId: string, projectId: string) {
  await withDatabase(databaseUrl, pool => recordStateBucket(pool, DEFAULT_ORGANIZATION_ID, cloudTargetId, `${projectId}-soldeck-state`, 'project'));
}

export interface DemoArchitecture {
  projectId: string;
  region: string;
  /** Public services, with the secrets they read and the database they use. */
  services: { name: string; public: boolean; secrets?: Record<string, string>; database?: string }[];
  jobs: { name: string; secrets?: Record<string, string> }[];
  databases: string[];
  buckets: string[];
  secrets: string[];
}

/**
 * The fake cloud mode reads no project map from Google, so the map of the demo project is written here, as
 * the worker writes the map of a real project after a sync (apps/worker/src/gcp-architecture-graph.ts):
 * the same resource ids, kinds, details and link labels, stored as the project's last map.
 */
export async function storeDemoArchitecture(databaseUrl: string, cloudTargetId: string, demo: DemoArchitecture) {
  const { projectId, region } = demo;
  const discoveredAt = new Date().toISOString();
  const network = `//compute.googleapis.com/projects/${projectId}/global/networks/default`;
  const internet = `gcp-architecture://${projectId}/internet`;
  const runId = (kind: 'services' | 'jobs', name: string) => `//run.googleapis.com/projects/${projectId}/locations/${region}/${kind}/${name}`;
  const sqlId = (name: string) => `//sqladmin.googleapis.com/projects/${projectId}/instances/${name}`;
  const secretId = (name: string) => `//secretmanager.googleapis.com/projects/${projectId}/secrets/${name}`;
  const observed = (source: string) => ({ source, observedAt: discoveredAt });

  const nodes: ArchitectureNode[] = [
    { id: internet, kind: 'internet', name: 'Internet' },
    { id: network, kind: 'network', name: 'default', ...observed('compute.networks'), details: { routingMode: 'REGIONAL' } },
    ...demo.services.map(service => ({
      id: runId('services', service.name), kind: 'cloud-run', name: service.name, region, ...observed('run.services'),
      details: {
        ingress: 'INGRESS_TRAFFIC_ALL', invokerIamDisabled: service.public, endpoint: `https://${service.name}-k7q2m4xz3a-ew.a.run.app`,
        endpointAccess: 'Ingress permits internet traffic. Effective IAM access was not evaluated.',
      },
    })),
    ...demo.jobs.map(job => ({ id: runId('jobs', job.name), kind: 'cloud-run-job', name: job.name, region, ...observed('run.jobs'), details: {} })),
    ...demo.databases.map(name => ({
      id: sqlId(name), kind: 'cloud-sql', name, region, ...observed('sql.instances'),
      details: { state: 'RUNNABLE', databaseVersion: 'POSTGRES_16', activationPolicy: 'ALWAYS', ipv4Enabled: false, sslMode: 'ENCRYPTED_ONLY' },
    })),
    ...demo.buckets.map(name => ({
      id: `//storage.googleapis.com/projects/_/buckets/${name}`, kind: 'bucket', name, region, ...observed('storage.buckets'),
      details: { locationType: 'region', storageClass: 'STANDARD' },
    })),
    ...demo.secrets.map(name => ({ id: secretId(name), kind: 'secret', name, ...observed('secretmanager.secrets') })),
  ];
  const edges: ArchitectureEdge[] = [
    ...demo.services.map(service => ({ from: internet, to: runId('services', service.name), label: 'Configured Cloud Run endpoint', evidence: 'cloudRun.ingress + uri' })),
    ...[...demo.services.map(service => ({ ...service, id: runId('services', service.name) })), ...demo.jobs.map(job => ({ ...job, id: runId('jobs', job.name), database: undefined }))]
      .flatMap(workload => [
        ...Object.values(workload.secrets ?? {}).map(secret => ({
          from: workload.id, to: secretId(secret), label: 'Secret reference', evidence: 'containers[].env[].valueSource.secretKeyRef',
        })),
        ...(workload.database ? [{ from: workload.id, to: sqlId(workload.database), label: 'Cloud SQL volume', evidence: 'volumes[].cloudSqlInstance.instances' }] : []),
      ]),
    ...demo.databases.map(name => ({ from: sqlId(name), to: network, label: 'Private network configuration', evidence: 'settings.ipConfiguration.privateNetwork' })),
  ];
  // Every listing the map's summary looks at answered in full (the Cloud Run regions are read first).
  const counts: Record<string, number> = {
    'run.locations': 1, 'run.services': demo.services.length, 'run.jobs': demo.jobs.length, 'sql.instances': demo.databases.length,
    'storage.buckets': demo.buckets.length, 'secretmanager.secrets': demo.secrets.length, 'compute.networks': 1,
  };
  const coverage: ArchitectureCoverage[] = Object.entries(counts).map(([source, count]) => ({ source, status: 'complete', count }));
  const snapshot: ProjectArchitecture = { projectId, discoveredAt, nodes, edges, coverage };
  await withDatabase(databaseUrl, async pool => {
    const client = await pool.connect();
    try {
      await saveProjectArchitecture(client, DEFAULT_ORGANIZATION_ID, cloudTargetId, snapshot);
    } finally {
      client.release();
    }
  });
}

/**
 * The fake cloud mode's cost scan gives every resource a made-up amount (packages/core/src/fakes). A real
 * scan prices what Google reports with Soldeck's list prices (packages/core/src/cost-estimate.ts): a
 * database by its tier and disk, a service only for its minimum instances, and a job, bucket or secret not
 * at all. The demo's last scan is priced that way here, from the settings the demo created its resources
 * with (`metadata`, by resource name; services the demo made all have a minimum of 0 instances).
 */
export async function priceDemoCostScan(databaseUrl: string, cloudTargetId: string, metadata: Record<string, Record<string, unknown>>) {
  await withDatabase(databaseUrl, async pool => {
    const { rows: [audit] } = await pool.query<{ id: string; items: { resourceType: string; nativeName: string; region: string; estimatedMonthlyUsd?: number; notes?: string }[] }>(
      `SELECT id, items FROM cloud_audits WHERE cloud_target_id = $1 AND status = 'succeeded' ORDER BY created_at DESC LIMIT 1`, [cloudTargetId]);
    if (!audit) throw new Error('The demo project has no finished cost scan to price.');
    const items = audit.items.map(item => {
      const { estimatedMonthlyUsd: _made_up, ...rest } = item;
      const cost = estimateScannedCost({
        resourceType: item.resourceType as Parameters<typeof estimateScannedCost>[0]['resourceType'],
        region: item.region, metadata: metadata[item.nativeName] ?? { minInstances: 0 },
      });
      return cost.monthlyUsd === undefined ? rest : { ...rest, estimatedMonthlyUsd: cost.monthlyUsd };
    });
    await pool.query('UPDATE cloud_audits SET items = $2 WHERE id = $1', [audit.id, JSON.stringify(items)]);
  });
}
