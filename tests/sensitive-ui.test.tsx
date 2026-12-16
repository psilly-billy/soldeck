// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:3000"}

import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEFAULT_SENSITIVE_PREFERENCES,
  maskGitHubRepository,
  maskServiceAccountEmail,
  maskValue,
  parseSensitiveCookie,
  SENSITIVE_COOKIE_NAME,
  SENSITIVE_STORAGE_KEY,
  Sensitive,
  SensitiveGitHubRepo,
  SensitivePrincipal,
  SensitiveProvider,
  SensitiveServiceAccount,
  serializeSensitiveCookie,
  splitServiceAccountEmail,
} from '../apps/web/src/components/sensitive';
import { portOfHost, sensitiveCookieName } from '../apps/web/src/lib/sensitive-preferences';
import { AccountMenu } from '../apps/web/src/components/app-shell';
import { PrivacySettings } from '../apps/web/src/app/settings/privacy-settings';
import { InstallPanel } from '../apps/web/src/components/workspace/install-panel';
import {
  formatDeployTitle,
  formatProjectTitle,
  formatResourceTitle,
  formatWorkspaceTitle,
} from '../apps/web/src/lib/page-titles';

const { cookiesMock, headersMock, resolvePageAuthMock, getApplicationsRuntimeMock } = vi.hoisted(() => ({
  cookiesMock: vi.fn(),
  headersMock: vi.fn(async () => new Headers({ host: '127.0.0.1:3001' })),
  resolvePageAuthMock: vi.fn(),
  getApplicationsRuntimeMock: vi.fn(),
}));

vi.mock('next/headers', () => ({
  cookies: cookiesMock,
  headers: headersMock,
}));
vi.mock('../apps/web/node_modules/next/headers.js', () => ({
  cookies: cookiesMock,
  headers: headersMock,
}));
vi.mock('@/server-auth', () => ({ resolvePageAuth: resolvePageAuthMock }));
vi.mock('../apps/web/src/server-auth', () => ({ resolvePageAuth: resolvePageAuthMock }));
vi.mock('@/runtime', () => ({ getApplicationsRuntime: getApplicationsRuntimeMock }));
vi.mock('../apps/web/src/runtime', () => ({ getApplicationsRuntime: getApplicationsRuntimeMock }));

import {
  generateEnvironmentDeployMetadata,
  generateEnvironmentWorkspaceMetadata,
} from '../apps/web/src/app/projects/workspace-page';
import { readServerSensitivePreferences } from '../apps/web/src/lib/sensitive-server';

/** The mirror cookie of this page (jsdom's address has a port, as Soldeck's has). */
const PAGE_COOKIE = sensitiveCookieName(portOfHost(window.location.host));
/** The mirror cookie of the Soldeck the server side of these tests runs as (`headersMock`: port 3001). */
const SERVER_COOKIE = sensitiveCookieName('3001');

function clearCookie() {
  for (const name of [PAGE_COOKIE, SENSITIVE_COOKIE_NAME, sensitiveCookieName('3002')]) {
    document.cookie = `${name}=; Path=/; Max-Age=0; SameSite=Strict`;
  }
}

/** Collects text inside nodes that are NOT hidden via `visibility: hidden` or `aria-hidden="true"`. */
function visibleTextOf(root: HTMLElement): string {
  const parts: string[] = [];
  const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT);
  let node: Node | null;
  while ((node = walker.nextNode())) {
    let el = node.parentElement;
    let hidden = false;
    while (el && el !== root.parentElement) {
      if (el.style.visibility === 'hidden' || el.getAttribute('aria-hidden') === 'true') {
        hidden = true;
        break;
      }
      el = el.parentElement;
    }
    if (!hidden && node.textContent) parts.push(node.textContent);
  }
  return parts.join('');
}

