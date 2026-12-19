// The screenshots, in the order they are taken. Each one names the documentation page it belongs to.
// The demo is built as it goes: projects, a service from the New Service form, two Blueprints, an
// image deploy, a sync and a cost scan. Pages that need a state of their own (a read-only project,
// automatic backups) get it from this run's own database or folder, never from yours.
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { expect, type BrowserContext, type Page } from '@playwright/test';
import { accessLinkUrl, createAccessLinkTicket } from '../../packages/core/src/local-access-key';
import { DATABASE_SCHEMA_VERSION } from '../../packages/db/src/schema-version';
import { readBackupStatus } from '../soldeck/backup-files';
import { backupFileName } from '../soldeck/backup-commands';
import type { InstallInfo } from '../soldeck/install-kind';
import { releasePageUrl, statusFrom, type UpdateCheckCache, type UpdateState, type UpdateStatus } from '../soldeck/update-check';
import { MAINTENANCE_PAGE_HTML } from '../soldeck/updater/maintenance-page.mjs';
import {
  addFoundSecret, addProjects, applyChange, FOUND_SECRET, launchBlueprint, MAIN_PROJECT, makeReadOnly, priceDemoCostScan, recordRecordsBucket,
  storeDemoArchitecture, openChangeAwaitingApproval, openEnvironment, openEnvironmentTab, openProjectTab, READ_ONLY_PROJECT,
  signIn, waitUntilSettled,
} from './demo';
import type { Screenshots } from './images';
import { ROOT_DIR, type ShotServerSettings } from './server';

const LONG = { timeout: 120_000 };

/** Pictures taken from the main demo (three projects, services, blueprints, cost scan). */
export const MAIN_PICTURES = [
  'link-browser', 'sign-in', 'projects', 'change-awaiting-approval', 'blueprint-setup', 'blueprints', 'deploy',
  'image-tag-digest', 'image-ghcr', 'map', 'cost', 'access', 'warning-owner', 'apis', 'overview', 'resources', 'secret', 'database',
  'database-delete', 'activity', 'privacy', 'update-settings', 'update-notice', 'system-health', 'access-read-only',
  'update-maintenance', 'update-rolled-back',
];

/**
 * Pictures taken from a separate Soldeck with `SOLDECK_FAKE_NEW_ACCOUNT=true` (no projects, no billing
 * at first, and the first API turned on refused for the Terms of Service), so the creation attempts
 * never appear in the main demo's Activity or Projects pages.
 */
export const NEW_ACCOUNT_PICTURES = [
  'first-time-setup', 'first-time-setup-billing', 'first-time-setup-summary', 'first-time-setup-terms', 'first-time-setup-ready',
];

/** Every picture, in the order they are taken (the names `--only` accepts). */
export const PICTURES = [...MAIN_PICTURES, ...NEW_ACCOUNT_PICTURES];

/** The made-up versions shown in the update screenshots (no real GitHub lookup). */
const DEMO_CURRENT_VERSION = '0.1.0-alpha.2';
const DEMO_NEXT_VERSION = '0.1.0-alpha.3';
const DEMO_RELEASE_PUBLISHED_AT = '2026-12-16T10:00:00.000Z';
const DEMO_RELEASE_NOTES = [
  '### What changed',
  '- Clearer progress messages during in-app updates.',
  '- Faster startup checks when the local database is already running.',
  '- Bug fixes for cost estimates and service logs.',
].join('\n');

/** The port a default install listens on: the address the "Link this browser" page shows as an example. */
const DEFAULT_ADDRESS = 'http://127.0.0.1:3000';

/**
 * The request ids the Blueprint launch form makes up (crypto.randomUUID), replaced by fixed ones in the
 * order they appear, so the bucket name of a launch, which ends in characters taken from its id, is the
 * same on every run (`reports-data-…`).
 */
const FIXED_REQUEST_IDS = ['7d3f2a10-5c4b-4e8a-9f61-0a1b2c3d4e01', '7d3f2a10-5c4b-4e8a-9f61-0a1b2c3d4e02', '7d3f2a10-5c4b-4e8a-9f61-0a1b2c3d4e03'];

