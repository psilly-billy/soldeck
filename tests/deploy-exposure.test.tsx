// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

/** one "Who can reach it" choice in Deploy, the same default for both sources. */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ContainerImageDeploy } from '../apps/web/src/components/services/container-image-deploy';
import { buildServiceRequest, buildServiceSpec, DEFAULT_SERVICE_SIZING } from '../apps/web/src/components/services/container-image-deploy-model';
import { newServiceSummary } from '../apps/web/src/components/services/deploy-target';
import { GitHubDeployForm } from '../apps/web/src/components/services/github-deploy-form';
import {
  DEFAULT_EXPOSURE, EXPOSURE_OPTIONS, PUBLIC_ACCESS_STATEMENT, exposureFromSpec, exposureSpec, keptExposureSentence, parseExposure,
  publicExposureGate, turnsPublicOn,
} from '../apps/web/src/components/services/service-exposure';
import { parseServiceSpec } from '../packages/core/src/managed-resources';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  resetProjectAccessCache();
});

const WITHOUT_PUBLIC = ALL_CHECKED_PERMISSIONS.filter(permission => permission !== 'run.services.setIamPolicy');
const NO_PUBLIC_REASON = "Your Google account doesn't have run.services.setIamPolicy in Demo.";

/** Stubs fetch: the Google account check answers with `granted`; everything else goes to `handler`. */
function stubFetch(granted: readonly string[], handler: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    if (String(url).includes('/api/cloud-targets/') && String(url).includes('/access')) {
      return Response.json({ project: { cloudTargetId: 't-1', projectId: 'demo', name: 'Demo' }, access: summarizeProjectAccess('demo', granted, 'you@example.com') });
    }
    return handler(url, init);
  }));
}

describe('exposure model', () => {
  it('maps the three choices onto the stored spec and back; Authenticated is the default', () => {
    expect(DEFAULT_EXPOSURE).toBe('authenticated');
    expect(EXPOSURE_OPTIONS.map(option => option.id)).toEqual(['internal', 'authenticated', 'public']);
    expect(exposureSpec('internal')).toEqual({ ingress: 'private' });
    expect(exposureSpec('authenticated')).toEqual({ ingress: 'public' });
    expect(exposureSpec('public')).toEqual({ ingress: 'public', allowUnauthenticated: true });
    for (const exposure of ['internal', 'authenticated', 'public'] as const) {
      // Round trip through the server's parser too: what is stored reads back the same.
      const stored = parseServiceSpec({ name: 'web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi',
        minInstances: 0, maxInstances: 3, ...exposureSpec(exposure) });
      expect(exposureFromSpec(stored)).toBe(exposure);
    }
    // Specs stored before the flag existed keep reading as they did.
    expect(exposureFromSpec({ ingress: 'public' })).toBe('authenticated');
    expect(exposureFromSpec({ ingress: 'public', allowUnauthenticated: false })).toBe('authenticated');
    expect(exposureFromSpec({ ingress: 'private' })).toBe('internal');
    expect(exposureFromSpec({})).toBeNull();
    expect(() => parseServiceSpec({ name: 'web', port: 8080, cpuPreset: '1', memoryPreset: '512Mi',
      minInstances: 0, maxInstances: 3, ingress: 'private', allowUnauthenticated: true })).toThrow(/Public service must accept traffic from the internet/);
    expect(parseExposure('everyone')).toBeNull();
    // The image source creates the service with the same default.
    expect(buildServiceSpec('web', DEFAULT_SERVICE_SIZING).ingress).toBe(exposureSpec(DEFAULT_EXPOSURE).ingress);
    expect(buildServiceSpec('web', DEFAULT_SERVICE_SIZING)).not.toHaveProperty('allowUnauthenticated');
    expect(buildServiceRequest('web', DEFAULT_SERVICE_SIZING, 'public', true)).toMatchObject({
      ingress: 'public', allowUnauthenticated: true, confirmPublicAccess: true,
    });
    expect(buildServiceRequest('web', DEFAULT_SERVICE_SIZING, 'public', false)).not.toHaveProperty('confirmPublicAccess');
    expect(buildServiceRequest('web', DEFAULT_SERVICE_SIZING, 'internal', true)).toMatchObject({ ingress: 'private' });
  });

  it('gates Public on run.services.setIamPolicy and asks to confirm only when turning it on', () => {
    expect(EXPOSURE_OPTIONS.every(option => !('unavailableReason' in option))).toBe(true);
    const asked: string[] = [];
    expect(publicExposureGate(permission => { asked.push(permission); return null; })).toBeNull();
    expect(asked).toEqual(['run.services.setIamPolicy']);
    expect(publicExposureGate(() => NO_PUBLIC_REASON)).toBe(NO_PUBLIC_REASON);
    expect(PUBLIC_ACCESS_STATEMENT).toMatch(/^Anyone on the internet can open this/);
    expect(turnsPublicOn('public', null)).toBe(true);
    expect(turnsPublicOn('public', 'authenticated')).toBe(true);
    expect(turnsPublicOn('public', 'public')).toBe(false);
    expect(turnsPublicOn('internal', 'public')).toBe(false);
  });

  it('says who can reach it in plain words in Review', () => {
    expect(newServiceSummary({ name: 'web', exposure: 'internal', minInstances: 0, maxInstances: 3, promote: true }))
      .toBe("Creates a new internal service web: reachable only from inside the project's network. Scales 0–3 instances and sends 100% of traffic to the new revision.");
    expect(newServiceSummary({ name: 'web', exposure: 'authenticated', minInstances: 0, maxInstances: 3, promote: true }))
      .toMatch(/^Creates a new authenticated service web: reachable from the internet, but only by callers with Google Cloud permission/);
    expect(keptExposureSentence('web', 'internal')).toBe("Who can reach web stays the same: internal, reachable only from inside the project's network.");
    expect(newServiceSummary({ name: 'web', exposure: 'public', minInstances: 0, maxInstances: 3, promote: true }))
      .toMatch(/^Creates a new public service web: reachable by anyone on the internet, without signing in\./);
    expect(keptExposureSentence('web', 'public')).toBe('Who can reach web stays the same: public, reachable by anyone on the internet, without signing in.');
  });
});

