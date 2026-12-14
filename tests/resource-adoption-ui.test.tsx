// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ExternalResource, ManagedResource, OwnershipChange } from '../packages/core/src';
import { OwnershipChangeSheet } from '../apps/web/src/components/services/ownership-change-sheet';
import { liveItemFromOwnershipChange, unifyResources } from '../apps/web/src/components/workspace/model';
import { adoptionEnvironmentOptions } from '../apps/web/src/components/workspace/adoption-targets';

const envStandard = { id: '11111111-1111-4111-8111-111111111111', name: 'staging', protectionTier: 'standard' as const };
const envProtected = { id: '22222222-2222-4222-8222-222222222222', name: 'production', protectionTier: 'protected' as const };

function makeChange(overrides: Partial<OwnershipChange> = {}): OwnershipChange {
  return {
    id: '33333333-3333-4333-8333-333333333333',
    organizationId: '00000000-0000-4000-8000-000000000001',
    environmentId: envStandard.id,
    cloudTargetId: '44444444-4444-4444-8444-444444444444',
    action: 'adopt',
    status: 'awaiting_confirmation',
    identity: { projectId: 'example-project', region: 'us-central1', nativeName: 'billing-api' },
    managedResourceId: '55555555-5555-4555-8555-555555555555',
    externalResourceId: '66666666-6666-4666-8666-666666666666',
    preview: {
      identity: { projectId: 'example-project', region: 'us-central1', nativeName: 'billing-api' },
      stateAddress: 'google_cloud_run_v2_service.adopted',
      spec: {
        name: 'billing-api',
        computeDriver: 'cloud_run',
        port: 8080,
        cpuPreset: '1',
        memoryPreset: '512Mi',
        minInstances: 0,
        maxInstances: 5,
        maxConcurrency: 80,
        ingress: 'public',
      },
      dependencies: [
        {
          resourceType: 'database',
          nativeName: 'example-project:us-central1:billing-db',
          resolution: 'resolved',
          externalResourceId: '77777777-7777-4777-8777-777777777777',
          consoleUrl: 'https://console.cloud.google.com/sql/instances/billing-db',
        },
        {
          resourceType: 'secret',
          nativeName: 'billing-api-key',
          resolution: 'unread',
          consoleUrl: 'https://console.cloud.google.com/security/secret-manager/secret/billing-api-key',
        },
      ],
      limitations: [
        { field: 'template.containers[0].image', severity: 'preserved', explanation: 'Container image remains externally configured.' },
      ],
      canConfirm: true,
      imports: 1,
      forgets: 0,
      diff: { toCreate: 0, toUpdate: 0, toDestroy: 0, toReplace: 0 },
    },
    previewDigest: 'digest-abc',
    expiresAt: '2026-12-02T15:00:00.000Z',
    createdAt: '2026-12-02T14:45:00.000Z',
    completedAt: null,
    errorMessage: null,
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('OwnershipChangeSheet & workspace adoption model', () => {
  it('from the project level offers every Environment of the project and adopts into the one chosen', async () => {
    // The project area has no single Environment: the sheet gets all of them, preselecting the one in context.
    const { options, defaultEnvironmentId } = adoptionEnvironmentOptions([envStandard, envProtected], envStandard, envProtected.id);
    expect(options.map(env => env.id)).toEqual([envStandard.id, envProtected.id]);
    expect(defaultEnvironmentId).toBe(envProtected.id);
    expect(adoptionEnvironmentOptions([envStandard, envProtected], envStandard, 'not-in-project').defaultEnvironmentId).toBe(envStandard.id);
    expect(adoptionEnvironmentOptions(null, envProtected).options).toEqual([envProtected]);

    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(makeChange({ status: 'planning' })));
    vi.stubGlobal('fetch', fetchMock);
    render(
      <OwnershipChangeSheet
        open onOpenChange={vi.fn()} action="adopt" resourceId="66666666-6666-4666-8666-666666666666"
        serviceName="billing-api" region="us-central1" environments={options} defaultEnvironmentId={envProtected.id}
      />,
    );
    const select = screen.getByLabelText<HTMLSelectElement>('Target Environment');
    expect([...select.options].map(option => option.value)).toEqual([envStandard.id, envProtected.id]);
    expect(select.value).toBe(envProtected.id);
    fireEvent.change(select, { target: { value: envStandard.id } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview adoption' })); });
    const [url, init] = fetchMock.mock.calls[0];
    expect(String(url)).toBe('/api/external-resources/66666666-6666-4666-8666-666666666666/adoption-preview');
    expect(JSON.parse(String(init?.body))).toMatchObject({ environmentId: envStandard.id });
  });

  it('with one Environment, still says where the service goes (read-only, nothing to choose)', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(makeChange({ status: 'planning' })));
    vi.stubGlobal('fetch', fetchMock);
    render(
      <OwnershipChangeSheet
        open onOpenChange={vi.fn()} action="adopt" resourceId="66666666-6666-4666-8666-666666666666"
        serviceName="billing-api" region="us-central1" environments={[envStandard]}
      />,
    );
    const shown = screen.getByTestId('adoption-target-environment');
    expect(shown.textContent).toContain('Target Environment');
    expect(shown.textContent).toContain('staging');
    expect(screen.queryByRole('combobox')).toBeNull();
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview adoption' })); });
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({ environmentId: envStandard.id });
  });

  it('with one Environment, shows the Environment the request names, also when the given default is not one of the listed', async () => {
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async () => Response.json(makeChange({ status: 'planning' })));
    vi.stubGlobal('fetch', fetchMock);
    render(
      <OwnershipChangeSheet
        open onOpenChange={vi.fn()} action="adopt" resourceId="66666666-6666-4666-8666-666666666666"
        serviceName="billing-api" region="us-central1" environments={[envStandard]} defaultEnvironmentId={envProtected.id}
      />,
    );
    expect(screen.getByTestId('adoption-target-environment').textContent).toContain(envStandard.name);
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Preview adoption' })); });
    expect(JSON.parse(String(fetchMock.mock.calls[0]![1]?.body))).toMatchObject({ environmentId: envStandard.id });
  });

  it('shows blockers and preservation limits without offering confirmation when unsupported', () => {
    const blocked = makeChange({
      preview: {
        ...makeChange().preview!,
        canConfirm: false,
        limitations: [
          { field: 'template.containers', severity: 'blocking', explanation: 'Multiple containers are not supported for adoption yet.' },
          { field: 'template.serviceAccount', severity: 'preserved', explanation: 'Runtime service account remains external.' },
        ],
      },
    });

    render(
      <OwnershipChangeSheet
        open
        onOpenChange={vi.fn()}
        action="adopt"
        resourceId={blocked.externalResourceId!}
        serviceName="billing-api"
        region="us-central1"
        environments={[envStandard]}
        existingChange={blocked}
      />,
    );

    expect(screen.getByText('Adoption blocked')).toBeTruthy();
    expect(screen.getByText(/Multiple containers are not supported/)).toBeTruthy();
    expect(screen.getByText(/Runtime service account remains external/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm adoption' })).toBeNull();
    expect(screen.getByRole('button', { name: 'Dismiss blocked preview' })).toBeTruthy();
  });

  it('requires exact environment name on Protected environments and prevents double-submit', async () => {
    let resolveConfirm!: (res: Response) => void;
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
      if (String(input).endsWith('/confirm')) {
        return new Promise<Response>(resolve => { resolveConfirm = resolve; });
      }
      return Response.json(makeChange({ environmentId: envProtected.id, status: 'succeeded' }));
    });
    vi.stubGlobal('fetch', fetchMock);

    const pending = makeChange({ environmentId: envProtected.id });
    render(
      <OwnershipChangeSheet
        open
        onOpenChange={vi.fn()}
        action="adopt"
        resourceId={pending.externalResourceId!}
        serviceName="billing-api"
        region="us-central1"
        environments={[envProtected]}
        existingChange={pending}
      />,
    );

    const confirmBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm adoption' });
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Type production to confirm'), { target: { value: 'production' } });
    expect(confirmBtn.disabled).toBe(false);

    fireEvent.click(confirmBtn);
    fireEvent.click(confirmBtn);
    expect(fetchMock).toHaveBeenCalledTimes(1);

    await act(async () => {
      resolveConfirm(Response.json(makeChange({ environmentId: envProtected.id, status: 'succeeded' })));
    });
    expect(screen.getByText('Service adopted')).toBeTruthy();
  });

  it('cancels the stale awaiting_confirmation preview before requesting a fresh preview', async () => {
    const calls: string[] = [];
    const fetchMock = vi.fn<typeof globalThis.fetch>().mockImplementation(async (input) => {
      const url = String(input);
      calls.push(url);
      if (url.endsWith('/confirm')) {
        return Response.json({ error: 'Preview is stale or expired.' }, { status: 409 });
      }
      if (url.endsWith('/cancel')) {
        return Response.json(makeChange({ status: 'cancelled' }));
      }
      if (url.endsWith('/adoption-preview')) {
        return Response.json(makeChange({ id: '99999999-9999-4999-8999-999999999999', status: 'planning' }), { status: 202 });
      }
      return Response.json(makeChange());
    });
    vi.stubGlobal('fetch', fetchMock);

    const { rerender } = render(
      <OwnershipChangeSheet
        open
        onOpenChange={vi.fn()}
        action="adopt"
        resourceId="66666666-6666-4666-8666-666666666666"
        serviceName="billing-api"
        region="us-central1"
        environments={[{ ...envProtected }]}
        existingChange={makeChange({ environmentId: envProtected.id })}
      />,
    );

    const input = screen.getByLabelText<HTMLInputElement>('Type production to confirm');
    fireEvent.change(input, { target: { value: 'production' } });

    // Re-rendering with a new inline environments array (like parent workspace polling) must NOT reset confirmation input or change.
    rerender(
      <OwnershipChangeSheet
        open
        onOpenChange={vi.fn()}
        action="adopt"
        resourceId="66666666-6666-4666-8666-666666666666"
        serviceName="billing-api"
        region="us-central1"
        environments={[{ ...envProtected }]}
        existingChange={makeChange({ environmentId: envProtected.id })}
      />,
    );
    expect(screen.getByLabelText<HTMLInputElement>('Type production to confirm').value).toBe('production');

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm adoption' }));
    });
    expect(screen.getByText('Preview is stale or expired')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Start new preview' }));
    });
    expect(calls.some(url => url.endsWith('/cancel'))).toBe(true);
    expect(calls.indexOf(calls.find(url => url.endsWith('/cancel'))!))
      .toBeLessThan(calls.indexOf(calls.find(url => url.endsWith('/adoption-preview'))!));
    expect(screen.getByText(/Inspecting live service/)).toBeTruthy();
  });

  it('keeps recovery_required visibly busy and offers the check to whoever opens it', () => {
    const recovery = makeChange({ status: 'recovery_required', errorMessage: 'State binding status is uncertain.' });
    render(
      <OwnershipChangeSheet
        open
        onOpenChange={vi.fn()}
        action="adopt"
        resourceId={recovery.externalResourceId!}
        serviceName="billing-api"
        region="us-central1"
        environments={[envStandard]}
        existingChange={recovery}
      />,
    );

    expect(screen.getByText('Check needed')).toBeTruthy();
    const reconcile = screen.getByRole('button', { name: 'Check again and continue' });
    expect(reconcile.getAttribute('aria-disabled')).not.toBe('true');
    expect(reconcile.closest('[data-gated]')).toBeNull();
  });

  it('renders Release distinctly from Delete and states the live service stays intact in GCP', () => {
    const release = makeChange({
      action: 'release',
      preview: {
        ...makeChange().preview!,
        imports: 0,
        forgets: 1,
        dependencies: [],
        limitations: [],
      },
    });

    render(
      <OwnershipChangeSheet
        open
        onOpenChange={vi.fn()}
        action="release"
        resourceId={release.managedResourceId}
        serviceName="billing-api"
        region="us-central1"
        environments={[envStandard]}
        existingChange={release}
      />,
    );

    expect(screen.getByText('Release ownership of billing-api')).toBeTruthy();
    expect(screen.getByText(/Forget 1 · Destroy 0/)).toBeTruthy();
    expect(screen.getByText(/stays running untouched in GCP/)).toBeTruthy();
    expect(screen.getByRole('button', { name: 'Confirm release' })).toBeTruthy();
    expect(screen.queryByRole('button', { name: /Delete/i })).toBeNull();
  });

  it('deduplicates adopted services by native identity and surfaces ownership changes in LiveActivity', () => {
    const adopted: ManagedResource = {
      id: '55555555-5555-4555-8555-555555555555',
      organizationId: '00000000-0000-4000-8000-000000000001',
      environmentId: envStandard.id,
      resourceType: 'service',
      computeDriver: 'cloud_run',
      name: 'billing-api',
      spec: { name: 'billing-api' },
      appliedSpec: { name: 'billing-api' },
      status: 'healthy',
      consoleUrl: 'https://console.cloud.google.com/run/detail/us-central1/billing-api',
      createdAt: '2026-12-02T14:50:00.000Z',
      updatedAt: '2026-12-02T14:50:00.000Z',
      adoption: {
        identity: { projectId: 'example-project', region: 'us-central1', nativeName: 'billing-api' },
        adoptedAt: '2026-12-02T14:50:00.000Z',
        dependencies: [],
        limitations: [],
      },
      releasedAt: null,
    };
    const duplicateExternal: ExternalResource = {
      id: '66666666-6666-4666-8666-666666666666',
      organizationId: adopted.organizationId,
      cloudTargetId: '44444444-4444-4444-8444-444444444444',
      projectId: 'example-project',
      cloudTargetDisplayName: 'Sandbox',
      resourceType: 'service',
      nativeName: 'billing-api',
      region: 'us-central1',
      status: 'active',
      ownership: 'external',
      metadata: {},
      consoleUrl: adopted.consoleUrl!,
      lastSyncedAt: '2026-12-02T14:50:00.000Z',
    };

    const rows = unifyResources([adopted], [duplicateExternal], [], 'us-central1');
    expect(rows).toHaveLength(1);
    expect(rows[0].origin).toBe('managed');
    expect(rows[0].adopted).toBe(true);

    const liveItem = liveItemFromOwnershipChange(makeChange({ status: 'recovery_required' }), envProtected);
    expect(liveItem.source).toBe('ownership');
    expect(liveItem.phase).toBe('recovery_required');
    expect(liveItem.title).toBe('Adopt Service billing-api');
  });
});