/**
 * The backups line of System health as it reads two hours after the day's backup: fixed, so the picture is
 * too. In local time, as backup file names are.
 */
const BACKUP_TAKEN_AT = new Date(2026, 11, 16, 3, 14, 7);
const BACKUP_SHOWN_AT = new Date(2026, 11, 16, 5, 20, 0);
/** Where a failed run leaves a picture of the page it stopped on (.local/ is kept out of git). */
export const FAILURE_PICTURE = path.join(ROOT_DIR, '.local', 'docs-screenshots-failure.png');

export interface ScenarioInput {
  newContext: () => Promise<BrowserContext>;
  settings: ShotServerSettings;
  shots: Screenshots;
}

export async function runScenario({ newContext, settings, shots }: ScenarioInput): Promise<void> {
  const base = settings.baseUrl;

  // A browser that was never linked: Soldeck asks to link it first (docs/signing-in.md).
  {
    const context = await newContext();
    const page = await context.newPage();
    await page.goto(`${base}/`);
    await expect(page.getByRole('heading', { name: 'Link this browser to Soldeck' })).toBeVisible(LONG);
    await expect(page.getByRole('button', { name: 'Link this browser' })).toBeVisible();
    // The example address in the field names this run's port; a default install shows port 3000.
    await page.locator('input[name="link"]').evaluate((input, address) => {
      const field = input as HTMLInputElement;
      field.placeholder = field.placeholder.replace(/^https?:\/\/[^/]+/, address);
    }, DEFAULT_ADDRESS);
    await shots.take(page, 'link-browser', { element: page.locator('main'), padding: 24 });
    await context.close();
  }

  const context = await newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  try {
    await buildAndShoot(page, settings, shots);
  } catch (error) {
    fs.mkdirSync(path.dirname(FAILURE_PICTURE), { recursive: true });
    await page.screenshot({ path: FAILURE_PICTURE }).catch(() => undefined);
    const text = await page.locator('body').innerText().catch(() => '');
    fs.writeFileSync(FAILURE_PICTURE.replace(/\.png$/, '.txt'), text);
    console.error(`Stopped on ${page.url()}`);
    throw error;
  } finally {
    await context.close();
  }

  // The maintenance page shown while an update installs, and when a failed update rolls back (docs/upgrading.md).
  await shootMaintenancePages(newContext, base, shots);
}

/**
 * The "Set up Google Cloud for me" flow for a brand-new Google Cloud account (docs/getting-started.md,
 * docs/projects.md). Runs against its own Soldeck started with `SOLDECK_FAKE_NEW_ACCOUNT=true`.
 */