function exposureRadios() {
  const group = screen.getByRole('group', { name: 'Who can reach it' });
  return {
    group,
    internal: within(group).getByRole<HTMLInputElement>('radio', { name: /^Internal/ }),
    authenticated: within(group).getByRole<HTMLInputElement>('radio', { name: /^Authenticated/ }),
    public: within(group).getByRole<HTMLInputElement>('radio', { name: /^Public/ }),
  };
}

describe('container image source', () => {
  it('shows the choice in step 3 with Authenticated selected, and Internal creates an internal-only service', async () => {
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    stubFetch(WITHOUT_PUBLIC, (url, init) => {
      posts.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
      return Response.json({ error: 'stop here' }, { status: 400 });
    });
    render(<ContainerImageDeploy environmentId="env-1" cloudTargetId="t-1" pollIntervalMs={1} />);
    const radios = exposureRadios();
    expect(radios.authenticated.checked).toBe(true);
    expect(screen.getByTestId('deploy-summary').textContent).toMatch(/^Creates a new authenticated service/);
    // Without the permission, Public stays visible but gated with Google's permission as the reason.
    expect(radios.public.disabled).toBe(true);
    expect(await within(radios.group).findByText(NO_PUBLIC_REASON)).toBeTruthy();

    fireEvent.click(radios.internal);
    expect(screen.getByTestId('deploy-summary').textContent).toMatch(/^Creates a new internal service/);
    fireEvent.change(screen.getByLabelText(/^Image to deploy$/), {
      target: { value: `us-docker.pkg.dev/p/r/web@sha256:${'a'.repeat(64)}` },
    });
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].url).toBe('/api/environments/env-1/services');
    expect(posts[0].body).toMatchObject({ name: 'web', ingress: 'private' });
    expect(posts[0].body).not.toHaveProperty('allowUnauthenticated');
  });

  it('with the permission, Public can be chosen only after confirming who can open it', async () => {
    const posts: Array<{ url: string; body: Record<string, unknown> }> = [];
    stubFetch(ALL_CHECKED_PERMISSIONS, (url, init) => {
      posts.push({ url, body: JSON.parse(String(init?.body ?? '{}')) });
      return Response.json({ error: 'stop here' }, { status: 400 });
    });
    render(<ContainerImageDeploy environmentId="env-1" cloudTargetId="t-1" pollIntervalMs={1} />);
    const radios = exposureRadios();
    await waitFor(() => expect(radios.public.disabled).toBe(false));
    expect(screen.queryByTestId('public-confirmation')).toBeNull();
    fireEvent.click(radios.public);
    expect(screen.getByTestId('deploy-summary').textContent).toMatch(/^Creates a new public service .*: reachable by anyone on the internet, without signing in/);
    const confirm = within(screen.getByTestId('public-confirmation')).getByRole<HTMLInputElement>('checkbox', { name: /Anyone on the internet can open this/ });
    expect(confirm.checked).toBe(false);
    fireEvent.change(screen.getByLabelText(/^Image to deploy$/), {
      target: { value: `us-docker.pkg.dev/p/r/web@sha256:${'a'.repeat(64)}` },
    });
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deploy' }).disabled).toBe(true);
    fireEvent.click(confirm);
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    await waitFor(() => expect(posts).toHaveLength(1));
    expect(posts[0].body).toMatchObject({ name: 'web', ingress: 'public', allowUnauthenticated: true, confirmPublicAccess: true });
  });

  it('shows the current exposure of an existing service and does not offer to change it', () => {
    render(<ContainerImageDeploy environmentId="env-1" cloudTargetId="t-1" target={{ id: 'svc-1', name: 'web', exposure: 'internal' }} />);
    expect(screen.queryByRole('group', { name: 'Who can reach it' })).toBeNull();
    expect(screen.getByTestId('current-exposure').textContent).toMatch(/^Who can reach web stays the same: internal/);
    expect(screen.getByTestId('deploy-exposure').textContent).toMatch(/stays the same/);
  });
});

