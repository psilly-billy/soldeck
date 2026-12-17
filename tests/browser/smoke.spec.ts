// One walk through Soldeck in a real browser, in the fake cloud mode: link the browser with a one-time
// access link, sign in, look at the guided setup, add a project, open it, and open the main screens.
// Any error in the browser console, any uncaught error in a page, and any failed request to Soldeck
// fails the test, before the sign-in too: the start page asks only for what it may read before anyone
// has signed in.
import { expect, test, type Page } from '@playwright/test';
import { accessCookieName, accessLinkUrl, createAccessLinkTicket } from '../../packages/core/src/local-access-key';
import { browserSmokeSettings } from './settings';

const settings = browserSmokeSettings();
const PROJECT_ID = 'smoke-test-project';

interface Problems {
  list: string[];
  /** "Failed to load resource" console lines: judged by the answer they belong to. */
  resourceErrors: { url: string; text: string }[];
}

/** Records every console error, uncaught page error and failed request of Soldeck's own origin. */
function watch(page: Page): Problems {
  const problems: Problems = { list: [], resourceErrors: [] };
  page.on('console', message => {
    if (message.type() !== 'error') return;
    // The browser logs every 4xx/5xx answer as "Failed to load resource"; those are judged below by their answer.
    if (message.text().startsWith('Failed to load resource')) problems.resourceErrors.push({ url: message.location().url, text: message.text() });
    else problems.list.push(`console error on ${page.url()}: ${message.text()}`);
  });
  page.on('pageerror', error => problems.list.push(`uncaught error on ${page.url()}: ${error.message}`));
  page.on('response', async response => {
    if (response.status() < 400 || !response.url().startsWith(settings.baseUrl)) return;
    const body = await response.text().catch(() => '');
    let code: unknown;
    try { code = (JSON.parse(body) as { code?: unknown }).code; } catch { code = undefined; }
    const method = response.request().method();
    problems.list.push(`${method} ${response.url()} answered ${response.status()}${code ? ` (${String(code)})` : ''}: ${body.slice(0, 300)}`);
  });
  return problems;
}

function unexpected(problems: Problems): string[] {
  // A console line for an answer not already listed (a request to another origin).
  const listed = problems.list.join('\n');
  const orphans = problems.resourceErrors
    .filter(entry => !listed.includes(entry.url))
    .map(entry => `console error: ${entry.text} (${entry.url})`);
  return [...problems.list, ...orphans];
}

/** The page shows its own content: not the error page, not "Page not found", and a heading. */
async function expectScreen(page: Page, heading: RegExp | string) {
  const main = page.locator('main');
  await expect(main.getByRole('heading', { name: heading }).first()).toBeVisible();
  await expect(page.getByRole('heading', { name: 'Something went wrong' })).toHaveCount(0);
  await expect(page.getByRole('heading', { name: 'Page not found' })).toHaveCount(0);
  await page.waitForLoadState('networkidle');
}