beforeEach(() => {
  try {
    window.localStorage.clear();
  } catch {
    // No storage in this environment: nothing to clear.
  }
  clearCookie();
  cookiesMock.mockReset();
  resolvePageAuthMock.mockReset();
  getApplicationsRuntimeMock.mockReset();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

describe('Sensitive component', () => {
  it('hides sensitive details by default without exposing the real value in visible text, title, aria-label, or href', () => {
    const email = 'ada@example.com';
    const { container } = render(
      <SensitiveProvider>
        <div>
          <Sensitive value={email} what="email address" />
        </div>
      </SensitiveProvider>,
    );

    const control = screen.getByRole('button', { name: 'Hidden email address. Press Enter to show.' });
    expect(control.getAttribute('aria-pressed')).toBe('false');
    expect(control.getAttribute('tabindex')).toBe('0');
    expect(control.getAttribute('title')).toBe('Hidden email address. Click to show.');
    expect(control.getAttribute('aria-label')).not.toContain(email);
    expect(control.getAttribute('title')).not.toContain(email);
    expect(container.querySelector('a[href*="ada@example.com"]')).toBeNull();

    // Visible / accessible text must not contain the real email.
    expect(visibleTextOf(container)).not.toContain(email);

    // Sizing box holds the real value only with visibility: hidden, user-select: none, aria-hidden="true".
    const sizer = control.querySelector('[data-sensitive-sizer]') as HTMLElement;
    expect(sizer).toBeTruthy();
    expect(sizer.textContent).toBe(email);
    expect(sizer.style.visibility).toBe('hidden');
    expect(sizer.style.userSelect).toBe('none');
    expect(sizer.getAttribute('aria-hidden')).toBe('true');

    // Decoy overlay paints blurred fixed-character filler of the same length, never the real characters.
    const decoy = control.querySelector('[data-sensitive-decoy]') as HTMLElement;
    expect(decoy).toBeTruthy();
    expect(decoy.textContent).toBe('x'.repeat(email.length));
    expect(decoy.textContent).not.toContain('a');
    expect(decoy.textContent).not.toContain('@');
    expect(decoy.style.filter).toContain('blur(');
    expect(decoy.style.userSelect).toBe('none');
    expect(decoy.getAttribute('aria-hidden')).toBe('true');
  });

  it('toggles one value on click, Enter, and Space (preventing Space scroll) and updates accessible name', () => {
    render(
      <SensitiveProvider>
        <Sensitive value="ada@example.com" what="email address" />
        <Sensitive value="other@example.com" what="email address" />
      </SensitiveProvider>,
    );

    const buttons = screen.getAllByRole('button', { name: 'Hidden email address. Press Enter to show.' });
    expect(buttons).toHaveLength(2);

    // Click reveals only the clicked value.
    fireEvent.click(buttons[0]);
    const revealed = screen.getByRole('button', { name: /ada@example\.com.*Press Enter to hide\./ });
    expect(revealed.getAttribute('aria-pressed')).toBe('true');
    expect(screen.getByText('ada@example.com')).toBeTruthy();
    // Second value stays hidden.
    expect(screen.getByRole('button', { name: 'Hidden email address. Press Enter to show.' })).toBeTruthy();

    // Second click hides it again.
    fireEvent.click(revealed);
    expect(screen.getAllByRole('button', { name: 'Hidden email address. Press Enter to show.' })).toHaveLength(2);

    // Enter toggles reveal and hide.
    const first = screen.getAllByRole('button', { name: 'Hidden email address. Press Enter to show.' })[0];
    fireEvent.keyDown(first, { key: 'Enter' });
    const shownViaEnter = screen.getByRole('button', { name: /ada@example\.com.*Press Enter to hide\./ });
    expect(shownViaEnter.getAttribute('aria-pressed')).toBe('true');

    // Space toggles back and calls preventDefault so the page does not scroll.
    const spaceEvent = new KeyboardEvent('keydown', { key: ' ', bubbles: true, cancelable: true });
    act(() => {
      shownViaEnter.dispatchEvent(spaceEvent);
    });
    expect(spaceEvent.defaultPrevented).toBe(true);
    expect(screen.getAllByRole('button', { name: 'Hidden email address. Press Enter to show.' })).toHaveLength(2);
  });

  it('supports interactive={false} with no focusable control and aria-hidden while hidden, plain when off', () => {
    const { container, unmount } = render(
      <SensitiveProvider initialPreferences={{ hideSensitive: true, hideProjectIds: false }}>
        <button type="button" aria-label="Account menu">
          <Sensitive value="ada@example.com" what="email address" interactive={false} />
        </button>
      </SensitiveProvider>,
    );

    const trigger = screen.getByRole('button', { name: 'Account menu' });
    expect(within(trigger).queryAllByRole('button')).toHaveLength(0);
    const hiddenNode = container.querySelector('[data-sensitive-state="hidden"]') as HTMLElement;
    expect(hiddenNode.getAttribute('aria-hidden')).toBe('true');
    expect(hiddenNode.getAttribute('tabindex')).toBeNull();
    expect(visibleTextOf(trigger)).not.toContain('ada@example.com');

    unmount();
    const { container: offContainer } = render(
      <SensitiveProvider initialPreferences={{ hideSensitive: false, hideProjectIds: false }}>
        <button type="button">
          <Sensitive value="ada@example.com" what="email address" interactive={false} />
        </button>
      </SensitiveProvider>,
    );
    expect(offContainer.querySelector('[data-sensitive]')).toBeNull();
    expect(screen.getByRole('button', { name: 'ada@example.com' })).toBeTruthy();
  });

  it('shows a value inside a button while Alt is held and the pointer is on it or the button has focus', () => {
    const { container } = render(
      <SensitiveProvider initialPreferences={{ hideSensitive: true, hideProjectIds: false }}>
        <button type="button" aria-label="Account menu">
          <Sensitive value="ada@example.com" what="email address" interactive={false} />
        </button>
        <button type="button" aria-label="Other">
          <Sensitive value="grace@example.com" what="email address" interactive={false} />
        </button>
      </SensitiveProvider>,
    );
    const trigger = screen.getByRole('button', { name: 'Account menu' });
    const other = screen.getByRole('button', { name: 'Other' });
    const node = () => trigger.querySelector('[data-sensitive]') as HTMLElement;

    // Alt alone, pointer elsewhere: nothing is shown.
    fireEvent.keyDown(window, { key: 'Alt' });
    expect(container.querySelectorAll('[data-sensitive-state="peek"]')).toHaveLength(0);
    fireEvent.keyUp(window, { key: 'Alt' });

    // Pointer on the value without Alt: still hidden.
    fireEvent.pointerEnter(node());
    expect(visibleTextOf(trigger)).not.toContain('ada@example.com');

    // Pointer on the value with Alt: that value only.
    fireEvent.keyDown(window, { key: 'Alt' });
    expect(node().getAttribute('data-sensitive-state')).toBe('peek');
    expect(visibleTextOf(trigger)).toContain('ada@example.com');
    expect(visibleTextOf(other)).not.toContain('grace@example.com');

    // Releasing Alt hides it again.
    fireEvent.keyUp(window, { key: 'Alt' });
    expect(node().getAttribute('data-sensitive-state')).toBe('hidden');
    fireEvent.pointerLeave(node());

    // Keyboard: focus on the button, then Alt.
    other.focus();
    fireEvent.keyDown(window, { key: 'Alt' });
    expect(visibleTextOf(other)).toContain('grace@example.com');
    expect(visibleTextOf(trigger)).not.toContain('ada@example.com');
    fireEvent.keyUp(window, { key: 'Alt' });
    expect(visibleTextOf(other)).not.toContain('grace@example.com');

    // Leaving the window drops the peek.
    fireEvent.pointerEnter(node());
    fireEvent.keyDown(window, { key: 'Alt' });
    expect(visibleTextOf(trigger)).toContain('ada@example.com');
    fireEvent.blur(window);
    expect(visibleTextOf(trigger)).not.toContain('ada@example.com');
  });

  it('blurs project IDs only when hideProjectIds is on', () => {
    const { container, unmount } = render(
      <SensitiveProvider initialPreferences={{ hideSensitive: true, hideProjectIds: false }}>
        <Sensitive value="example-project" what="project ID" kind="project-id" />
      </SensitiveProvider>,
    );
    expect(container.querySelector('[data-sensitive]')).toBeNull();
    expect(screen.getByText('example-project')).toBeTruthy();

    unmount();
    const { container: hiddenContainer } = render(
      <SensitiveProvider initialPreferences={{ hideSensitive: true, hideProjectIds: true }}>
        <Sensitive value="example-project" what="project ID" kind="project-id" />
      </SensitiveProvider>,
    );
    expect(screen.getByRole('button', { name: 'Hidden project ID. Press Enter to show.' })).toBeTruthy();
    expect(visibleTextOf(hiddenContainer)).not.toContain('example-project');
  });
});

describe('Service account and principal partial masking', () => {
  it('blurs only the project-identifying part for all four GCP service account shapes and blurs plain emails whole', () => {
    expect(splitServiceAccountEmail('worker@example-project.iam.gserviceaccount.com')).toEqual({
      prefix: 'worker@',
      sensitive: 'example-project',
      suffix: '.iam.gserviceaccount.com',
      what: 'project ID',
    });
    expect(splitServiceAccountEmail('123456789012-compute@developer.gserviceaccount.com')).toEqual({
      prefix: '',
      sensitive: '123456789012',
      suffix: '-compute@developer.gserviceaccount.com',
      what: 'project number',
    });
    expect(splitServiceAccountEmail('example-project@appspot.gserviceaccount.com')).toEqual({
      prefix: '',
      sensitive: 'example-project',
      suffix: '@appspot.gserviceaccount.com',
      what: 'project ID',
    });
    expect(splitServiceAccountEmail('service-123456789012@gcp-sa-run.iam.gserviceaccount.com')).toEqual({
      prefix: 'service-',
      sensitive: '123456789012',
      suffix: '@gcp-sa-run.iam.gserviceaccount.com',
      what: 'project number',
    });
    expect(splitServiceAccountEmail('ada@example.com')).toBeNull();

    const { container } = render(
      <SensitiveProvider>
        <div data-testid="sa-1"><SensitiveServiceAccount email="worker@example-project.iam.gserviceaccount.com" /></div>
        <div data-testid="sa-2"><SensitiveServiceAccount email="123456789012-compute@developer.gserviceaccount.com" /></div>
        <div data-testid="sa-3"><SensitiveServiceAccount email="example-project@appspot.gserviceaccount.com" /></div>
        <div data-testid="sa-4"><SensitiveServiceAccount email="service-123456789012@gcp-sa-run.iam.gserviceaccount.com" /></div>
        <div data-testid="plain"><SensitiveServiceAccount email="ada@example.com" /></div>
      </SensitiveProvider>,
    );

    expect(visibleTextOf(screen.getByTestId('sa-1'))).toBe('worker@.iam.gserviceaccount.com');
    expect(visibleTextOf(screen.getByTestId('sa-2'))).toBe('-compute@developer.gserviceaccount.com');
    expect(visibleTextOf(screen.getByTestId('sa-3'))).toBe('@appspot.gserviceaccount.com');
    expect(visibleTextOf(screen.getByTestId('sa-4'))).toBe('service-@gcp-sa-run.iam.gserviceaccount.com');
    expect(visibleTextOf(screen.getByTestId('plain'))).toBe('');
    expect(visibleTextOf(container)).not.toContain('example-project');
    expect(visibleTextOf(container)).not.toContain('123456789012');
    expect(visibleTextOf(container)).not.toContain('ada@example.com');
  });

  it('masks helper strings and GitHub owner without hiding repository names or public IAM keywords', () => {
    expect(maskValue('ada@example.com')).toBe('•••••••••••••••');
    expect(maskServiceAccountEmail('worker@example-project.iam.gserviceaccount.com'))
      .toBe('worker@•••••••••••••••.iam.gserviceaccount.com');
    expect(maskGitHubRepository('acme-org/web-app')).toBe('••••••••/web-app');

    const { container } = render(
      <SensitiveProvider>
        <div data-testid="repo"><SensitiveGitHubRepo repository="acme-org/web-app" /></div>
        <div data-testid="public"><SensitivePrincipal principal="allUsers" /></div>
        <div data-testid="fed"><SensitivePrincipal principal="principal://iam.googleapis.com/projects/123456789012/locations/global/workloadIdentityPools/p/subject/sub" /></div>
      </SensitiveProvider>,
    );
    expect(visibleTextOf(screen.getByTestId('repo'))).toBe('/web-app');
    expect(visibleTextOf(screen.getByTestId('public'))).toBe('allUsers');
    expect(visibleTextOf(screen.getByTestId('fed'))).toBe('');
    expect(visibleTextOf(container)).not.toContain('acme-org');
    expect(visibleTextOf(container)).not.toContain('123456789012');
  });
});

describe('Preferences, persistence, cookie mirror, and broken localStorage', () => {
  it('defaults to hideSensitive=true, hideProjectIds=false, persists to localStorage and mirrors a SameSite=Strict cookie', () => {
    expect(DEFAULT_SENSITIVE_PREFERENCES).toEqual({ hideSensitive: true, hideProjectIds: false });
    expect(parseSensitiveCookie(serializeSensitiveCookie({ hideSensitive: false, hideProjectIds: true })))
      .toEqual({ hideSensitive: false, hideProjectIds: true });

    const { unmount } = render(
      <SensitiveProvider>
        <PrivacySettings />
      </SensitiveProvider>,
    );

    const hideDetailsSwitch = screen.getByRole('switch', { name: 'Hide sensitive details' });
    const hideProjectsSwitch = screen.getByRole('switch', { name: 'Also hide project IDs' });
    expect(hideDetailsSwitch.getAttribute('aria-checked')).toBe('true');
    expect(hideProjectsSwitch.getAttribute('aria-checked')).toBe('false');

    fireEvent.click(hideProjectsSwitch);
    expect(hideProjectsSwitch.getAttribute('aria-checked')).toBe('true');
    expect(JSON.parse(window.localStorage.getItem(SENSITIVE_STORAGE_KEY)!))
      .toEqual({ hideSensitive: true, hideProjectIds: true });
    expect(document.cookie).toContain(`${PAGE_COOKIE}=s1p1`);

    fireEvent.click(hideDetailsSwitch);
    expect(hideDetailsSwitch.getAttribute('aria-checked')).toBe('false');
    expect(JSON.parse(window.localStorage.getItem(SENSITIVE_STORAGE_KEY)!))
      .toEqual({ hideSensitive: false, hideProjectIds: true });
    expect(document.cookie).toContain(`${PAGE_COOKIE}=s0p1`);

    // Remounting restores persisted preferences from localStorage.
    unmount();
    render(
      <SensitiveProvider>
        <PrivacySettings />
      </SensitiveProvider>,
    );
    expect(screen.getByRole('switch', { name: 'Hide sensitive details' }).getAttribute('aria-checked')).toBe('false');
    expect(screen.getByRole('switch', { name: 'Also hide project IDs' }).getAttribute('aria-checked')).toBe('true');
  });

  it('continues to work in memory when localStorage throws', () => {
    vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('SecurityError'); });
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('SecurityError'); });

    render(
      <SensitiveProvider>
        <PrivacySettings />
        <Sensitive value="ada@example.com" what="email address" />
      </SensitiveProvider>,
    );

    const toggle = screen.getByRole('switch', { name: 'Hide sensitive details' });
    expect(toggle.getAttribute('aria-checked')).toBe('true');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-checked')).toBe('false');
    expect(screen.getByText('ada@example.com')).toBeTruthy();
  });

  it('toggles immediately across the page from the Account menu and resets per-value reveals', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({})));
    render(
      <SensitiveProvider>
        <AccountMenu session={{ actor: 'ada@example.com' }} />
        <div data-testid="page-email">
          <Sensitive value="other@example.com" what="email address" />
        </div>
      </SensitiveProvider>,
    );

    // Reveal the page value individually first.
    fireEvent.click(within(screen.getByTestId('page-email')).getByRole('button', { name: 'Hidden email address. Press Enter to show.' }));
    expect(within(screen.getByTestId('page-email')).getByText('other@example.com')).toBeTruthy();

    // Trigger has accessible name "Account menu" (no email leaked in aria-label).
    const trigger = screen.getByRole('button', { name: 'Account menu' });
    fireEvent.click(trigger);

    const showItem = await screen.findByRole('menuitem', { name: 'Show sensitive details' });
    fireEvent.click(showItem);

    // Every value on the page is now plain, and the trigger can now announce the email.
    expect(screen.getByRole('button', { name: 'Signed in as ada@example.com. Account menu' })).toBeTruthy();
    expect(within(screen.getByTestId('page-email')).queryByRole('button')).toBeNull();
    expect(within(screen.getByTestId('page-email')).getByText('other@example.com')).toBeTruthy();

    // Flip back to hidden: previous per-value reveal is reset (hidden again).
    fireEvent.click(screen.getByRole('button', { name: 'Signed in as ada@example.com. Account menu' }));
    const hideItem = await screen.findByRole('menuitem', { name: 'Hide sensitive details' });
    fireEvent.click(hideItem);
    expect(within(screen.getByTestId('page-email')).getByRole('button', { name: 'Hidden email address. Press Enter to show.' })).toBeTruthy();
  });
});

