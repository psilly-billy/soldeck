// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { UpdateStatus } from '../scripts/soldeck/update-check';
import {
  PHASE_LABELS,
  isCancellablePhase,
  type UpdatePhase,
  type UpdateState,
} from '../scripts/soldeck/updater/phase-labels.mjs';
import { UpdateNotice } from '../apps/web/src/components/update-notice';
import {
  UPDATE_STATUS_POLL_INTERVAL_MS,
  UpdateSettings,
} from '../apps/web/src/app/settings/update-settings';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

function latestRelease(overrides: Partial<NonNullable<UpdateStatus['latest']>> = {}): NonNullable<UpdateStatus['latest']> {
  return {
    version: '0.1.0-alpha.2',
    tag: 'v0.1.0-alpha.2',
    publishedAt: '2026-12-16T12:00:00.000Z',
    notes: '## Highlights\n\n- In-app updates from Settings.',
    url: 'https://github.com/psilly-billy/soldeck/releases/tag/v0.1.0-alpha.2',
    ...overrides,
  };
}

function updateStateFixture(phase: UpdatePhase, overrides: Partial<UpdateState> = {}): UpdateState {
  return {
    id: 'upd-1',
    phase,
    from: '0.1.0-alpha.1',
    to: '0.1.0-alpha.2',
    startedAt: '2026-12-17T10:00:00.000Z',
    updatedAt: '2026-12-17T10:00:05.000Z',
    ...overrides,
  };
}

function statusFixture(overrides: Partial<UpdateStatus> = {}): UpdateStatus {
  return {
    enabled: true,
    current: '0.1.0-alpha.1',
    channel: 'prerelease',
    checkedAt: '2026-12-17T10:00:00.000Z',
    latest: latestRelease(),
    canUpdate: { ok: true },
    ...overrides,
  };
}

describe('UpdateSettings in-app update button and confirmation', () => {
  test('disables Update button and displays reason when canUpdate.ok is false', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(statusFixture({
      canUpdate: { ok: false, reason: 'Updates from the app need Soldeck to be started with pnpm start.' },
    }))));

    render(<UpdateSettings />);
    const button = await screen.findByRole('button', { name: 'Update to 0.1.0-alpha.2' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    expect(screen.getByTestId('can-update-reason').textContent).toBe(
      'Updates from the app need Soldeck to be started with pnpm start.',
    );
  });

  test('opens confirm dialog with safety details, supports cancel, and posts /api/update/apply on confirm', async () => {
    const calls: Array<{ url: string; method: string; body?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
      calls.push({ url, method, body });
      if (url === '/api/update/apply' && method === 'POST') {
        return Response.json({
          state: updateStateFixture('requested', { message: 'Queued update to 0.1.0-alpha.2.' }),
        });
      }
      return Response.json(statusFixture());
    }));

    render(<UpdateSettings />);
    const updateButton = await screen.findByRole('button', { name: 'Update to 0.1.0-alpha.2' }) as HTMLButtonElement;
    expect(updateButton.disabled).toBe(false);

    // Open and dismiss with Cancel first.
    fireEvent.click(updateButton);
    expect(await screen.findByText('Update Soldeck to 0.1.0-alpha.2?')).toBeTruthy();
    expect(screen.getByText(/backs up its database before it changes anything/i)).toBeTruthy();
    expect(screen.getByText(/waits for any running Google Cloud change to finish/i)).toBeTruthy();
    expect(screen.getByText(/unavailable for a few minutes/i)).toBeTruthy();
    expect(screen.getByText(/Google Cloud resources are not touched/i)).toBeTruthy();
    expect(screen.getByText(/before the database upgrade, it goes back to/i)).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('Update Soldeck to 0.1.0-alpha.2?')).toBeNull());
    expect(calls.filter(c => c.url === '/api/update/apply')).toHaveLength(0);

    // Open again and confirm.
    fireEvent.click(updateButton);
    const confirmButton = await screen.findByRole('button', { name: 'Start update to 0.1.0-alpha.2' });
    fireEvent.click(confirmButton);

    await waitFor(() => expect(screen.getByTestId('update-progress')).toBeTruthy());
    expect(calls).toContainEqual({
      url: '/api/update/apply',
      method: 'POST',
      body: { version: '0.1.0-alpha.2' },
    });
    expect(screen.getByTestId('update-phase-label').textContent).toBe(PHASE_LABELS.requested);
    expect((screen.getByRole('button', { name: 'Update to 0.1.0-alpha.2' }) as HTMLButtonElement).disabled).toBe(true);
    expect((screen.getByRole('button', { name: 'Check now' }) as HTMLButtonElement).disabled).toBe(true);
  });

  test('shows conflict error when POST /api/update/apply returns 409', async () => {
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      if (String(input) === '/api/update/apply' && init?.method === 'POST') {
        return Response.json(
          { code: 'dirty_worktree', error: 'You changed files in the Soldeck folder. Commit or stash them before updating.' },
          { status: 409 },
        );
      }
      return Response.json(statusFixture());
    }));

    render(<UpdateSettings />);
    fireEvent.click(await screen.findByRole('button', { name: 'Update to 0.1.0-alpha.2' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Start update to 0.1.0-alpha.2' }));

    expect(
      await screen.findByText('You changed files in the Soldeck folder. Commit or stash them before updating.'),
    ).toBeTruthy();
    expect(screen.queryByTestId('update-progress')).toBeNull();
  });
});

