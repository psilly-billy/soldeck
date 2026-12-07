// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { DiscoverySchedule } from '../packages/core/src';
import { DiscoveryScheduleControls } from '../apps/web/src/components/workspace/discovery-schedule-controls';

const mockNotify = vi.fn();

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => ({
    target: {
      id: '11111111-1111-4111-8111-111111111111',
      projectId: 'soldeck-sandbox',
    },
    notify: mockNotify,
  }),
}));

function makeSchedule(overrides: Partial<DiscoverySchedule> = {}): DiscoverySchedule {
  return {
    cloudTargetId: '11111111-1111-4111-8111-111111111111',
    enabled: false,
    intervalMinutes: 1440,
    nextRunAt: null,
    lastEnqueuedAt: null,
    lastDiscoveryId: null,
    updatedAt: '2026-12-02T15:00:00.000Z',
    ...overrides,
  };
}

afterEach(() => {
  cleanup();
  mockNotify.mockReset();
  vi.unstubAllGlobals();
});

describe('DiscoveryScheduleControls', () => {
  it('loads schedule, enables it, and updates scan interval', async () => {
    const patches: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input, init) => {
      if (init?.method === 'PATCH') {
        const body = JSON.parse(String(init.body));
        patches.push(body);
        return Response.json(makeSchedule({
          enabled: body.enabled ?? true,
          intervalMinutes: body.intervalMinutes ?? 1440,
          nextRunAt: '2026-12-02T16:00:00.000Z',
        }));
      }
      return Response.json(makeSchedule());
    }));

    render(<DiscoveryScheduleControls />);
    expect(await screen.findByText('Paused')).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Enable schedule' }));
    });
    expect(patches[0]).toEqual({ enabled: true });
    expect(screen.getByText('Enabled')).toBeTruthy();

    fireEvent.change(screen.getByLabelText('Sync interval'), { target: { value: '60' } });
    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save interval' }));
    });
    expect(patches[1]).toEqual({ intervalMinutes: 60 });
  });

  it('is never gated by a role (it only changes Soldeck records), only by a disconnected project', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeSchedule({ enabled: true, nextRunAt: '2026-12-02T16:00:00.000Z' }))));

    const { rerender } = render(<DiscoveryScheduleControls />);
    const pauseBtn = await screen.findByRole<HTMLButtonElement>('button', { name: 'Pause schedule' });
    expect(pauseBtn.disabled).toBe(false);
    expect(screen.queryByText(/Operators and administrators/)).toBeNull();

    rerender(<DiscoveryScheduleControls disconnected />);
    expect(screen.getByRole<HTMLButtonElement>('button', { name: 'Pause schedule' }).disabled).toBe(true);
    expect(screen.getByText(/Reconnect this project/)).toBeTruthy();
  });
});

describe('DiscoveryScheduleControls when paused (N13)', () => {
  it('says since when and by whom it was paused, and names the last scheduled sync', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeSchedule({
      pausedAt: '2026-12-02T15:00:00.000Z', pausedBy: 'ada@example.com', lastEnqueuedAt: '2026-12-01T10:00:00.000Z',
    }))));
    render(<DiscoveryScheduleControls />);
    expect(await screen.findByText('Paused')).toBeTruthy();
    expect(screen.getByTestId('schedule-paused-at').textContent).toMatch(/^since .+\(ada@example\.com\)$/);
    expect(screen.getByText(/Last scheduled sync/)).toBeTruthy();
  });

  it('says when no scheduled sync has run', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json(makeSchedule())));
    render(<DiscoveryScheduleControls />);
    expect(await screen.findByText(/No scheduled sync has run yet/)).toBeTruthy();
    expect(screen.queryByTestId('schedule-paused-at')).toBeNull();
  });
});
