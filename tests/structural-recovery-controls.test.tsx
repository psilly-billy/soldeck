// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { LiveActivityBar, LiveItemCard } from '../apps/web/src/components/workspace/live-activity';
import {
  StructuralRecoveryControls, type StructuralRecoveryControlsProps,
} from '../apps/web/src/components/workspace/structural-recovery-controls';
import { WorkspaceProvider, useWorkspace } from '../apps/web/src/components/workspace/workspace-context';
import { workspaceSnapshotResponse } from './workspace-snapshot-fixture';

const props: StructuralRecoveryControlsProps = {
  change: {
    id: 'change/1', organizationId: 'org', environmentId: 'environment', resourceId: 'resource',
    action: 'plan_apply', status: 'recovery_required', diffSummary: null, planOutput: null,
    confirmedAt: null, errorMessage: 'Interrupted apply', createdAt: '2026-11-27', completedAt: null,
  },
  environmentName: 'Production', protectionTier: 'standard',
  onRecovered: async () => {},
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

test('shows the recovery forms to anyone signed in: recovery is never gated on a role', () => {
  const { container } = render(<StructuralRecoveryControls {...props} />);
  expect(screen.queryByRole('note')).toBeNull();
  expect(container.querySelectorAll('form')).toHaveLength(2);
  for (const name of ['Check again and continue', 'Discard this change']) {
    expect(screen.getByRole('button', { name }).getAttribute('aria-disabled')).toBeNull();
  }
});

/** The body a fetch call sent. */
function sentBody(call: unknown[]): unknown {
  return JSON.parse(String((call[1] as RequestInit | undefined)?.body));
}

test('has no controls for a completed change', () => {
  const { container } = render(<StructuralRecoveryControls {...props} change={{ ...props.change, status: 'succeeded' }} />);
  expect(container.textContent).toBe('');
});

test('requires the exact Protected environment name to resume and refreshes after 202', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}, { status: 202 }));
  vi.stubGlobal('fetch', fetch);
  const onRecovered = vi.fn(async () => {});
  render(<StructuralRecoveryControls {...props} protectionTier="protected" onRecovered={onRecovered} />);
  const input = screen.getByLabelText('Type Production to confirm continuing');
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Check again and continue' });
  fireEvent.change(input, { target: { value: 'production' } });
  fireEvent.submit(submit.form!);
  expect(screen.getByRole('alert').textContent).toMatch(/exact Environment name/);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.change(input, { target: { value: 'Production' } });
  fireEvent.submit(submit.form!);
  await waitFor(() => expect(onRecovered).toHaveBeenCalledOnce());
  expect(fetch.mock.calls[0][0]).toBe('/api/changes/change%2F1/reconcile');
  expect(fetch.mock.calls[0][1]?.method).toBe('POST');
  expect(sentBody(fetch.mock.calls[0])).toEqual({ action: 'reverify_and_resume', confirmationText: 'Production' });
});

test('validates Protected abandonment evidence, explanation, both acknowledgements and name', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>().mockResolvedValue(Response.json({}, { status: 202 }));
  vi.stubGlobal('fetch', fetch);
  const onRecovered = vi.fn(async () => {});
  render(<StructuralRecoveryControls {...props} protectionTier="protected" onRecovered={onRecovered} />);
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Discard this change' });
  const confirmation = screen.getByLabelText('Type Production to confirm discarding this change');
  fireEvent.submit(submit.form!);
  expect(screen.getByRole('alert').textContent).toMatch(/exact Environment name/);
  fireEvent.change(confirmation, { target: { value: 'Production' } });
  fireEvent.change(screen.getByLabelText('What you checked'), { target: { value: 'incident-17' } });
  fireEvent.change(screen.getByLabelText('Why you are discarding it'), { target: { value: 'short' } });
  fireEvent.submit(submit.form!);
  expect(screen.getByRole('alert').textContent).toMatch(/10 to 1000 characters/);
  fireEvent.change(screen.getByLabelText('Why you are discarding it'), { target: { value: 'Inspected the backend state.' } });
  fireEvent.click(screen.getByLabelText('No other Soldeck run is changing this environment right now.'));
  fireEvent.submit(submit.form!);
  expect(screen.getByRole('alert').textContent).toMatch(/Tick both boxes/);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText('I understand this change will not be finished, and I will make a new change if one is still needed.'));
  fireEvent.submit(submit.form!);
  await waitFor(() => expect(onRecovered).toHaveBeenCalledOnce());
  expect(sentBody(fetch.mock.calls[0])).toEqual({
    action: 'abandon_for_replan', evidenceRef: 'incident-17', explanation: 'Inspected the backend state.',
    backendLockConfirmedFree: true, acceptsReplanResponsibility: true, confirmationText: 'Production',
  });
});