describe('UpdateSettings active phases, polling, and cancel', () => {
  const ACTIVE_PHASES: UpdatePhase[] = [
    'requested',
    'preparing',
    'waiting_for_work',
    'stopping',
    'backing_up',
    'swapping',
    'installing',
    'starting_new',
    'committed',
    'verifying',
    'rolling_back',
  ];

  test.each(ACTIVE_PHASES)('renders active phase %s with label, versions, and Cancel only when allowed', async phase => {
    const state = updateStateFixture(phase, {
      message: `Details for ${phase}.`,
      ...(phase === 'waiting_for_work' ? { waitingFor: ['Applying prod in my-project', 'Deploying api'] } : {}),
    });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(statusFixture({ state }))));

    render(<UpdateSettings />);
    expect(await screen.findByTestId('update-progress')).toBeTruthy();
    expect(screen.getByTestId('update-phase-label').textContent).toBe(PHASE_LABELS[phase]);
    expect(screen.getByTestId('update-phase-message').textContent).toBe(`Details for ${phase}.`);
    expect(screen.getByTestId('update-versions').textContent).toBe('0.1.0-alpha.1 → 0.1.0-alpha.2');

    if (phase === 'waiting_for_work') {
      const waiting = screen.getByTestId('update-waiting-for');
      expect(waiting.textContent).toContain('Applying prod in my-project');
      expect(waiting.textContent).toContain('Deploying api');
    } else {
      expect(screen.queryByTestId('update-waiting-for')).toBeNull();
    }

    const cancelButton = screen.queryByRole('button', { name: 'Cancel' });
    if (isCancellablePhase(phase)) {
      expect(cancelButton).not.toBeNull();
    } else {
      expect(cancelButton).toBeNull();
    }
  });

  test('cancels an active update via POST /api/update/cancel during waiting_for_work', async () => {
    const calls: Array<{ url: string; method: string }> = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
      const url = String(input);
      const method = init?.method ?? 'GET';
      calls.push({ url, method });
      if (url === '/api/update/cancel' && method === 'POST') {
        return Response.json({
          state: updateStateFixture('cancelled', {
            message: 'Cancelled while waiting for Google Cloud work.',
            finishedAt: '2026-12-17T10:01:00.000Z',
          }),
        });
      }
      return Response.json(statusFixture({
        state: updateStateFixture('waiting_for_work', { waitingFor: ['Applying staging'] }),
      }));
    }));

    render(<UpdateSettings />);
    const cancelButton = await screen.findByRole('button', { name: 'Cancel' });
    fireEvent.click(cancelButton);

    const result = await screen.findByTestId('update-result');
    expect(result.getAttribute('data-update-phase')).toBe('cancelled');
    expect(result.textContent).toContain('Update cancelled');
    expect(result.textContent).toContain('Cancelled while waiting for Google Cloud work.');
    expect(calls).toContainEqual({ url: '/api/update/cancel', method: 'POST' });
  });

  test('polls every 1.5s while active, tolerates restart failures, and stops once done, then reloads the page once', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    let pollCount = 0;
    const fetchMock = vi.fn(async () => {
      pollCount += 1;
      if (pollCount === 1) {
        return Response.json(statusFixture({
          state: updateStateFixture('installing', { message: 'Installing packages.' }),
        }));
      }
      if (pollCount === 2) {
        throw new Error('connection refused');
      }
      if (pollCount === 3) {
        return Response.json({ code: 'updating' }, { status: 503 });
      }
      return Response.json(statusFixture({
        current: '0.1.0-alpha.2',
        latest: undefined,
        state: updateStateFixture('done', { finishedAt: '2026-12-17T10:02:00.000Z' }),
      }));
    });
    vi.stubGlobal('fetch', fetchMock);

    render(<UpdateSettings />);
    expect(await screen.findByTestId('update-progress')).toBeTruthy();
    expect(pollCount).toBe(1);

    // Poll 2: network failure tolerated.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_STATUS_POLL_INTERVAL_MS);
    });
    expect(pollCount).toBe(2);
    expect(screen.getByTestId('update-progress')).toBeTruthy();
    expect(screen.getByTestId('update-reconnecting').textContent).toContain('Waiting for Soldeck');

    // Poll 3: HTTP 503 tolerated.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_STATUS_POLL_INTERVAL_MS);
    });
    expect(pollCount).toBe(3);
    expect(screen.getByTestId('update-progress')).toBeTruthy();
    expect(reload).not.toHaveBeenCalled();

    // Poll 4: done -> banner appears and polling stops.
    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_STATUS_POLL_INTERVAL_MS);
    });
    expect(pollCount).toBe(4);
    const result = await screen.findByTestId('update-result');
    expect(result.textContent).toContain('Updated to 0.1.0-alpha.2');

    await act(async () => {
      await vi.advanceTimersByTimeAsync(UPDATE_STATUS_POLL_INTERVAL_MS * 3);
    });
    expect(pollCount).toBe(4);
    expect(reload).toHaveBeenCalledTimes(1);
  });
});