export async function runNewAccountScenario({ newContext, settings, shots }: ScenarioInput): Promise<void> {
  const base = settings.baseUrl;
  const context = await newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  try {
    await page.goto(accessLinkUrl(base, createAccessLinkTicket(settings.accessDir).ticket));
    await expect(page.getByRole('heading', { name: 'Sign in with Google' })).toBeVisible(LONG);
    await signIn(page);

    // 1. The start page with no projects: the "New to Google Cloud?" panel and its button.
    await expect(page.getByTestId('first-time-setup')).toBeVisible(LONG);
    await expect(page.getByRole('button', { name: 'Set up Google Cloud for me' })).toBeVisible();
    await shots.take(page, 'first-time-setup');

    // Fix the 6-digit project ID suffix (`my-first-project-482917`) so the summary picture does not change on every run.
    await page.evaluate(() => {
      const digits = [0.4, 0.8, 0.2, 0.9, 0.1, 0.7];
      let index = 0;
      Math.random = () => digits[index++ % digits.length]!;
    });

    // 2. Click the button: no billing account yet ("Set up billing first"), captured before the fake account appears at 20 s.
    await page.getByRole('button', { name: 'Set up Google Cloud for me' }).click();
    const dialog = page.getByTestId('setup-dialog');
    await expect(dialog.getByRole('heading', { name: 'Set up billing first' })).toBeVisible(LONG);
    await expect(dialog.getByTestId('billing-wait')).toBeVisible();
    await shots.take(page, 'first-time-setup-billing');

    // 3. After ~20 s the fake billing account appears and the setup moves on to the summary by itself.
    await expect(dialog.getByRole('heading', { name: 'Ready to create your project' })).toBeVisible({ timeout: 45_000 });
    await expect(dialog.getByText(/Soldeck found your billing account/)).toBeVisible();
    await expect(dialog.getByTestId('setup-summary')).toBeVisible();
    await shots.take(page, 'first-time-setup-summary');

    // 4. "Create my project": the project is created, then the fake refuses the first API with Google's Terms of Service error.
    await dialog.getByRole('button', { name: 'Create my project' }).click();
    await expect(dialog.getByRole('heading', { name: "Accept Google Cloud's terms" })).toBeVisible(LONG);
    await expect(dialog.getByTestId('terms-text')).toBeVisible();
    await shots.take(page, 'first-time-setup-terms');

    // 5. Confirm the flow finishes: "I've accepted them, continue" turns the APIs on and opens the project.
    await dialog.getByRole('button', { name: "I've accepted them, continue" }).click();
    await page.waitForURL(/\/projects\/[0-9a-f-]{36}\/environments\/[0-9a-f-]{36}/, LONG);

    // 6. Without billing: "Your project is ready" lists the APIs turned on and the ones waiting for billing.
    await page.goto(`${base}/?add=1`);
    await expect(page.getByRole('button', { name: 'Guided setup' })).toBeVisible(LONG);
    await page.getByRole('button', { name: 'Guided setup' }).click();
    await expect(dialog.getByRole('heading', { name: 'Ready to create your project' })).toBeVisible(LONG);
    await dialog.getByRole('button', { name: 'Create it without billing' }).click();
    await dialog.getByRole('button', { name: 'Create my project' }).click();
    await expect(dialog.getByRole('heading', { name: 'Your project is ready' })).toBeVisible(LONG);
    await expect(dialog.getByTestId('setup-billing-wait')).toBeVisible();
    await shots.take(page, 'first-time-setup-ready');
  } catch (error) {
    fs.mkdirSync(path.dirname(FAILURE_PICTURE), { recursive: true });
    await page.screenshot({ path: FAILURE_PICTURE }).catch(() => undefined);
    const text = await page.locator('body').innerText().catch(() => '');
    fs.writeFileSync(FAILURE_PICTURE.replace(/\.png$/, '.txt'), text);
    console.error(`Stopped on ${page.url()}`);
    throw error;
  } finally {
    await context.close();
  }
}