describe('Page titles with "Also hide project IDs" on and off', () => {
  it('omits the project ID from formatters when hideProjectId is true, with no decoy', () => {
    expect(formatWorkspaceTitle({ tab: 'resources', environmentName: 'default', projectId: 'example-project', hideProjectId: false }))
      .toBe('Resources · default · example-project');
    expect(formatWorkspaceTitle({ tab: 'resources', environmentName: 'default', projectId: 'example-project', hideProjectId: true }))
      .toBe('Resources · default');
    expect(formatProjectTitle({ tab: 'billing', projectId: 'example-project', hideProjectId: true }))
      .toBe('Cost & Billing');
    expect(formatDeployTitle({ environmentName: 'default', projectId: 'example-project', hideProjectId: true }))
      .toBe('Deploy · default');
    expect(formatResourceTitle({ name: 'web', environmentName: 'default', projectId: 'example-project', hideProjectId: true }))
      .toBe('web · default');
  });

  it('reads the cookie on the server so first-render generateMetadata omits project IDs when enabled', async () => {
    cookiesMock.mockResolvedValue({
      get: (name: string) => (name === SERVER_COOKIE ? { value: 's1p1' } : undefined),
    });
    expect(await readServerSensitivePreferences()).toEqual({ hideSensitive: true, hideProjectIds: true });

    resolvePageAuthMock.mockResolvedValue({
      status: 'authenticated',
      actor: { actor: 'ada', organizationId: 'org-1' },
    });
    getApplicationsRuntimeMock.mockResolvedValue({
      getEnvironmentOverview: vi.fn(async () => ({
        environment: { id: 'env-1', name: 'default' },
        cloudTarget: { id: 'target-1', projectId: 'example-project', disconnectedAt: null },
      })),
    });

    expect(await generateEnvironmentWorkspaceMetadata({
      params: Promise.resolve({ id: 'target-1', envId: 'env-1' }),
      searchParams: Promise.resolve({ tab: 'resources' }),
    })).toEqual({ title: 'Resources · default' });

    expect(await generateEnvironmentDeployMetadata({
      params: Promise.resolve({ id: 'target-1', envId: 'env-1' }),
    })).toEqual({ title: 'Deploy · default' });

    // With cookie off, project ID appears in titles as before.
    cookiesMock.mockResolvedValue({
      get: (name: string) => (name === SERVER_COOKIE ? { value: 's1p0' } : undefined),
    });
    expect(await generateEnvironmentWorkspaceMetadata({
      params: Promise.resolve({ id: 'target-1', envId: 'env-1' }),
      searchParams: Promise.resolve({ tab: 'resources' }),
    })).toEqual({ title: 'Resources · default · example-project' });
  });
});