test('shows a failed request and lets the user retry', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>()
    .mockResolvedValueOnce(Response.json({ error: 'Recovery is already queued.' }, { status: 409 }))
    .mockResolvedValueOnce(Response.json({}, { status: 202 }));
  vi.stubGlobal('fetch', fetch);
  const onRecovered = vi.fn(async () => {});
  render(<StructuralRecoveryControls {...props} onRecovered={onRecovered} />);
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Check again and continue' });
  fireEvent.submit(submit.form!);
  await waitFor(() => expect(screen.getByRole('alert').textContent).toBe('Recovery is already queued.'));
  expect(onRecovered).not.toHaveBeenCalled();
  fireEvent.submit(submit.form!);
  await waitFor(() => expect(onRecovered).toHaveBeenCalledOnce());
});

test('offers to release the lock the message names, by its lock ID only, after the user confirms nothing else works on it', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}, { status: 202 }));
  vi.stubGlobal('fetch', fetch);
  const onRecovered = vi.fn(async () => {});
  const errorMessage = 'OpenTofu apply outcome is unknown. Recovery is required. The OpenTofu backend lock is held. '
    + 'OpenTofu on this computer took it for an apply at 2026-12-09 14:01 UTC; its lock ID is 1797311077271413. ...';
  render(<StructuralRecoveryControls {...props} change={{ ...props.change, errorMessage }} onRecovered={onRecovered} />);
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Release the lock and check again' });
  expect(submit.form!.textContent).toContain('lock ID 1797311077271413');
  fireEvent.submit(submit.form!);
  expect(screen.getByRole('alert').textContent).toMatch(/Tick the box first/);
  expect(fetch).not.toHaveBeenCalled();
  fireEvent.click(screen.getByLabelText('Nothing else is working on this environment right now.'));
  fireEvent.submit(submit.form!);
  await waitFor(() => expect(onRecovered).toHaveBeenCalledOnce());
  expect(sentBody(fetch.mock.calls[0]!)).toEqual({ action: 'reverify_and_resume', releaseLockId: '1797311077271413' });
});

test('says plainly when Soldeck\'s own record says the OpenTofu the stopped worker started may still run, and to wait or restart first', async () => {
  const fetch = vi.fn<typeof globalThis.fetch>(async () => Response.json({}, { status: 202 }));
  vi.stubGlobal('fetch', fetch);
  const errorMessage = 'The OpenTofu backend lock is held. A Soldeck worker on this computer took it for an apply at 2026-12-09 14:01 UTC; '
    + 'its lock ID is 1797311077271413. Soldeck\'s own record on this computer says that OpenTofu (process 4242), which that worker started, is still running, '
    + 'so it may still write these records. Wait until it has ended (OpenTofu stops by itself within 90 minutes), or restart the computer; ...';
  render(<StructuralRecoveryControls {...props} change={{ ...props.change, errorMessage }} />);
  const submit = screen.getByRole<HTMLButtonElement>('button', { name: 'Release the lock and check again' });
  expect(submit.form!.textContent).toContain('may still be running and writing these records');
  expect(submit.form!.textContent).toContain('Wait until it has ended, or restart the computer');
  expect(submit.form!.textContent).not.toContain('Soldeck cannot prove that the program that took it has stopped');
  // The tick says what the user confirms: that they ended that program themselves.
  fireEvent.click(screen.getByLabelText('I have ended the program Soldeck names, and nothing else is working on this environment right now.'));
  fireEvent.submit(submit.form!);
  await waitFor(() => expect(fetch).toHaveBeenCalledOnce());
  expect(sentBody(fetch.mock.calls[0]!)).toEqual({ action: 'reverify_and_resume', releaseLockId: '1797311077271413' });
});

test('offers no lock release when the change did not stop on a lock', () => {
  render(<StructuralRecoveryControls {...props} change={{ ...props.change, errorMessage: 'Its lock ID is 12 but nothing about a held lock.' }} />);
  expect(screen.queryByRole('button', { name: 'Release the lock and check again' })).toBeNull();
});