async function buildAndShoot(page: Page, settings: ShotServerSettings, shots: Screenshots) {
  const base = settings.baseUrl;

  // The one-time link, then the first screen.
  await page.goto(accessLinkUrl(base, createAccessLinkTicket(settings.accessDir).ticket));
  await expect(page.getByRole('heading', { name: 'Sign in with Google' })).toBeVisible(LONG);
  await shots.take(page, 'sign-in');
  await signIn(page);
  await addProjects(page, base);
  // One project where the account can only look (written again before access-read-only: it is kept 15 minutes).
  await makeReadOnly(settings.databaseUrl, READ_ONLY_PROJECT);
  await page.reload();
  await page.waitForLoadState('networkidle');
  await shots.take(page, 'projects');

  const environmentUrl = await openEnvironment(page, base, MAIN_PROJECT);
  const projectUrl = environmentUrl.replace(/\/environments\/.*$/, '');
  /** The project's id in Soldeck (its address is /projects/<id>). */
  const cloudTargetId = projectUrl.split('/').pop() ?? '';
  // The project's records bucket, as the first change of a real project makes it (see recordRecordsBucket).
  await recordRecordsBucket(settings.databaseUrl, cloudTargetId, MAIN_PROJECT);

  // Fixed request ids for the Blueprint launches (FIXED_REQUEST_IDS).
  const requestIds = new Map<string, string>();
  await page.route(/\/api\/environments\/[^/]+\/blueprints(\/preview)?$/, async route => {
    const body = route.request().postDataJSON() as Record<string, unknown> | null;
    if (route.request().method() !== 'POST' || !body || typeof body.requestId !== 'string') return route.continue();
    if (!requestIds.has(body.requestId)) {
      const fixed = FIXED_REQUEST_IDS[requestIds.size];
      if (!fixed) throw new Error('More Blueprint launch forms than FIXED_REQUEST_IDS has ids.');
      requestIds.set(body.requestId, fixed);
    }
    return route.continue({ postData: JSON.stringify({ ...body, requestId: requestIds.get(body.requestId) }) });
  });

  // A first service, from the Deploy page (the only way to make one by hand).
  {
    await page.goto(`${environmentUrl}/deploy`);
    await page.waitForLoadState('networkidle').catch(() => undefined);
    await page.getByText('Container image', { exact: true }).click();
    await page.getByLabel(/Image to deploy/).first().fill('nginx:1.27');
    await expect(page.getByText(/Will run:/)).toBeVisible(LONG);
    await page.getByLabel(/Service name/).first().fill('orders-api');
    const started = page.waitForResponse(response => response.request().method() === 'POST' && response.ok(), LONG);
    await page.locator('main').getByRole('button', { name: 'Deploy', exact: true }).click();
    await started;
    await applyChange(page, environmentUrl);
    await waitUntilSettled(page, environmentUrl);
  }

  // "Web app with PostgreSQL": the change preview waits for approval, and the database setup waits for the launch.
  await launchBlueprint(page, base, 'Web app with PostgreSQL', 'shop', { public: true });
  await openChangeAwaitingApproval(page, environmentUrl);
  {
    // The whole "In progress" entry: its title, steps, preview of changes, and the two buttons.
    const entry = page.getByRole('button', { name: 'Apply change' })
      .locator('xpath=ancestor::*[.//*[contains(normalize-space(), "Structural change")]][1]');
    await shots.take(page, 'change-awaiting-approval', { element: entry, padding: 12 });
  }
  await openEnvironmentTab(page, environmentUrl, 'Resources');
  {
    // The top of the Resources tab: the setup note, then the new resources waiting for the launch.
    await expect(page.getByText(/^Database setup waits for the launch/).first()).toBeVisible(LONG);
    await shots.take(page, 'blueprint-setup', { element: page.getByRole('tabpanel', { name: 'Resources' }), padding: 12, maxHeight: 620 });
  }
  await applyChange(page, environmentUrl);

  // "Scheduled ETL": a job, a bucket and a secret.
  await launchBlueprint(page, base, 'Scheduled ETL', 'reports');
  await applyChange(page, environmentUrl);

  // The Blueprints page.
  await page.goto(`${base}/blueprints`);
  await expect(page.getByRole('heading', { name: 'Blueprints' }).first()).toBeVisible(LONG);
  await shots.take(page, 'blueprints');

  // Deploy a public image by tag: the field shows the digest it pins (docs/services.md, Choosing the image).
  await page.goto(`${environmentUrl}/deploy`);
  await page.waitForLoadState('networkidle').catch(() => undefined);
  await page.getByText('Container image', { exact: true }).click();
  const imageField = page.getByLabel(/Image to deploy/).first();
  await imageField.fill('nginx:1.27');
  await expect(page.getByText(/Will run:/)).toBeVisible(LONG);
  await page.getByRole('radio', { name: /shop-web/ }).check();
  await page.mouse.move(0, 0);
  await shots.take(page, 'deploy', { top: true });
  {
    const imageCard = page.getByText('Image to deploy', { exact: true }).locator('xpath=ancestor::*[.//*[starts-with(normalize-space(), "Tags")]][1]');
    await shots.take(page, 'image-tag-digest', { element: imageCard });
  }
  // A ghcr.io image: the field says it is pulled through a repository in the project.
  await imageField.fill('ghcr.io/stefanprodan/podinfo:6.7.1');
  await expect(page.getByText(/Will run:/)).toBeVisible(LONG);
  {
    const imageCard = page.getByText('Image to deploy', { exact: true }).locator('xpath=ancestor::*[.//*[starts-with(normalize-space(), "Tags")]][1]');
    await shots.take(page, 'image-ghcr', { element: imageCard });
  }
  await imageField.fill('nginx:1.27');
  await expect(page.getByText(/Will run:/)).toBeVisible(LONG);
  await page.locator('main').getByRole('button', { name: 'Deploy', exact: true }).click();
  await expect(page.getByText('Deployed', { exact: true })).toBeVisible(LONG);
  await waitUntilSettled(page, environmentUrl);

  // Sync, so the overview has a "Last synced" time, then the project map (see storeDemoArchitecture).
  await openProjectTab(page, projectUrl, 'Map');
  const syncDone = page.waitForResponse(response => response.request().method() === 'POST'
    && /\/discover$/.test(new URL(response.url()).pathname), LONG);
  await page.locator('main').getByRole('button', { name: 'Sync', exact: true }).first().click();
  await syncDone;
  await waitUntilSettled(page, environmentUrl);
  await openEnvironmentTab(page, environmentUrl, 'Resources');
  const bucket = (await page.getByRole('tabpanel', { name: 'Resources' }).getByRole('link', { name: /^reports-data-/ }).first().textContent())?.trim();
  if (!bucket) throw new Error('The bucket of "Scheduled ETL" is not on the Resources tab.');
  // What a sync of a real project finds besides Soldeck's own resources (see addFoundSecret).
  await addFoundSecret(settings.databaseUrl, cloudTargetId);
  await storeDemoArchitecture(settings.databaseUrl, cloudTargetId, {
    projectId: MAIN_PROJECT, region: 'europe-west1',
    services: [
      { name: 'shop-web', public: true, secrets: { DATABASE_URL: 'shop-database-url', SHOP_CONFIG: 'shop-config' }, database: 'shop-db' },
      { name: 'orders-api', public: false },
    ],
    jobs: [{ name: 'reports-etl', secrets: { REPORTS_CONFIG: 'reports-config' } }],
    databases: ['shop-db'],
    buckets: [bucket],
    secrets: ['shop-config', 'shop-database-url', 'reports-config', FOUND_SECRET],
  });
  // Taller than the other pictures, so the whole map fits, including the Private network box at the bottom.
  await page.setViewportSize({ width: 1440, height: 1520 });
  await openProjectTab(page, projectUrl, 'Map');
  await expect(page.getByText('No architecture snapshot yet')).toHaveCount(0, LONG);
  await expect(page.getByText('Loading project topology')).toHaveCount(0, LONG);
  await expect(page.getByText('shop-web', { exact: true }).first()).toBeVisible(LONG);
  await shots.take(page, 'map');
  await page.setViewportSize({ width: 1440, height: 900 });

  // Cost & Billing: one cost scan.
  await openProjectTab(page, projectUrl, 'Cost & Billing');
  await page.getByRole('button', { name: 'Run cost scan' }).click();
  await expect(page.getByRole('tabpanel', { name: 'Cost & Billing' }).getByText(/~\$\d+/).first()).toBeVisible(LONG);
  await priceDemoCostScan(settings.databaseUrl, cloudTargetId, { 'shop-db': { tier: 'db-f1-micro', diskSizeGb: 10, availabilityType: 'ZONAL' } });
  await page.reload();
  await expect(page.getByRole('tabpanel', { name: 'Cost & Billing' }).getByText(/~\$\d+/).first()).toBeVisible(LONG);
  await shots.take(page, 'cost');

  // Access & setup, and the warning before granting Owner.
  await openProjectTab(page, projectUrl, 'Access & setup');
  await expect(page.getByText('Checking what your Google account can do')).toHaveCount(0, LONG);
  await expect(page.getByText('Loading project access')).toHaveCount(0, LONG);
  await shots.take(page, 'access');
  await page.getByRole('button', { name: 'Add member' }).click();
  {
    const dialog = page.getByRole('dialog');
    await expect(dialog).toBeVisible(LONG);
    await dialog.getByLabel('Member email').fill('alex@example.com');
    await dialog.getByRole('radio', { name: /Basic role: Owner/ }).check();
    await dialog.getByRole('button', { name: 'Add member' }).click();
    await expect(page.getByRole('heading', { name: 'Are you sure?' })).toBeVisible(LONG);
    await page.mouse.move(0, 0);
    await shots.take(page, 'warning-owner');
    // Nothing is granted: both dialogs are closed with Cancel.
    await page.getByRole('dialog').filter({ hasText: 'Are you sure?' }).getByRole('button', { name: 'Cancel' }).click();
    await expect(page.getByRole('heading', { name: 'Are you sure?' })).toHaveCount(0);
    if (await page.getByRole('dialog').count()) await page.getByRole('dialog').getByRole('button', { name: 'Cancel' }).click();
  }

  // The APIs tab.
  await openProjectTab(page, projectUrl, 'APIs');
  await expect(page.getByText('Loading enabled APIs…')).toHaveCount(0, LONG);
  await shots.take(page, 'apis');

  // The environment: overview, resources, then the pages of single resources.
  await waitForRecordsCopy(page, environmentUrl);
  await openEnvironmentTab(page, environmentUrl, 'Overview');
  await expect(page.getByText('Loading the cost estimate')).toHaveCount(0, LONG);
  await expect(page.getByRole('tabpanel', { name: 'Overview' }).getByText(/~\$\d+/).first()).toBeVisible(LONG);
  await shots.take(page, 'overview');
  await openEnvironmentTab(page, environmentUrl, 'Resources');
  await expect(page.getByRole('tabpanel', { name: 'Resources' }).getByRole('link', { name: 'shop-web', exact: true })).toBeVisible(LONG);
  await shots.take(page, 'resources');

  const resourceHref = async (name: string) => {
    const href = await page.getByRole('tabpanel', { name: 'Resources' }).getByRole('link', { name, exact: true }).first().getAttribute('href');
    if (!href) throw new Error(`No link to ${name} on the Resources tab.`);
    return new URL(href, base).href;
  };
  const databaseUrl = await resourceHref('shop-db');
  const secretUrl = await resourceHref('shop-database-url');

  await page.goto(secretUrl);
  await expect(page.locator('main').getByRole('heading', { name: 'shop-database-url' }).first()).toBeVisible(LONG);
  await shots.take(page, 'secret');

  // Fake cloud mode reports point-in-time recovery off for every database. The demo's database was created
  // with it on (the default, docs/databases.md), and Google would report it on: the answer says so.
  await page.route(/\/api\/databases\/[^/]+\/details(\?|$)/, async route => {
    const response = await route.fetch();
    const details = await response.json() as Record<string, unknown>;
    if (!('pointInTimeRecovery' in details)) throw new Error('The database details no longer have pointInTimeRecovery: update scenario.ts.');
    await route.fulfill({ response, json: { ...details, pointInTimeRecovery: true } });
  });
  await page.goto(databaseUrl);
  await expect(page.locator('main').getByRole('heading', { name: 'shop-db' }).first()).toBeVisible(LONG);
  await expect(page.getByText('Bound workloads')).toBeVisible(LONG);
  await expect(page.locator('dt', { hasText: 'Point-in-time recovery' }).locator('..').locator('dd')).toHaveText('Enabled', LONG);
  await shots.take(page, 'database');
  await page.locator('main').getByRole('tab', { name: 'Settings' }).click();
  await page.getByRole('button', { name: /^Delete database/ }).click();
  {
    const dialog = page.getByRole('dialog').or(page.getByRole('alertdialog')).first();
    await expect(dialog.getByText('Keep a final backup (recommended)')).toBeVisible(LONG);
    await shots.take(page, 'database-delete');
    await dialog.getByRole('button', { name: 'Cancel' }).click();
  }

  // Activity across every project.
  await page.goto(`${base}/activity`);
  await expect(page.locator('main').getByRole('heading', { name: /Activity/ }).first()).toBeVisible(LONG);
  await page.waitForLoadState('networkidle');
  await shots.take(page, 'activity');

  // Settings, with Privacy on screen.
  await page.goto(`${base}/settings`);
  await expect(page.getByText('Privacy on screen').first()).toBeVisible(LONG);
  await shots.take(page, 'privacy');

  // Settings -> Updates, and the sidebar update notice, with a made-up newer release (docs/upgrading.md, docs/settings.md).
  await page.route('**/api/update/status', route => route.fulfill({ json: demoUpdateStatus() }));
  await page.goto(`${base}/settings#updates`);
  // The page is already on Settings, so going to "#updates" loads nothing: read the page again, or it
  // keeps the real answer it fetched before the made-up one was put in place.
  await page.reload();
  const updatesSection = page.locator('section#updates');
  await expect(updatesSection.getByText('Update available', { exact: true })).toBeVisible(LONG);
  await expect(updatesSection.getByRole('button', { name: `Update to ${DEMO_NEXT_VERSION}` })).toBeEnabled(LONG);
  await expect(updatesSection.getByTestId('release-notes')).toBeVisible(LONG);
  await shots.take(page, 'update-settings', { element: updatesSection, padding: 20 });

  await page.goto(`${base}/`);
  await expect(page.getByTestId('update-notice')).toContainText(`Update available: ${DEMO_NEXT_VERSION}`, LONG);
  await expect(page.locator('main').getByText('Connected', { exact: true }).first()).toBeVisible(LONG);
  await shots.take(page, 'update-notice');
  await page.unroute('**/api/update/status');

  // System health, with the backups line as it reads once Soldeck has taken its daily backup.
  await page.route('**/api/backup-status', route => route.fulfill({ json: demoBackupStatus() }));
  await page.goto(`${base}/status`);
  await expect(page.getByText("Backups of Soldeck's database")).toBeVisible(LONG);
  await expect(page.getByText('Automatic backups off')).toHaveCount(0);
  await shots.take(page, 'system-health');
  await page.unroute('**/api/backup-status');

  // A project where the account can only look (written again: the first one may be older than 15 minutes).
  await makeReadOnly(settings.databaseUrl, READ_ONLY_PROJECT);
  const readOnlyUrl = await openEnvironment(page, base, READ_ONLY_PROJECT);
  await expect(page.getByText('Your Google account can only view this project')).toBeVisible(LONG);
  // The levels per capability are on the project's Access & setup page; the Overview only says it once.
  await openProjectTab(page, readOnlyUrl.replace(/\/environments\/.*$/, ''), 'Access & setup');
  const missing = page.getByText("What's missing", { exact: true }).first();
  if (await missing.count()) await missing.click();
  await shots.take(page, 'access-read-only');
}