describe('An address without a port', () => {
  it('reads the cookie the page wrote for https on the default port, also when the server is not told the protocol', async () => {
    // Behind a local https proxy on port 443 the page names its cookie from location.protocol: ...-443.
    const jar = new Map([[sensitiveCookieName(portOfHost('soldeck.example.test', 'https:')), 's1p1']]);
    cookiesMock.mockResolvedValue({ get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined) });
    headersMock.mockResolvedValueOnce(new Headers({ host: 'soldeck.example.test' }));
    expect(await readServerSensitivePreferences()).toEqual({ hideSensitive: true, hideProjectIds: true });
    headersMock.mockResolvedValueOnce(new Headers({ host: 'soldeck.example.test', 'x-forwarded-proto': 'https' }));
    expect(await readServerSensitivePreferences()).toEqual({ hideSensitive: true, hideProjectIds: true });
    // Plain http on port 80 still reads its own.
    jar.clear();
    jar.set(sensitiveCookieName('80'), 's0p1');
    headersMock.mockResolvedValueOnce(new Headers({ host: 'soldeck.example.test' }));
    expect(await readServerSensitivePreferences()).toEqual({ hideSensitive: false, hideProjectIds: true });
  });
});

describe('Two Soldecks on one computer', () => {
  it('each reads and writes the mirror cookie of its own port, not the other port or the old shared name', async () => {
    // One cookie jar for the host, as a browser keeps it: the Soldeck on port 3002 chose to show
    // sensitive details, and an older version wrote the shared name.
    const jar = new Map([[sensitiveCookieName('3002'), 's0p0'], [SENSITIVE_COOKIE_NAME, 's0p1']]);
    cookiesMock.mockResolvedValue({ get: (name: string) => (jar.has(name) ? { value: jar.get(name) } : undefined) });
    // The Soldeck on port 3001 has no cookie of its own yet: the old shared one may only hide more
    // than the defaults (it hid project IDs, and sensitive details stay hidden).
    expect(await readServerSensitivePreferences()).toEqual({ hideSensitive: true, hideProjectIds: true });
    jar.delete(SENSITIVE_COOKIE_NAME);
    expect(await readServerSensitivePreferences()).toEqual(DEFAULT_SENSITIVE_PREFERENCES);
    jar.set(SERVER_COOKIE, 's1p1');
    expect(await readServerSensitivePreferences()).toEqual({ hideSensitive: true, hideProjectIds: true });

    // In the browser: the other port's cookie is left alone, and this page writes its own.
    document.cookie = `${sensitiveCookieName('3002')}=s0p0; Path=/; SameSite=Strict`;
    render(<SensitiveProvider><PrivacySettings /></SensitiveProvider>);
    fireEvent.click(screen.getByRole('switch', { name: 'Also hide project IDs' }));
    expect(document.cookie).toContain(`${PAGE_COOKIE}=s1p1`);
    expect(document.cookie).toContain(`${sensitiveCookieName('3002')}=s0p0`);
  });
});