test('link the browser, sign in, add a project and open the main screens', async ({ page, context }) => {
  const problems = watch(page);

  await test.step('the one-time access link links this browser and opens the start page', async () => {
    const link = accessLinkUrl(settings.baseUrl, createAccessLinkTicket(settings.accessDir).ticket);
    await page.goto(link);
    await expect(page).toHaveURL(`${settings.baseUrl}/`);
    const cookies = await context.cookies(settings.baseUrl);
    expect(cookies.map(cookie => cookie.name)).toContain(accessCookieName(new URL(settings.baseUrl).port || '80'));
  });

  await test.step('sign in as the fake Google account', async () => {
    await expect(page.getByRole('heading', { name: 'Sign in with Google' })).toBeVisible();
    // "Continue as <email>", or without the address when the page hides personal details.
    await page.getByRole('button', { name: /^Continue (as|with your Google account)/ }).click();
    await expect(page.getByRole('heading', { name: 'Choose your projects' })).toBeVisible();
  });

  await test.step('the guided setup for a new Google Cloud user opens, explains billing, and closes without creating anything', async () => {
    // The fake account has no project and no billing account, as a brand-new Google Cloud user.
    await page.getByRole('button', { name: 'Set up Google Cloud for me' }).click();
    const dialog = page.getByRole('dialog');
    await expect(dialog.getByRole('heading', { name: 'Set up billing first' })).toBeVisible();
    // Opened as the signed-in account (the browser may be signed in to others), and the page says so.
    await expect(dialog.getByRole('link', { name: /Open Google's free trial page/ }))
      .toHaveAttribute('href', /^https:\/\/console\.cloud\.google\.com\/freetrial\?authuser=[^&#]+%40[^&#]+$/);
    await expect(dialog.getByTestId('google-account-note')).toContainText('Make sure Google shows you signed in as');
    await dialog.getByRole('button', { name: 'Skip for now: create the project without billing' }).click();
    await expect(dialog.getByTestId('setup-summary')).toContainText('Soldeck project');
    // The same click also turns on the APIs Soldeck needs, and says so before it.
    await expect(dialog.getByTestId('setup-apis-line')).toContainText('Soldeck will also turn on the Google Cloud APIs it needs');
    await expect(dialog.getByRole('button', { name: 'Create my project' })).toBeEnabled();
    await page.keyboard.press('Escape');
    await expect(dialog).toHaveCount(0);
  });

  await test.step('add a project by its ID', async () => {
    await page.getByLabel(/Add a project by its ID/).fill(PROJECT_ID);
    await page.getByTestId('manual-region').selectOption('europe-west1');
    await page.getByRole('button', { name: 'Manage with Soldeck' }).click();
    // The result line stays until you move on: the page becomes "Add projects", not the Projects list.
    await expect(page.getByRole('heading', { name: 'Add projects' })).toBeVisible();
    await expect(page).toHaveURL(`${settings.baseUrl}/?add=1`);
    const result = page.getByTestId('add-results');
    await expect(result).toContainText('Added.');
    await page.waitForLoadState('networkidle');
    await expect(result).toContainText('Added.');
    // Moving on: the start page lists the managed projects; the worker checks the new one.
    await page.getByRole('link', { name: 'Back to Projects' }).click();
    await expect(page.getByRole('heading', { name: 'Projects', exact: true })).toBeVisible();
    await expect(page.getByRole('link', { name: PROJECT_ID })).toBeVisible();
    await expect(page.locator('main').getByText('Connected', { exact: true })).toBeVisible();
  });

  await test.step('open the project and its environment tabs', async () => {
    // The overview asks whether the project still has the old operator account. The fake cloud
    // answers that too: nothing in the fake cloud mode asks real Google.
    const legacyOperator = page.waitForResponse(response =>
      /^\/api\/cloud-targets\/[0-9a-f-]{36}\/legacy-operator$/.test(new URL(response.url()).pathname));
    await page.getByRole('link', { name: PROJECT_ID }).click();
    await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}\/environments\/[0-9a-f-]{36}/);
    await expectScreen(page, PROJECT_ID);
    const legacyAnswer = await legacyOperator;
    expect(legacyAnswer.status()).toBe(200);
    expect((await legacyAnswer.json() as { legacyOperator: { exists: boolean } }).legacyOperator.exists).toBe(false);
    for (const tab of ['Resources', 'Deployments', 'Activity', 'Settings', 'Overview']) {
      const sections = page.getByRole('tablist', { name: 'Environment sections' });
      await sections.getByRole('tab', { name: tab, exact: true }).click();
      await expect(sections.getByRole('tab', { name: tab, exact: true })).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByRole('tabpanel', { name: tab })).toBeVisible();
      await expectScreen(page, PROJECT_ID);
    }
  });

  await test.step('open the project screens', async () => {
    await page.getByRole('main').getByRole('link', { name: 'Map', exact: true }).first().click();
    await expect(page).toHaveURL(/\/projects\/[0-9a-f-]{36}\?tab=map/);
    const sections = page.getByRole('tablist', { name: 'Project sections' });
    for (const screen of ['Map', 'Cost & Billing', 'Access & setup', 'APIs', 'Settings']) {
      await sections.getByRole('tab', { name: screen, exact: true }).click();
      await expect(sections.getByRole('tab', { name: screen, exact: true })).toHaveAttribute('aria-selected', 'true');
      await expect(page.getByRole('tabpanel', { name: screen })).toBeVisible();
      await expectScreen(page, PROJECT_ID);
    }
  });

  await test.step('open the other main screens', async () => {
    const screens: [string, string, RegExp | string][] = [
      ['/blueprints', 'Blueprints', /Blueprints/],
      ['/activity', 'Activity', /Activity/],
      ['/settings', 'Settings', /Settings/],
      ['/status', 'System health', /System health|Status/],
      ['/', 'Projects', 'Projects'],
    ];
    for (const [href, label, heading] of screens) {
      await page.getByRole('complementary', { name: 'Main navigation' }).getByRole('link', { name: label, exact: true }).click();
      await expect(page).toHaveURL(`${settings.baseUrl}${href}`);
      await expectScreen(page, heading);
    }
  });

  expect(unexpected(problems)).toEqual([]);
});