/**
 * What the backups line answers two hours after the day's backup, worked out by Soldeck's own code
 * (scripts/soldeck/backup-files.ts) from a backups folder of this run's own. The database is called
 * `soldeck` there, as in an ordinary install.
 */
function demoBackupStatus() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'soldeck-docs-backups-'));
  try {
    fs.writeFileSync(path.join(dir, backupFileName('soldeck', BACKUP_TAKEN_AT, { kind: 'daily' })), Buffer.alloc(4 * 1024 * 1024, 1));
    return readBackupStatus({
      rootDir: dir, dir, now: BACKUP_SHOWN_AT,
      env: { DATABASE_URL: 'postgresql://soldeck:password@127.0.0.1:5439/soldeck' },
    });
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * What the update check answers when a newer release exists on the official repository, worked out by
 * Soldeck's own `statusFrom` (scripts/soldeck/update-check.ts) without contacting GitHub.
 */
function demoUpdateStatus(state?: UpdateState | null): UpdateStatus {
  const tag = `v${DEMO_NEXT_VERSION}`;
  const checkedAt = new Date(Date.now() - 2 * 60_000).toISOString();
  const cache: UpdateCheckCache = {
    checkedAt,
    attemptedAt: checkedAt,
    releases: [{
      tag,
      version: DEMO_NEXT_VERSION,
      prerelease: true,
      publishedAt: DEMO_RELEASE_PUBLISHED_AT,
      notes: DEMO_RELEASE_NOTES,
      url: releasePageUrl(tag),
    }],
  };
  const install: InstallInfo = {
    kind: 'git-official',
    dirty: false,
    branch: 'main',
    head: '3174a43000000000000000000000000000000000',
    origin: 'https://github.com/psilly-billy/soldeck.git',
  };
  return statusFrom(cache, {
    current: DEMO_CURRENT_VERSION,
    env: {},
    install,
    supervisor: { ok: true },
    state,
  });
}

/**
 * Renders the self-contained maintenance page (scripts/soldeck/updater/maintenance-page.mjs) in two states:
 * mid-update (`installing`), and after a failed update rolled back (`rolled_back`).
 */
async function shootMaintenancePages(newContext: () => Promise<BrowserContext>, base: string, shots: Screenshots) {
  const context = await newContext();
  const page = await context.newPage();
  page.setDefaultTimeout(60_000);
  try {
    let maintenanceStatus: UpdateStatus = demoUpdateStatus({
      id: 'demo-update-1',
      phase: 'installing',
      from: DEMO_CURRENT_VERSION,
      to: DEMO_NEXT_VERSION,
      startedAt: '2026-12-16T10:05:00.000Z',
      updatedAt: '2026-12-16T10:06:15.000Z',
    });
    await page.route(`${base}/maintenance`, route => route.fulfill({
      status: 200,
      contentType: 'text/html; charset=utf-8',
      body: MAINTENANCE_PAGE_HTML,
    }));
    await page.route(`${base}/api/update/status`, route => route.fulfill({ json: maintenanceStatus }));

    await page.goto(`${base}/maintenance`);
    await expect(page.getByRole('heading', { name: 'Soldeck is updating' })).toBeVisible(LONG);
    await expect(page.locator('#versions')).toHaveText(`${DEMO_CURRENT_VERSION} → ${DEMO_NEXT_VERSION}`, LONG);
    await expect(page.locator('#phase-label')).toHaveText('Installing the new version', LONG);
    await shots.take(page, 'update-maintenance', { element: page.locator('main'), padding: 24 });

    maintenanceStatus = demoUpdateStatus({
      id: 'demo-update-2',
      phase: 'rolled_back',
      from: DEMO_CURRENT_VERSION,
      to: DEMO_NEXT_VERSION,
      startedAt: '2026-12-16T10:05:00.000Z',
      updatedAt: '2026-12-16T10:07:10.000Z',
      finishedAt: '2026-12-16T10:07:10.000Z',
      message: "Installing the new version's dependencies failed (exit code 1; see .local/logs/update.log).",
      backupFile: `backups/${backupFileName('soldeck', BACKUP_TAKEN_AT, { kind: 'pre-migration', schemaVersion: DATABASE_SCHEMA_VERSION })}`,
    });
    await page.goto(`${base}/maintenance`);
    await expect(page.getByRole('heading', { name: `Soldeck is back on ${DEMO_CURRENT_VERSION}` })).toBeVisible(LONG);
    await expect(page.locator('#phase-label')).toHaveText('Returned to the previous version', LONG);
    await expect(page.locator('#settings-link')).toBeVisible(LONG);
    await shots.take(page, 'update-rolled-back', { element: page.locator('main'), padding: 24 });
  } finally {
    await context.close();
  }
}

/**
 * Waits until the worker has saved the environment's records copy into the project's records bucket
 * (recordRecordsBucket): the environment page renders the line on the server, so it is read again.
 */
async function waitForRecordsCopy(page: Page, environmentUrl: string) {
  const line = page.locator('section[aria-label="Records copy"]');
  for (let attempt = 0; attempt < 40; attempt++) {
    await openEnvironmentTab(page, environmentUrl, 'Overview');
    if (await line.getAttribute('data-records-copy-state').catch(() => null) === 'saved') return;
    await page.waitForTimeout(3000);
  }
  throw new Error(`The records copy was not saved within two minutes: ${await line.innerText().catch(() => 'no Records copy line')}`);
}
