// @vitest-environment jsdom
/**
 * The Resources tab says where an unfinished Blueprint database setup stands and offers "Try setup
 * again" with a plain dialog (components/workspace/blueprint-setup-status.tsx).
 */
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { BlueprintSetupStatus } from '../packages/core/src/blueprints';
import { BlueprintSetupStatusList } from '../apps/web/src/components/workspace/blueprint-setup-status';

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const LAUNCH = '6f1c1b3e-2a4d-4c5e-9f60-7a8b9c0d1e2f';
const stopped: BlueprintSetupStatus = {
  launchId: LAUNCH, blueprintId: 'n8n-automation', service: 'flow-n8n', database: 'flow-db', state: 'follow_up_stopped',
  message: 'The change that connects flow-n8n to its database failed, so flow-n8n is not connected to its database.',
  nextAttemptAt: null, canRetry: true, imageWaiting: true,
};

function serve(answers: { setups: BlueprintSetupStatus[] }, retried: BlueprintSetupStatus) {
  const calls: { url: string; method: string; body: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    const body = init?.method === 'POST' ? retried : answers;
    return new Response(JSON.stringify(body), { status: init?.method === 'POST' ? 202 : 200, headers: { 'content-type': 'application/json' } });
  }));
  return calls;
}

describe('Resources tab: Blueprint database setup', () => {
  it('shows an unfinished setup, and "Try setup again" asks first, then sends the launch', async () => {
    const calls = serve({ setups: [stopped, { ...stopped, launchId: 'b2b2b2b2-2a4d-4c5e-9f60-7a8b9c0d1e2f', service: 'other', state: 'done' }] },
      { ...stopped, state: 'pending', canRetry: false, message: 'Soldeck sets up the database of flow-n8n within a minute.' });
    render(<BlueprintSetupStatusList environmentId="env-1" refreshKey="a" />);
    expect(await screen.findByText('Service not connected to its database: flow-n8n')).toBeTruthy();
    // A finished setup is not shown.
    expect(screen.queryByText(/: other$/)).toBeNull();
    fireEvent.click(screen.getByRole('button', { name: 'Try setup again' }));
    expect(screen.getByText(/requests the change that connects flow-n8n to flow-db again, with the values already in its secrets and the launch's image/))
      .toBeTruthy();
    expect(calls.filter(call => call.method === 'POST')).toEqual([]);
    fireEvent.click(screen.getAllByRole('button', { name: 'Try setup again' }).at(-1)!);
    await waitFor(() => expect(screen.getByText('Setting up the database: flow-n8n')).toBeTruthy());
    expect(calls.find(call => call.method === 'POST')).toEqual({
      url: '/api/environments/env-1/blueprints/setup', method: 'POST', body: { launchId: LAUNCH } });
  });

  it('shows nothing when every setup is done', async () => {
    const calls = serve({ setups: [{ ...stopped, state: 'done', canRetry: false }] }, stopped);
    const { container } = render(<BlueprintSetupStatusList environmentId="env-1" refreshKey="a" />);
    await waitFor(() => expect(calls).toHaveLength(1));
    expect(container.textContent).toBe('');
  });
});