test('LiveActivityBar and LiveItemCard render StructuralRecoveryControls for a standalone interrupted change without any database-admin mutation', async () => {
  // jsdom lacks IntersectionObserver used by LiveActivityBar's sticky strip.
  vi.stubGlobal('IntersectionObserver', class {
    observe() {}
    disconnect() {}
  });

  const standaloneChange = {
    id: 'chg-standalone-svc',
    organizationId: 'org-1',
    environmentId: 'env-1',
    resourceId: 'svc-1',
    action: 'plan_apply' as const,
    status: 'recovery_required' as const,
    diffSummary: { toAdd: 0, toChange: 1, toDestroy: 0 },
    planOutput: '~ Service api-gateway',
    confirmedAt: '2026-11-27T11:59:00.000Z',
    errorMessage: 'OpenTofu apply outcome is unknown. Recovery is required.',
    createdAt: '2026-11-27T12:00:00.000Z',
    completedAt: null,
  };
  const standaloneService = {
    id: 'svc-1',
    organizationId: 'org-1',
    environmentId: 'env-1',
    resourceType: 'service' as const,
    name: 'api-gateway',
    status: 'healthy' as const,
    spec: { name: 'api-gateway' },
    updatedAt: '2026-11-27T12:00:00.000Z',
  };
  const target = {
    id: 'target-1',
    organizationId: 'org-1',
    projectId: 'proj-1',
    displayName: 'Primary GCP',
    defaultRegion: 'us-central1',
    status: 'healthy' as const,
    diagnostics: [],
  };
  const environment = {
    id: 'env-1',
    organizationId: 'org-1',
    applicationId: 'app-1',
    cloudTargetId: 'target-1',
    name: 'prod',
    protectionTier: 'protected' as const,
  };

  function StandaloneActivityHarness() {
    const { activeItems } = useWorkspace();
    return (
      <div>
        <LiveActivityBar />
        <ul>
          {activeItems.map(item => (
            <LiveItemCard key={item.id} item={item} open onToggle={() => {}} />
          ))}
        </ul>
      </div>
    );
  }

  const installFetch = (sessionResponse: () => Response, onReconcile?: (body: unknown) => void) => {
    let changesFetches = 0;
    const mockFetch = vi.fn<typeof globalThis.fetch>(async (input, init) => {
      const url = String(input);
      if (url === '/api/auth/session') return sessionResponse();
      if (url.endsWith('/workspace')) {
        changesFetches += 1;
        return workspaceSnapshotResponse({ managed: [standaloneService], changes: [standaloneChange] });
      }
      if (url.endsWith('/audit')) return Response.json([]);
      if (url.includes('/api/external-resources')) return Response.json({ resources: [], cloudTargets: [] });
      if (url.includes('/api/audit-log')) return Response.json({ entries: [], nextCursor: null });
      if (url === '/api/changes/chg-standalone-svc/reconcile' && init?.method === 'POST') {
        onReconcile?.(JSON.parse(String(init.body)));
        return Response.json({}, { status: 202 });
      }
      return Response.json({});
    });
    vi.stubGlobal('fetch', mockFetch);
    return { mockFetch, getChangesFetches: () => changesFetches };
  };

  // Anyone signed in sees recovery controls on both LiveActivityBar and LiveItemCard, no generic Apply form, and can submit reconcile.
  const posted: unknown[] = [];
  const net = installFetch(
    () => Response.json({ authenticated: true, actor: 'admin@example.com', organizationId: 'org-1' }),
    body => posted.push(body),
  );
  render(
    <WorkspaceProvider target={target as never} environment={environment as never} initialExternalResources={[]} initialAuditEntries={[]}>
      <StandaloneActivityHarness />
    </WorkspaceProvider>,
  );
  await waitFor(() => {
    expect(screen.getAllByRole('button', { name: 'Check again and continue' }).length).toBe(2);
    expect(screen.getAllByRole('button', { name: 'Discard this change' }).length).toBe(2);
  });
  expect(screen.queryByRole('button', { name: /Apply changes/i })).toBeNull();

  const fetchesBefore = net.getChangesFetches();
  const resumeInput = screen.getAllByLabelText('Type prod to confirm continuing')[0];
  fireEvent.change(resumeInput, { target: { value: 'prod' } });
  const resumeBtn = screen.getAllByRole<HTMLButtonElement>('button', { name: 'Check again and continue' })[0];
  fireEvent.submit(resumeBtn.form!);

  await waitFor(() => expect(posted).toEqual([{ action: 'reverify_and_resume', confirmationText: 'prod' }]));
  await waitFor(() => expect(net.getChangesFetches()).toBeGreaterThan(fetchesBefore));
});

