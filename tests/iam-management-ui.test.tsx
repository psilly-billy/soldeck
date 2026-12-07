// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { CloudTargetIam } from '../packages/core/src/iam';
import { IamProvider } from '../apps/web/src/components/workspace/iam-context';
import { IamTab } from '../apps/web/src/components/workspace/iam-tab';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { accessAnswer } from './project-access-fixtures';

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
});

function renderTab() {
  return render(
    <ProjectAccessProvider cloudTargetId="target-1" project="Project">
      <IamProvider targetId="target-1">
        <IamTab googleEmail="admin@example.com" />
      </IamProvider>
    </ProjectAccessProvider>,
  );
}

/** Answers the account's access; everything else goes to `handler`. */
function stub(handler: (url: string, init?: RequestInit) => Promise<Response> | Response) {
  const fn = vi.fn(async (url: string, init?: RequestInit) => (/\/access(\?|$)/.test(url) ? Response.json(accessAnswer()) : handler(url, init)));
  vi.stubGlobal('fetch', fn);
  return fn;
}

const adminIam: CloudTargetIam = {
  cloudTargetId: 'target-1',
  projectId: 'example-project',
  onboardingRequired: false,
  apis: { status: 'available', stale: false, observedAt: '2026-12-02T12:00:00.000Z', data: {} },
  policy: {
    status: 'available',
    stale: false,
    observedAt: '2026-12-02T12:00:00.000Z',
    data: { version: 3, etag: 'etag-42', bindings: [{ role: 'roles/viewer', members: ['user:bob@example.com'] }] },
  },
  serviceAccounts: {
    status: 'available',
    stale: false,
    observedAt: '2026-12-02T12:00:00.000Z',
    data: [{ email: 'worker@example-project.iam.gserviceaccount.com', uniqueId: '9001', displayName: 'Worker', disabled: false }],
  },
  viewer: { directBindings: [], caveat: 'Direct bindings only.' },
  protectedEnvironments: [],
  warnings: [],
  observedAt: '2026-12-02T12:00:00.000Z',
  attemptedAt: '2026-12-02T12:00:00.000Z',
  nextCheckAt: null,
};

describe('IAM admin mutation dialogs', () => {
  it('requires exact member/role confirmations (no Protected names) and handles etag_conflict cleanly', async () => {
    let grantCalls = 0;
    const submitted: unknown[] = [];
    stub(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/iam/bindings')) {
        grantCalls += 1;
        submitted.push(JSON.parse(String(init.body)));
        if (grantCalls === 1) {
          return Response.json({ error: 'Policy etag mismatch', code: 'etag_conflict' }, { status: 409 });
        }
        return Response.json({ status: 'succeeded', correlationId: 'corr-iam-1' });
      }
      return Response.json(adminIam);
    });

    renderTab();

    fireEvent.click(await screen.findByRole('button', { name: 'Grant role' }));
    const confirmBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm grant' });
    expect(confirmBtn.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Principal member'), { target: { value: 'user:carol@example.com' } });
    fireEvent.change(screen.getByLabelText('IAM role'), { target: { value: 'roles/viewer' } });
    fireEvent.change(screen.getByLabelText('Confirm principal'), { target: { value: 'user:carol@example.com' } });
    fireEvent.change(screen.getByLabelText('Confirm role'), { target: { value: 'roles/viewer' } });
    expect(screen.queryByLabelText(/Protected Environment/)).toBeNull();
    expect(confirmBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(confirmBtn);
    });

    expect(await screen.findByText(/Soldeck loaded the new version: confirm again, then retry/)).toBeTruthy();
    expect(submitted[0]).toMatchObject({
      action: 'grant',
      member: 'user:carol@example.com',
      role: 'roles/viewer',
      expectedEtag: 'etag-42',
    });
  });

  it('does not claim policy refreshed on etag_conflict when check returns HTTP 200 with stale unavailable policy', async () => {
    stub(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/iam/bindings')) {
        return Response.json({ error: 'Policy etag mismatch', code: 'etag_conflict' }, { status: 409 });
      }
      if (init?.method === 'POST' && url.endsWith('/iam/check')) {
        return Response.json({
          ...adminIam,
          policy: { ...adminIam.policy, status: 'unavailable', stale: true },
        });
      }
      return Response.json(adminIam);
    });

    renderTab();

    fireEvent.click(await screen.findByRole('button', { name: 'Grant role' }));
    fireEvent.change(screen.getByLabelText('Principal member'), { target: { value: 'user:carol@example.com' } });
    fireEvent.change(screen.getByLabelText('IAM role'), { target: { value: 'roles/viewer' } });
    fireEvent.change(screen.getByLabelText('Confirm principal'), { target: { value: 'user:carol@example.com' } });
    fireEvent.change(screen.getByLabelText('Confirm role'), { target: { value: 'roles/viewer' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm grant' }));
    });

    expect(await screen.findByText(/could not be refreshed right now/i)).toBeTruthy();
    expect(screen.queryByText(/Soldeck loaded the new version/)).toBeNull();
  });

  it('reloads the IAM view after a successful grant so the new binding is listed', async () => {
    let granted = false;
    const afterGrant: CloudTargetIam = {
      ...adminIam,
      policy: {
        ...adminIam.policy,
        data: { version: 3, etag: 'etag-43', bindings: [{ role: 'roles/viewer', members: ['user:bob@example.com', 'user:carol@example.com'] }] },
      },
    };
    const fetchMock = stub(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST' && url.endsWith('/iam/bindings')) {
        granted = true;
        return Response.json({ status: 'succeeded', correlationId: 'corr-iam-2', policy: afterGrant.policy.data });
      }
      return Response.json(granted ? afterGrant : adminIam);
    });

    renderTab();

    fireEvent.click(await screen.findByRole('button', { name: 'Grant role' }));
    fireEvent.change(screen.getByLabelText('Principal member'), { target: { value: 'user:carol@example.com' } });
    fireEvent.change(screen.getByLabelText('IAM role'), { target: { value: 'roles/viewer' } });
    fireEvent.change(screen.getByLabelText('Confirm principal'), { target: { value: 'user:carol@example.com' } });
    fireEvent.change(screen.getByLabelText('Confirm role'), { target: { value: 'roles/viewer' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Confirm grant' }));
    });

    await waitFor(() => expect(screen.getAllByRole('button', { name: 'Revoke roles/viewer' })).toHaveLength(2));
    expect(fetchMock.mock.calls.filter(([url, init]) => String(url).endsWith('/iam') && !init?.method)).toHaveLength(2);
    expect(fetchMock.mock.calls.some(([url]) => String(url).endsWith('/iam/check'))).toBe(false);
  });
});