describe('Copy button next to a hidden value', () => {
  it('copies the real value even while the displayed value is blurred', async () => {
    const installId = '11111111-2222-4333-8444-555555555555';
    const writeText = vi.fn(async () => undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText },
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      installId,
      shortId: '11111111',
      createdAt: '2026-12-01T10:00:00.000Z',
      fingerprintKnown: true,
      history: [],
      conflicts: [],
      takeOverCandidates: [],
      liveInstall: null,
      copyAnswer: null,
      askTakeOver: false,
    })));

    render(
      <SensitiveProvider>
        <InstallPanel />
      </SensitiveProvider>,
    );

    const code = await screen.findByTestId('install-id');
    expect(visibleTextOf(code)).not.toContain(installId);
    expect(within(code).getByRole('button', { name: 'Hidden install ID. Press Enter to show.' })).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy install id' }));
    });
    expect(writeText).toHaveBeenCalledWith(installId);
  });
});

describe('emails and GitHub repositories that were shown unblurred', () => {
  // Who changed a setting and which repository a service builds from are hidden like every other
  // account name; a raw `{...updatedBy}` or `{config.repo}` in these views would show them as text.
  it.each([
    ['apps/web/src/components/services/service-traffic-controls.tsx', /<Sensitive value=\{control\.externalWritesUpdatedBy\}/, /\{control\.externalWritesUpdatedBy\}<\//],
    ['apps/web/src/components/workspace/discovery-schedule-controls.tsx', /<Sensitive value=\{schedule\.pausedBy\}/, /\$\{schedule\.pausedBy\}/],
    ['apps/web/src/components/workspace/deployments-tab.tsx', /<SensitiveGitHubRepo repository=\{config\.repo\}/, />\{config\.repo\}|of \{config\.repo\}/],
  ])('%s wraps the value', async (file, wrapped, raw) => {
    const { readFileSync } = await import('node:fs');
    const source = readFileSync(file, 'utf8');
    expect(source).toMatch(wrapped);
    expect(source).not.toMatch(raw);
  });
});
