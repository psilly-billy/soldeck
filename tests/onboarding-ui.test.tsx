// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_CHECKED_PERMISSIONS, GCP_CAPABILITIES, summarizeProjectAccess, type GcpProjectAccess } from '../packages/core/src/gcp-permissions';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { OnboardingCard } from '../apps/web/src/components/workspace/onboarding-card';

const PROJECT = 'example-project';
const full = summarizeProjectAccess(PROJECT, ALL_CHECKED_PERMISSIONS, 'you@example.com');
const partial = summarizeProjectAccess(
  PROJECT,
  [
    ...GCP_CAPABILITIES.deploy.view, ...GCP_CAPABILITIES.deploy.manage,
    ...GCP_CAPABILITIES.billing.view, ...GCP_CAPABILITIES.observe.view,
    'cloudsql.instances.list', 'resourcemanager.projects.get',
  ],
  'you@example.com',
);
const readOnly = summarizeProjectAccess(PROJECT, ['run.services.list', 'resourcemanager.projects.get'], 'you@example.com');
const none = summarizeProjectAccess(PROJECT, [], 'you@example.com');

interface Routes {
  access?: GcpProjectAccess | (() => GcpProjectAccess);
  failStatus?: number;
}

function stubFetch(routes: Routes) {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url.includes('/access')) {
      if (routes.failStatus) return Response.json({ error: 'Google Cloud did not answer.' }, { status: routes.failStatus });
      const access = typeof routes.access === 'function' ? routes.access() : routes.access ?? full;
      return Response.json({ project: { cloudTargetId: 'target-1', projectId: PROJECT, name: 'Sandbox' }, access });
    }
    return Response.json({ error: 'unknown' }, { status: 404 });
  }));
  return calls;
}

function renderCard(props: Parameters<typeof OnboardingCard>[0] = {}) {
  return render(
    <ProjectAccessProvider cloudTargetId="target-1" project="Sandbox">
      <OnboardingCard accessHref="/projects/target-1?tab=access" {...props} />
    </ProjectAccessProvider>,
  );
}

beforeEach(() => {
  resetProjectAccessCache();
  window.localStorage.clear();
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('OnboardingCard: what the Google account can do here', () => {
  it('stays hidden when every capability is full', async () => {
    const calls = stubFetch({ access: full });
    const { container } = renderCard();
    await waitFor(() => expect(calls.some(call => call.url.includes('/access'))).toBe(true));
    expect(container.textContent).toBe('');
  });

  it('shows only the limited capabilities when access is partial, and links to Access', async () => {
    stubFetch({ access: partial });
    renderCard();
    expect(await screen.findByText('Your Google account has partial control here')).toBeTruthy();
    expect(screen.getByText('Partial control')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Access' }).getAttribute('href')).toBe('/projects/target-1?tab=access');
    const chips = screen.getByRole('list', { name: 'Limited access in this project' });
    expect(within(chips).getByText('Databases')).toBeTruthy();
    expect(within(chips).queryByText('Deploy')).toBeNull();
    expect(within(chips).queryByText('Billing')).toBeNull();
    expect(within(chips).queryByText('Full')).toBeNull();
    // No operator setup steps, no grant commands.
    expect(screen.queryByText(/grant/i)).toBeNull();
    expect(screen.queryByText(/service account/i)).toBeNull();
  });

  it('stays hidden for read-only, no access, and check errors because Needs attention already warns', async () => {
    for (const access of [readOnly, none, { ...full, error: 'Google Cloud did not answer.' }]) {
      const calls = stubFetch({ access });
      const { container, unmount } = renderCard();
      await waitFor(() => expect(calls.some(call => call.url.includes('/access'))).toBe(true));
      expect(container.textContent).toBe('');
      unmount();
      resetProjectAccessCache();
    }
  });

  it('"Check my access again" asks Google again and hides the card once access is full', async () => {
    let answer = partial;
    const calls = stubFetch({ access: () => answer });
    const { container } = renderCard();
    await screen.findByText('Your Google account has partial control here');
    answer = full;
    fireEvent.click(screen.getByRole('button', { name: 'Check my access again' }));
    await waitFor(() => expect(container.textContent).toBe(''));
    expect(calls.some(call => call.url.endsWith('/access?refresh=1'))).toBe(true);
    expect(calls.every(call => call.method === 'GET')).toBe(true);
  });

  it('shows nothing for a disconnected project', () => {
    stubFetch({});
    const { container } = renderCard({ disconnected: true });
    expect(container.textContent).toBe('');
  });

  it('shows an error when the access request itself fails', async () => {
    stubFetch({ failStatus: 503 });
    renderCard();
    expect(await screen.findByText('Could not check your access')).toBeTruthy();
    expect(screen.getByText('Google Cloud did not answer.')).toBeTruthy();
  });
});
