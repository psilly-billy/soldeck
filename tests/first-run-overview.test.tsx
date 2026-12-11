// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  isApiNotEnabledCoverage, isArchitectureCoverageGap, type ArchitectureCoverage, type ProjectArchitecture,
} from '../packages/core/src/project-architecture';
import type { CloudTargetIam } from '../packages/core/src/iam';
import { buildAttentionItems } from '../apps/web/src/components/workspace/overview-model';
import { summarizeArchitecture } from '../apps/web/src/lib/architecture-summary';
import { ProjectArchitectureMap } from '../apps/web/src/components/workspace/project-architecture-map';
import { IamProvider, useIam } from '../apps/web/src/components/workspace/iam-context';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const notEnabled = (source: string, api: string): ArchitectureCoverage => ({
  source, status: 'unavailable', count: 0, reason: 'api_disabled', message: `${api} is disabled for this project.`,
});
const coverage: ArchitectureCoverage[] = [
  { source: 'run.services', status: 'complete', count: 2 },
  notEnabled('container.clusters', 'container.googleapis.com'),
  notEnabled('dns.managedZones', 'dns.googleapis.com'),
];
const architecture: ProjectArchitecture = {
  projectId: 'sandbox-dev', discoveredAt: '2026-12-05T10:00:00Z', nodes: [], edges: [], coverage,
};

describe('resource types whose API is not enabled are optional, not a sync problem', () => {
  it('classifies coverage', () => {
    expect(isApiNotEnabledCoverage(coverage[1])).toBe(true);
    expect(isArchitectureCoverageGap(coverage[1])).toBe(false);
    // A real read failure is still a problem, also when mixed with a disabled region.
    const denied: ArchitectureCoverage = { source: 'sql.instances', status: 'denied', count: 0, reason: 'access_denied' };
    const mixed: ArchitectureCoverage = { ...coverage[1], issues: [{ status: 'denied', reason: 'access_denied' }] };
    expect(isArchitectureCoverageGap(denied)).toBe(true);
    expect(isArchitectureCoverageGap(mixed)).toBe(true);
  });

  it('keeps them out of Needs attention, but still lists real read failures', () => {
    const base = { now: Date.now(), deployments: [], liveItems: [], resources: [], openDriftCount: 0 };
    expect(buildAttentionItems({ ...base, coverageGaps: summarizeArchitecture(architecture)!.coverageGaps }).find(item => item.id === 'coverage')).toBeUndefined();
    const withFailure = { ...architecture, coverage: [...coverage, { source: 'sql.instances', status: 'failed', count: 0, reason: 'request_failed' } as ArchitectureCoverage] };
    expect(buildAttentionItems({ ...base, coverageGaps: summarizeArchitecture(withFailure)!.coverageGaps }).find(item => item.id === 'coverage')?.title)
      .toBe("The last sync couldn't fully read 1 resource type");
  });

  it('labels them "Not enabled in this project (optional)" on the map', () => {
    render(<ProjectArchitectureMap architecture={architecture} projectId="sandbox-dev" ready syncing={false} />);
    expect(screen.queryByText(/Not fully read/)).toBeNull();
    fireEvent.click(screen.getByText('What Soldeck checked'));
    fireEvent.click(screen.getByText('2 not enabled in this project (optional)'));
    expect(screen.getAllByText('Not enabled in this project (optional)')).toHaveLength(2);
  });
});

const neverChecked: CloudTargetIam = {
  cloudTargetId: 'target-1', projectId: 'sandbox-dev', onboardingRequired: true,
  apis: { status: 'unavailable', stale: false, observedAt: null, data: null },
  policy: { status: 'unavailable', stale: false, observedAt: null, data: null },
  serviceAccounts: { status: 'unavailable', stale: false, observedAt: null, data: null },
  viewer: { directBindings: [], caveat: '' }, protectedEnvironments: [], warnings: [],
  observedAt: null, attemptedAt: null, nextCheckAt: null,
};

function Probe() {
  const { checking } = useIam();
  return <p>{checking ? 'checking' : 'idle'}</p>;
}

describe('first visit after connecting runs the read-only access check by itself', () => {
  it.each([
    [true, 1],
    [false, 0],
  ])('autoCheck=%s → %i check requests', async (autoCheck, expected) => {
    const checks: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      const url = String(input);
      if (init?.method === 'POST' && url.endsWith('/iam/check')) {
        checks.push(url);
        return Response.json({ ...neverChecked, onboardingRequired: false, attemptedAt: '2026-12-05T10:00:00Z' });
      }
      return Response.json(neverChecked);
    }));
    render(<IamProvider targetId="target-1" autoCheck={autoCheck}><Probe /></IamProvider>);
    await waitFor(() => expect(checks).toHaveLength(expected));
    await waitFor(() => expect(screen.getByText('idle')).toBeTruthy());
    expect(checks).toHaveLength(expected);
  });

  it('does not re-run when the project was already checked', async () => {
    const checks: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
      if (init?.method === 'POST') checks.push(String(input));
      return Response.json({ ...neverChecked, attemptedAt: '2026-12-05T09:00:00Z' });
    }));
    render(<IamProvider targetId="target-1" autoCheck><Probe /></IamProvider>);
    await waitFor(() => expect(screen.getByText('idle')).toBeTruthy());
    await new Promise(resolve => setTimeout(resolve, 20));
    expect(checks).toEqual([]);
  });
});