describe('UpdateSettings final result banners', () => {
  test('renders done banner', async () => {
    // A page opened after the update shows the result and does not reload: it never watched the update run.
    const reload = vi.fn();
    vi.stubGlobal('location', { ...window.location, reload });
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(statusFixture({
      current: '0.1.0-alpha.2',
      latest: undefined,
      state: updateStateFixture('done', { finishedAt: '2026-12-17T10:02:00.000Z' }),
    }))));

    render(<UpdateSettings />);
    const banner = await screen.findByTestId('update-result');
    expect(banner.getAttribute('data-update-phase')).toBe('done');
    expect(banner.textContent).toContain('Updated to 0.1.0-alpha.2');
    expect(reload).not.toHaveBeenCalled();
  });

  test('renders rolled_back banner with previous version and failure message', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(statusFixture({
      state: updateStateFixture('rolled_back', {
        message: 'The new web build failed. Check .local/logs/update.log.',
        finishedAt: '2026-12-17T10:02:00.000Z',
      }),
    }))));

    render(<UpdateSettings />);
    const banner = await screen.findByTestId('update-result');
    expect(banner.getAttribute('data-update-phase')).toBe('rolled_back');
    expect(banner.textContent).toContain('The update did not finish; Soldeck is back on 0.1.0-alpha.1');
    expect(banner.textContent).toContain('The new web build failed. Check .local/logs/update.log.');
  });

  test('renders failed_before_stop banner showing nothing changed', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(statusFixture({
      state: updateStateFixture('failed_before_stop', {
        message: 'Could not verify the release tag signature.',
        finishedAt: '2026-12-17T10:00:20.000Z',
      }),
    }))));

    render(<UpdateSettings />);
    const banner = await screen.findByTestId('update-result');
    expect(banner.getAttribute('data-update-phase')).toBe('failed_before_stop');
    expect(banner.textContent).toContain('Could not verify the release tag signature.');
    expect(banner.textContent).toContain('Nothing changed; Soldeck is still on 0.1.0-alpha.1.');
  });

  test('renders failed_after_migration banner with backup file, repair commands, and rollback guide link', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(statusFixture({
      state: updateStateFixture('failed_after_migration', {
        message: 'Soldeck upgraded its database schema, then failed health checks.',
        backupFile: 'backups/soldeck-before-upgrade-v62.dump',
        repair: [
          'git checkout v0.1.0-alpha.1',
          'pnpm install --frozen-lockfile',
          'pg_restore -c backups/soldeck-before-upgrade-v62.dump',
        ],
        finishedAt: '2026-12-17T10:05:00.000Z',
      }),
    }))));

    render(<UpdateSettings />);
    const banner = await screen.findByTestId('update-result');
    expect(banner.getAttribute('data-update-phase')).toBe('failed_after_migration');
    expect(banner.textContent).toContain('Soldeck upgraded its database schema, then failed health checks.');
    expect(banner.textContent).toContain('backups/soldeck-before-upgrade-v62.dump');
    expect(banner.textContent).toContain('git checkout v0.1.0-alpha.1');
    expect(banner.textContent).toContain('pg_restore -c backups/soldeck-before-upgrade-v62.dump');
    const link = screen.getByRole('link', { name: /docs\/upgrading\.md — If something goes wrong/i });
    expect(link.getAttribute('href')).toBe(
      'https://github.com/psilly-billy/soldeck/blob/main/docs/upgrading.md#if-something-goes-wrong-roll-back',
    );
  });

  test('renders needs_manual_repair banner with exact repair commands', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(statusFixture({
      state: updateStateFixture('needs_manual_repair', {
        message: 'Automatic rollback could not replace node_modules.',
        repair: ['git checkout abc1234', 'pnpm install --frozen-lockfile', 'pnpm start'],
        finishedAt: '2026-12-17T10:04:00.000Z',
      }),
    }))));

    render(<UpdateSettings />);
    const banner = await screen.findByTestId('update-result');
    expect(banner.getAttribute('data-update-phase')).toBe('needs_manual_repair');
    expect(banner.textContent).toContain('Automatic rollback could not replace node_modules.');
    expect(banner.textContent).toContain('git checkout abc1234');
    expect(banner.textContent).toContain('pnpm install --frozen-lockfile');
  });

  test('renders cancelled banner', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(statusFixture({
      state: updateStateFixture('cancelled', { finishedAt: '2026-12-17T10:00:30.000Z' }),
    }))));

    render(<UpdateSettings />);
    const banner = await screen.findByTestId('update-result');
    expect(banner.getAttribute('data-update-phase')).toBe('cancelled');
    expect(banner.textContent).toContain('Update cancelled');
  });
});

describe('UpdateNotice sidebar chip during an active update', () => {
  test('shows "Updating…" linking to /settings#updates while an update is active', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(statusFixture({
      state: updateStateFixture('installing'),
    }))));

    render(<UpdateNotice />);
    const link = await screen.findByRole('link', { name: 'Updating…' });
    expect(link.getAttribute('href')).toBe('/settings#updates');
  });
});
