// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess, type GcpProjectAccess } from '../packages/core/src/gcp-permissions';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { OnboardingCard } from '../apps/web/src/components/workspace/onboarding-card';

const PROJECT = 'example-project';
const full = summarizeProjectAccess(PROJECT, ALL_CHECKED_PERMISSIONS, 'you@example.com');
const readOnly = summarizeProjectAccess(PROJECT, ['run.services.list', 'resourcemanager.projects.get'], 'you@example.com');

interface Routes {
  access?: GcpProjectAccess | (() => GcpProjectAccess);
}

function stubFetch(routes: Routes) {
  const calls: Array<{ url: string; method: string; body?: unknown }> = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    if (url.includes('/access')) {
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
  it('says the account has full control, shows the capability chips and links to the Access tab', async () => {
    stubFetch({ access: full });
    renderCard();
    expect(await screen.findByText('Your Google account has full control here')).toBeTruthy();
    expect(screen.getByText('Full control')).toBeTruthy();
    expect(screen.getByRole('link', { name: 'Access' }).getAttribute('href')).toBe('/projects/target-1?tab=access');
    // No operator setup steps, no grant commands.
    expect(screen.queryByText(/grant/i)).toBeNull();
    expect(screen.queryByText(/service account/i)).toBeNull();
  });

  it('says when the account can only look', async () => {
    stubFetch({ access: readOnly });
    renderCard();
    expect(await screen.findByText('Your Google account can only look here')).toBeTruthy();
    expect(screen.getByText('Read-only')).toBeTruthy();
  });

  it('"Check my access again" asks Google again', async () => {
    let answer = readOnly;
    const calls = stubFetch({ access: () => answer });
    renderCard();
    await screen.findByText('Your Google account can only look here');
    answer = full;
    fireEvent.click(screen.getByRole('button', { name: 'Check my access again' }));
    expect(await screen.findByText('Your Google account has full control here')).toBeTruthy();
    expect(calls.some(call => call.url.endsWith('/access?refresh=1'))).toBe(true);
    expect(calls.every(call => call.method === 'GET')).toBe(true);
  });

  it('shows nothing for a disconnected project', () => {
    stubFetch({});
    const { container } = renderCard({ disconnected: true });
    expect(container.textContent).toBe('');
  });

  it('shows Google\'s reason when the check failed', async () => {
    stubFetch({ access: { ...full, error: 'Google Cloud did not answer.' } });
    renderCard();
    expect(await screen.findByText('Could not check your access')).toBeTruthy();
    expect(screen.getByText('Google Cloud did not answer.')).toBeTruthy();
  });
});