function githubHandler(submissions: Array<Record<string, unknown>>) {
  return (url: string, init?: RequestInit) => {
    if (url.endsWith('/github-deploy')) {
      submissions.push(JSON.parse(String(init?.body)));
      return Response.json({ resourceId: 'svc' }, { status: 202 });
    }
    const params = new URL(url, 'https://soldeck.example').searchParams;
    if (params.has('repositoryId')) return Response.json({ items: ['main'] });
    if (params.has('installationId')) return Response.json({ items: [{ id: '51', name: 'octocat/api', private: false, defaultBranch: 'main' }] });
    return Response.json({ available: true, installations: [{ id: '42', accountLogin: 'octocat' }] });
  };
}

describe('GitHub source', () => {
  it('has the same choice and default, says it in Review, and sends it', async () => {
    const submissions: Array<Record<string, unknown>> = [];
    stubFetch(ALL_CHECKED_PERMISSIONS, githubHandler(submissions));
    render(<GitHubDeployForm environmentId="env-1" cloudTargetId="t-1" canInstall />);
    const radios = exposureRadios();
    expect(radios.authenticated.checked).toBe(true);
    await waitFor(() => expect(radios.public.disabled).toBe(false));
    expect(screen.getByTestId('deploy-summary').textContent).toMatch(/^Creates a new authenticated service/);
    expect(screen.getByTestId('deploy-summary').textContent).not.toMatch(/public/);

    // The owner part is hidden by default; the repository name stays readable.
    await screen.findByRole('option', { name: '•••••••/api' });
    fireEvent.change(screen.getByRole('combobox', { name: 'GitHub repository' }), { target: { value: '51' } });
    fireEvent.click(radios.public);
    expect(screen.getByTestId('deploy-summary').textContent).toMatch(/^Creates a new public service api: reachable by anyone on the internet/);
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deploy' })).toBeTruthy());
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deploy' }).disabled).toBe(true);
    fireEvent.click(within(screen.getByTestId('public-confirmation')).getByRole('checkbox', { name: /Anyone on the internet can open this/ }));
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deploy' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    await waitFor(() => expect(submissions).toHaveLength(1));
    expect(submissions[0]).toMatchObject({ exposure: 'public', confirmPublicAccess: true });
  });

  it('sends the default, Authenticated, when nothing is changed, and gates Public without run.services.setIamPolicy', async () => {
    const submissions: Array<Record<string, unknown>> = [];
    stubFetch(WITHOUT_PUBLIC, githubHandler(submissions));
    render(<GitHubDeployForm environmentId="env-1" cloudTargetId="t-1" canInstall={false} />);
    expect(exposureRadios().public.disabled).toBe(true);
    expect(await within(exposureRadios().group).findByText(NO_PUBLIC_REASON)).toBeTruthy();
    // The owner part is hidden by default; the repository name stays readable.
    await screen.findByRole('option', { name: '•••••••/api' });
    fireEvent.change(screen.getByRole('combobox', { name: 'GitHub repository' }), { target: { value: '51' } });
    await waitFor(() => expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Deploy' }).disabled).toBe(false));
    fireEvent.click(screen.getByRole('button', { name: 'Deploy' }));
    await waitFor(() => expect(submissions).toHaveLength(1));
    expect(submissions[0].exposure).toBe('authenticated');
    expect(submissions[0]).not.toHaveProperty('confirmPublicAccess');
  });
});
