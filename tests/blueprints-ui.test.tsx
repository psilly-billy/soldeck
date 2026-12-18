// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { BLUEPRINT_CATALOG } from '../packages/core/src/blueprints';
import type { BlueprintTargetOptions } from '../apps/web/src/blueprint-targets';
import { BlueprintsClient } from '../apps/web/src/app/blueprints/blueprints-client';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { accessAnswer, allBut, deniedReason } from './project-access-fixtures';

const pushMock = vi.fn();

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { 'content-type': 'application/json' },
  });
}

const sampleOptions: BlueprintTargetOptions = {
  targets: [
    {
      id: 'target-1',
      projectId: 'proj-alpha',
      displayName: 'Alpha',
      defaultEnvironmentId: 'env-alpha-default',
      environments: [
        { id: 'env-alpha-default', applicationId: 'app-1', applicationName: 'proj-alpha', name: 'default', protectionTier: 'standard' },
        { id: 'env-alpha-prod', applicationId: 'app-1', applicationName: 'proj-alpha', name: 'prod', protectionTier: 'protected' },
      ],
    },
    {
      id: 'target-2',
      projectId: 'proj-beta',
      displayName: 'Beta',
      defaultEnvironmentId: null,
      environments: [],
    },
  ],
};

beforeEach(() => {
  pushMock.mockReset();
});

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('Standalone BlueprintsClient & BlueprintLaunchSheet', () => {
  it('renders every blueprint, filters by category, selects project/environment, previews, and launches to Activity', async () => {
    vi.useFakeTimers();

    const launchedUrls: string[] = [];
    const previewBodies: Array<{ requestId?: string }> = [];
    const launchBodies: Array<{ requestId?: string }> = [];
    const fetchMock = vi.fn((input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url === '/api/blueprints') {
        return Promise.resolve(jsonResponse({ blueprints: BLUEPRINT_CATALOG }));
      }
      if (url.includes('/access')) return Promise.resolve(jsonResponse(accessAnswer()));
      if (url.endsWith('/blueprints/preview')) {
        const body = JSON.parse(String(init?.body)) as { params: { stackPrefix: string }; requestId?: string };
        previewBodies.push(body);
        return Promise.resolve(jsonResponse({
          blueprint: BLUEPRINT_CATALOG[0],
          resources: [{
            key: 'web',
            resourceType: 'service',
            spec: {
              name: `${body.params.stackPrefix}-web`,
              port: 8080,
              ingress: 'private',
              cpuPreset: '1',
              memoryPreset: '512Mi',
              minInstances: 0,
              maxInstances: 3,
              computeDriver: 'cloud_run',
            },
          }],
          canLaunch: true,
          blockers: [],
          // As the server sends it: the estimate of these resources in the project's region.
          cost: { region: 'europe-west1', pricesAsOf: '2026-12-10', resources: [], totalMonthlyUsd: 0, incomplete: false },
        }));
      }
      if (url.endsWith('/blueprints') && init?.method === 'POST') {
        launchedUrls.push(url);
        launchBodies.push(JSON.parse(String(init.body)));
        return Promise.resolve(jsonResponse({ launchId: 'l-1', change: { id: 'c-1' }, resources: [], replayed: false }, 202));
      }
      return Promise.resolve(jsonResponse({}));
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<BlueprintsClient options={sampleOptions} onNavigate={pushMock} />);
    await act(async () => { await Promise.resolve(); });

    // Disclaimer appears once in the header, slugs are hidden on cards, and "Applications" category is labelled "Web apps"
    expect(screen.getAllByText(/Some blueprints deploy a ready-made app; others set up infrastructure for your own code\./i)).toHaveLength(1);
    expect(screen.queryByText('web-app-postgres')).toBeNull();
    expect(screen.getByRole('button', { name: 'Web apps' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Applications' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'Content' })).toBeNull();
    expect(screen.queryByRole('button', { name: 'AI' })).toBeNull();
    expect(screen.getAllByRole('button', { name: /Configure & launch/i })).toHaveLength(BLUEPRINT_CATALOG.length);
    expect(screen.queryByText(/WordPress/)).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'Analytics' }));
    expect(screen.getByText('Self-hosted analytics')).toBeTruthy();
    expect(screen.queryByText('Web app with PostgreSQL')).toBeNull();

    fireEvent.click(screen.getByRole('button', { name: 'All' }));
    expect(screen.getByRole('heading', { level: 1, name: 'Blueprints' })).toBeTruthy();
    fireEvent.click(screen.getAllByRole('button', { name: /Configure & launch/i })[0]);
    expect(screen.getByText(/Soldeck prepares a preview of changes for these resources/i)).toBeTruthy();
    expect(screen.queryByText(/OpenTofu/i)).toBeNull();

    // Default project and environment are preselected; options omit internal Application name
    const projectSelect = screen.getByLabelText('Destination GCP project') as HTMLSelectElement;
    const envSelect = screen.getByLabelText('Destination Environment') as HTMLSelectElement;
    expect(projectSelect.value).toBe('target-1');
    expect(envSelect.value).toBe('env-alpha-default');
    expect([...envSelect.options].map(option => option.text)).toEqual([
      'default',
      'prod (Protected)',
    ]);

    // A Protected environment is never blocked: it previews and waits for the typed confirmation.
    fireEvent.change(envSelect, { target: { value: 'env-alpha-prod' } });
    expect(screen.getByText(/Protected Environment: Soldeck shows a preview of changes and waits for your typed confirmation/)).toBeTruthy();
    expect(screen.queryByText(/only a Soldeck administrator/)).toBeNull();

    // Switching to project with zero environments shows initialization link
    fireEvent.change(projectSelect, { target: { value: 'target-2' } });
    expect(screen.getByText(/This project has no environment yet/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Open proj-beta workspace/i })).toBeTruthy();

    // Switch back to Standard environment on target-1 and launch
    fireEvent.change(projectSelect, { target: { value: 'target-1' } });
    fireEvent.change(screen.getByLabelText('Name prefix'), { target: { value: 'demo' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });

    expect(screen.getByText('demo-web')).toBeTruthy();
    // A blueprint with a database offers point-in-time recovery, checked, with what it costs; the choice reaches the preview and the launch.
    const pitr = screen.getByRole('checkbox', { name: /Point-in-time recovery/ }) as HTMLInputElement;
    expect(pitr.checked).toBe(true);
    expect(screen.getByText(/Google keeps the recovery logs at no extra charge/)).toBeTruthy();
    fireEvent.click(pitr);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect((previewBodies.at(-1) as { params?: { pointInTimeRecovery?: boolean } }).params?.pointInTimeRecovery).toBe(false);
    // Before launching: what it costs a month (a service at zero instances is charged by use).
    const cost = screen.getByRole('region', { name: 'Approximate monthly cost' });
    expect(cost.textContent).toContain('charged by use');
    expect(cost.textContent).toContain('for europe-west1');
    const launchBtn = screen.getByRole('button', { name: /Launch blueprint/i }) as HTMLButtonElement;
    expect(launchBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(launchBtn);
      await Promise.resolve();
    });

    expect(launchedUrls).toEqual(['/api/environments/env-alpha-default/blueprints']);
    // The preview was made for the launch's requestId, so it named exactly what the launch creates (bucket names end in it).
    expect(previewBodies.at(-1)?.requestId).toMatch(/^[0-9a-f-]{36}$/);
    expect(launchBodies[0]?.requestId).toBe(previewBodies.at(-1)?.requestId);
    expect((launchBodies[0] as { params?: { pointInTimeRecovery?: boolean } }).params?.pointInTimeRecovery).toBe(false);
    expect(pushMock).toHaveBeenCalledWith('/projects/target-1/environments/env-alpha-default?tab=activity');
  });

  it('preselects the project and environment passed from Deploy → From a template and shows a context bar with Back link', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse({ blueprints: BLUEPRINT_CATALOG }))));
    const { rerender } = render(
      <BlueprintsClient options={sampleOptions} initialTargetId="target-1" initialEnvironmentId="env-alpha-prod" onNavigate={pushMock} />,
    );
    await act(async () => { await Promise.resolve(); });
    const context = screen.getByRole('region', { name: 'Launch context' });
    expect(context.textContent).toContain('Launching into proj-alpha / prod');
    expect(screen.getByRole('link', { name: 'Back to workspace' }).getAttribute('href'))
      .toBe('/projects/target-1/environments/env-alpha-prod');

    // When opened from Deploy (`from=deploy`), Back links back to Deploy.
    rerender(
      <BlueprintsClient options={sampleOptions} initialTargetId="target-1" initialEnvironmentId="env-alpha-prod" from="deploy" onNavigate={pushMock} />,
    );
    expect(screen.getByRole('link', { name: 'Back to Deploy' }).getAttribute('href'))
      .toBe('/projects/target-1/environments/env-alpha-prod/deploy');

    fireEvent.click(screen.getAllByRole('button', { name: /Configure & launch/i })[0]);
    expect((screen.getByLabelText('Destination GCP project') as HTMLSelectElement).value).toBe('target-1');
    expect((screen.getByLabelText('Destination Environment') as HTMLSelectElement).value).toBe('env-alpha-prod');
    // The Protected environment previews first; nothing is blocked by a Soldeck role.
    expect(screen.getByText(/Protected Environment: Soldeck shows a preview of changes/)).toBeTruthy();
  });

  it('ignores a preselected environment that belongs to another project', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse({ blueprints: BLUEPRINT_CATALOG }))));
    render(<BlueprintsClient options={sampleOptions} initialTargetId="target-2" initialEnvironmentId="env-alpha-prod" onNavigate={pushMock} />);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getAllByRole('button', { name: /Configure & launch/i })[0]);
    expect((screen.getByLabelText('Destination GCP project') as HTMLSelectElement).value).toBe('target-2');
    expect(screen.queryByLabelText('Destination Environment')).toBeNull();
  });

  it('adds a neutral disambiguator when two environments in the same project share a name', async () => {
    vi.stubGlobal('fetch', vi.fn(() => Promise.resolve(jsonResponse({ blueprints: BLUEPRINT_CATALOG }))));
    const duplicateOptions: BlueprintTargetOptions = {
      targets: [{
        id: 'target-dup',
        projectId: 'proj-dup',
        displayName: 'Dup',
        defaultEnvironmentId: 'env-11111111',
        environments: [
          { id: 'env-11111111', applicationId: 'app-1', applicationName: 'proj-dup', name: 'default', protectionTier: 'standard' },
          { id: 'env-22222222', applicationId: 'app-2', applicationName: 'legacy-group', name: 'default', protectionTier: 'protected' },
        ],
      }],
    };
    render(<BlueprintsClient options={duplicateOptions} onNavigate={pushMock} />);
    await act(async () => { await Promise.resolve(); });

    fireEvent.click(screen.getAllByRole('button', { name: /Configure & launch/i })[0]);
    const envSelect = screen.getByLabelText('Destination Environment') as HTMLSelectElement;
    const labels = [...envSelect.options].map(option => option.text);
    expect(labels).toEqual([
      'default (env-1111)',
      'default (legacy-group) (Protected)',
    ]);
    expect(labels.join(' ')).not.toMatch(/application/i);
  });
  it('defaults the main service to Authenticated and offers Public only to an account that may make services public, after confirming', async () => {
    vi.useFakeTimers();
    const previews: Array<{ params: Record<string, unknown> }> = [];
    const launches: Array<Record<string, unknown>> = [];
    let granted = allBut('run.services.setIamPolicy');
    vi.stubGlobal('fetch', vi.fn((input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/access')) return Promise.resolve(jsonResponse(accessAnswer({ granted })));
      if (url === '/api/blueprints') return Promise.resolve(jsonResponse({ blueprints: BLUEPRINT_CATALOG }));
      if (url.endsWith('/blueprints/preview')) {
        previews.push(JSON.parse(String(init?.body)));
        return Promise.resolve(jsonResponse({ blueprint: BLUEPRINT_CATALOG[0], resources: [], canLaunch: true, blockers: [] }));
      }
      if (url.endsWith('/blueprints') && init?.method === 'POST') {
        launches.push(JSON.parse(String(init.body)));
        return Promise.resolve(jsonResponse({ launchId: 'l-1', change: { id: 'c-1' }, resources: [], replayed: false }, 202));
      }
      return Promise.resolve(jsonResponse({ error: 'Not checked' }, 503));
    }));

    // Without run.services.setIamPolicy: Authenticated chosen and Public shown but unavailable, with the reason.
    render(<BlueprintsClient options={sampleOptions} onNavigate={pushMock} />);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getAllByRole('button', { name: /Configure & launch/i })[0]);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    expect((screen.getByRole('radio', { name: /Authenticated/ }) as HTMLInputElement).checked).toBe(true);
    expect((screen.getByRole('radio', { name: /Public/ }) as HTMLInputElement).disabled).toBe(true);
    expect(screen.getByText(deniedReason('run.services.setIamPolicy', 'Alpha'))).toBeTruthy();
    fireEvent.change(screen.getByLabelText('Name prefix'), { target: { value: 'demo' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(previews.at(-1)?.params).toMatchObject({ stackPrefix: 'demo', exposure: 'authenticated' });
    cleanup();
    resetProjectAccessCache();
    granted = allBut();

    // With the permission, Public can be chosen, but launching waits for the confirmation.
    render(<BlueprintsClient options={sampleOptions} onNavigate={pushMock} />);
    await act(async () => { await Promise.resolve(); });
    fireEvent.click(screen.getAllByRole('button', { name: /Configure & launch/i })[0]);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    fireEvent.change(screen.getByLabelText('Name prefix'), { target: { value: 'demo' } });
    fireEvent.click(screen.getByRole('radio', { name: /Public/ }));
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(previews.at(-1)?.params).toMatchObject({ exposure: 'public' });
    const launch = screen.getByRole('button', { name: /Launch blueprint/i }) as HTMLButtonElement;
    expect(launch.disabled).toBe(true);
    fireEvent.click(screen.getByRole('checkbox', { name: /Anyone on the internet can open this service without signing in/ }));
    expect(launch.disabled).toBe(false);
    await act(async () => {
      fireEvent.click(launch);
      await Promise.resolve();
    });
    expect(launches).toEqual([expect.objectContaining({
      blueprintId: BLUEPRINT_CATALOG[0].id, params: expect.objectContaining({ exposure: 'public' }), confirmPublicAccess: true,
    })]);
  });

  it('shows n8n\'s idle choice, webhook exposure note, proxy command while Authenticated, and Public risk', async () => {
    vi.useFakeTimers();
    const previewBodies: Array<{ params?: Record<string, unknown> }> = [];
    vi.stubGlobal('fetch', vi.fn((input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (url.includes('/access')) return Promise.resolve(jsonResponse(accessAnswer({ granted: allBut() })));
      if (url === '/api/blueprints') return Promise.resolve(jsonResponse({ blueprints: BLUEPRINT_CATALOG }));
      if (url.endsWith('/blueprints/preview')) {
        previewBodies.push(JSON.parse(String(init?.body)));
        return Promise.resolve(jsonResponse({ blueprint: BLUEPRINT_CATALOG[0], resources: [], canLaunch: true, blockers: [] }));
      }
      return Promise.resolve(jsonResponse({ error: 'Not checked' }, 503));
    }));
    render(<BlueprintsClient options={sampleOptions} onNavigate={pushMock} />);
    await act(async () => { await Promise.resolve(); });
    const n8nIndex = BLUEPRINT_CATALOG.findIndex(blueprint => blueprint.id === 'n8n-automation');
    fireEvent.click(screen.getAllByRole('button', { name: /Configure & launch/i })[n8nIndex]);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    fireEvent.change(screen.getByLabelText('Name prefix'), { target: { value: 'demo' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });

    const keepRunning = screen.getByRole('radio', { name: /Keep it running, so schedules and triggers work/ }) as HTMLInputElement;
    const stopIdle = screen.getByRole('radio', { name: /Stop when idle \(cheaper; schedules and triggers do not run while it is stopped\)/ }) as HTMLInputElement;
    expect(keepRunning.checked).toBe(true);
    expect(stopIdle.checked).toBe(false);
    expect(previewBodies.at(-1)?.params).toMatchObject({ keepRunning: true });
    expect(screen.getByText(/Outside webhook senders need Public; the n8n editor then relies on n8n's own login/)).toBeTruthy();
    expect(screen.getByText(/Soldeck sets N8N_WEBHOOK_URL and N8N_EDITOR_BASE_URL to the service's address/)).toBeTruthy();

    fireEvent.click(stopIdle);
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });
    expect(previewBodies.at(-1)?.params).toMatchObject({ keepRunning: false });

    expect(screen.getByLabelText('Database tier')).toBeTruthy();
    const command = screen.getByTestId('blueprint-proxy-command');
    expect(command.textContent).toMatch(/^gcloud run services proxy demo-n8n --region=<region> --project=/);
    expect(screen.getByText(/Through the proxy, open n8n and create its owner account/)).toBeTruthy();
    expect(screen.queryByText(/Open the service address/)).toBeNull();

    fireEvent.click(screen.getByRole('radio', { name: /Public/ }));
    expect(screen.getByTestId('public-app-warning').textContent).toMatch(/anyone who finds the address can claim it/);
    expect(screen.queryByTestId('blueprint-proxy-command')).toBeNull();
    expect(screen.getByText(/Open the service address at once and create n8n's owner account/)).toBeTruthy();
  });

  it('masks --project=<id> in the proxy command even when the stack prefix equals the project ID', async () => {
    vi.useFakeTimers();
    const acmeOptions = {
      ...sampleOptions,
      targets: [{ ...sampleOptions.targets[0], projectId: 'acme' }],
    };
    vi.stubGlobal('fetch', vi.fn((input: string | URL) => {
      const url = String(input);
      if (url.includes('/access')) return Promise.resolve(jsonResponse(accessAnswer({ granted: allBut() })));
      if (url === '/api/blueprints') return Promise.resolve(jsonResponse({ blueprints: BLUEPRINT_CATALOG }));
      if (url.endsWith('/blueprints/preview')) {
        return Promise.resolve(jsonResponse({ blueprint: BLUEPRINT_CATALOG[0], resources: [], canLaunch: true, blockers: [] }));
      }
      return Promise.resolve(jsonResponse({ error: 'Not checked' }, 503));
    }));
    const { SensitiveProvider } = await import('@/components/sensitive');
    render(
      <SensitiveProvider initialPreferences={{ hideSensitive: true, hideProjectIds: true }}>
        <BlueprintsClient options={acmeOptions} onNavigate={pushMock} />
      </SensitiveProvider>,
    );
    await act(async () => { await Promise.resolve(); });
    const n8nIndex = BLUEPRINT_CATALOG.findIndex(blueprint => blueprint.id === 'n8n-automation');
    fireEvent.click(screen.getAllByRole('button', { name: /Configure & launch/i })[n8nIndex]);
    await act(async () => { await vi.advanceTimersByTimeAsync(10); });
    fireEvent.change(screen.getByLabelText('Name prefix'), { target: { value: 'acme' } });
    await act(async () => { await vi.advanceTimersByTimeAsync(250); });

    const command = screen.getByTestId('blueprint-proxy-command').textContent ?? '';
    expect(command).toContain('gcloud run services proxy acme-n8n --region=<region> --project=');
    expect(command).not.toContain('--project=acme');
  });
});