describe('recovery panel placement and plain copy', () => {
  const change = {
    id: 'chg-r', organizationId: 'org-1', environmentId: 'env-1', resourceId: 'bkt-1',
    action: 'plan_apply' as const, status: 'recovery_required' as const,
    diffSummary: { toAdd: 1, toChange: 1, toDestroy: 0 },
    planOutput: '+ Create Bucket media\n~ Add the soldeck-install label to 1 existing resource (no other change).\nPlan: 1 to add, 1 to change, 0 to destroy.',
    confirmedAt: null,
    errorMessage: 'OpenTofu apply outcome is unknown. Recovery is required. OpenTofu apply failed: googleapi: Error 400: not allowed when the instance is stopped, invalid with google_sql_database_instance.databases["db-1"] OpenTofu backend exclusivity or a zero-change verification plan could not be established.',
    createdAt: '2026-12-05T10:00:00.000Z', completedAt: null,
  };
  const bucket = { id: 'bkt-1', organizationId: 'org-1', environmentId: 'env-1', resourceType: 'bucket' as const, name: 'media', status: 'pending' as const, spec: { name: 'media' }, updatedAt: '2026-12-05T10:00:00.000Z' };
  const database = { id: 'db-1', organizationId: 'org-1', environmentId: 'env-1', resourceType: 'database' as const, name: 'test-db', status: 'healthy' as const, spec: { name: 'test-db' }, updatedAt: '2026-12-05T10:00:00.000Z' };
  const target = { id: 'target-1', organizationId: 'org-1', projectId: 'proj-1', displayName: 'Primary', defaultRegion: 'europe-west1', status: 'healthy' as const, diagnostics: [] };
  const environment = { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: 'target-1', name: 'default', protectionTier: 'standard' as const };

  function install() {
    vi.stubGlobal('IntersectionObserver', class { observe() {} disconnect() {} });
    vi.stubGlobal('fetch', vi.fn<typeof globalThis.fetch>(async input => {
      const url = String(input);
      if (url === '/api/auth/session') return Response.json({ authenticated: true, actor: 'a', organizationId: 'org-1' });
      if (url.endsWith('/workspace')) return workspaceSnapshotResponse({ managed: [database, bucket], changes: [change] });
      if (url.endsWith('/audit')) return Response.json([]);
      if (url.includes('/api/external-resources')) return Response.json({ resources: [], cloudTargets: [] });
      if (url.includes('/api/audit-log')) return Response.json({ entries: [], nextCursor: null });
      return Response.json({});
    }));
  }

  test('the environment shows a plain summary, a Create title and keeps the raw error behind Show full error', async () => {
    install();
    render(
      <WorkspaceProvider target={target as never} environment={environment as never} initialExternalResources={[]} initialAuditEntries={[]}>
        <LiveActivityBar />
      </WorkspaceProvider>,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again and continue' })).toBeTruthy());
    const bar = screen.getByRole('region', { name: 'Live activity' });
    expect(bar.textContent).toContain('Create Bucket media');
    expect(bar.textContent).toContain('Google Cloud refused to change the Database test-db because it is stopped.');
    expect(bar.textContent).not.toMatch(/OpenTofu|exclusivity|google_sql|Reverify|Abandon|Evidence reference|backend lock/);
    expect(bar.querySelector('[aria-current="step"]')).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Show full error' }));
    expect(bar.textContent).toContain('googleapi: Error 400');
  });

  test('a project page shows one line with a link to the environment, not the panel', async () => {
    install();
    render(
      <WorkspaceProvider scope="project" target={target as never} environment={environment as never} initialExternalResources={[]} initialAuditEntries={[]}>
        <LiveActivityBar />
      </WorkspaceProvider>,
    );
    await waitFor(() => expect(screen.getByRole('link', { name: /Open default/ })).toBeTruthy());
    expect(screen.getByRole('link', { name: /Open default/ }).getAttribute('href')).toBe('/projects/target-1/environments/env-1');
    expect(screen.getByRole('region', { name: 'Live activity' }).textContent).toContain('Create Bucket media in default stopped and needs your decision.');
    expect(screen.queryByRole('button', { name: 'Check again and continue' })).toBeNull();
    expect(screen.queryByText(/googleapi/)).toBeNull();
  });

  test("another resource's page shows the notice; the affected resource's page shows the panel", async () => {
    install();
    render(
      <WorkspaceProvider target={target as never} environment={environment as never} initialExternalResources={[]} initialAuditEntries={[]}>
        <LiveActivityBar resourceId="db-1" />
      </WorkspaceProvider>,
    );
    await waitFor(() => expect(screen.getByRole('link', { name: /Open default/ })).toBeTruthy());
    expect(screen.queryByRole('button', { name: 'Check again and continue' })).toBeNull();
    cleanup();
    install();
    render(
      <WorkspaceProvider target={target as never} environment={environment as never} initialExternalResources={[]} initialAuditEntries={[]}>
        <LiveActivityBar resourceId="bkt-1" />
      </WorkspaceProvider>,
    );
    await waitFor(() => expect(screen.getByRole('button', { name: 'Check again and continue' })).toBeTruthy());
    expect(screen.queryByRole('link', { name: /Open default/ })).toBeNull();
  });
});
