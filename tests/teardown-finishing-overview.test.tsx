// @vitest-environment jsdom
/**
 * While a teardown waits for Google Cloud to release its free network ("Finishing teardown"), the
 * environment page says why where the user lands, and does not list the deleted resources as live.
 */
import { cleanup, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const { useWorkspaceMock } = vi.hoisted(() => ({ useWorkspaceMock: vi.fn() }));
vi.mock('@/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: useWorkspaceMock }));

import { teardownFinishingReason, type EnvironmentTeardownRun } from '../packages/core/src/audit-teardown';
import type { ManagedResource } from '../packages/core/src/index';
import { LiveActivityBar } from '../apps/web/src/components/workspace/live-activity';
import { liveItemFromTeardown, splitResourcesByEnvironment, type WorkspaceResource } from '../apps/web/src/components/workspace/model';
import { withoutTornDownResources } from '../apps/web/src/components/workspace/workspace-context-model';

const REASON = teardownFinishingReason(new Date('2026-12-18T15:40:00Z'));
const ENVIRONMENT = { name: 'staging', protectionTier: 'standard' as const };
const destroying: EnvironmentTeardownRun = {
  id: 'teardown-1', organizationId: 'org-1', environmentId: 'env-1', status: 'destroying', recoveryReason: null,
  destroyPreview: null, postAuditItems: [], remainingBillableCount: 0, errorMessage: null, createdAt: '2026-12-18T13:00:00Z', completedAt: null,
};
const finishing: EnvironmentTeardownRun = { ...destroying, status: 'recovery_required', recoveryReason: REASON };

const stepLabels = (run: EnvironmentTeardownRun) =>
  liveItemFromTeardown(run, ENVIRONMENT).steps.map(step => `${step.label}: ${step.state}`);

beforeEach(() => {
  vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
});

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('the live item of a teardown finishing by itself', () => {
  it('says it waits for Google rather than "Destroying", and carries the Danger zone\'s explanation', () => {
    expect(stepLabels(finishing)).toEqual(['Planning: done', 'Waiting for Google: current', 'Auditing: upcoming', 'Destroyed: upcoming']);
    expect(liveItemFromTeardown(finishing, ENVIRONMENT).note).toBe(REASON);
  });

  it('keeps "Destroying" and no note while the teardown really destroys', () => {
    expect(stepLabels(destroying)).toContain('Destroying: current');
    expect(liveItemFromTeardown(destroying, ENVIRONMENT).note).toBeNull();
    expect(liveItemFromTeardown({ ...finishing, recoveryReason: 'OpenTofu could not reach Google Cloud.' }, ENVIRONMENT).note).toBeNull();
  });

  it('shows the explanation next to "Finishing teardown" at the top of the environment page', () => {
    const item = liveItemFromTeardown(finishing, ENVIRONMENT);
    useWorkspaceMock.mockReturnValue({
      liveItems: [item], activeItems: [item], openActivity: vi.fn(), changes: [], scope: 'environment',
      target: { id: 'ct-1' }, environment: { id: 'env-1', ...ENVIRONMENT }, refresh: vi.fn(),
    });
    render(<LiveActivityBar />);
    const bar = screen.getByRole('region', { name: 'Live activity' });
    expect(bar.textContent).toContain('Finishing teardown');
    expect(bar.textContent).toContain('Waiting for Google');
    expect(bar.textContent).not.toContain('Destroying');
    expect(screen.getByText(REASON)).toBeTruthy();
  });
});

describe('the environment\'s resources while a teardown finishes by itself', () => {
  const managed = (id: string, resourceType: ManagedResource['resourceType'], name: string) => ({
    id, organizationId: 'org-1', environmentId: 'env-1', resourceType, name, spec: {}, status: 'healthy',
    createdAt: '2026-12-18T12:00:00Z', updatedAt: '2026-12-18T12:00:00Z',
  }) as unknown as ManagedResource;
  const { environment: listed } = splitResourcesByEnvironment(
    [managed('db-1', 'database', 'main'), managed('secret-1', 'secret', 'api-key')], [], [], 'europe-west1', 'env-1');
  const outside = { key: 'external:x', id: 'x', origin: 'external', kind: 'bucket', name: 'kept-bucket' } as WorkspaceResource;

  it('lists, counts and flags none of the deleted Managed Resources; resources Soldeck does not manage stay', () => {
    expect(listed.map(resource => resource.name).sort()).toEqual(['api-key', 'main']);
    expect(withoutTornDownResources([...listed, outside], [finishing])).toEqual([outside]);
  });

  it('changes nothing while no teardown is finishing', () => {
    const resources = [...listed, outside];
    expect(withoutTornDownResources(resources, [destroying])).toBe(resources);
    expect(withoutTornDownResources(resources, [{ ...finishing, recoveryReason: 'Something else.' }])).toBe(resources);
    expect(withoutTornDownResources(resources, [])).toBe(resources);
  });
});
