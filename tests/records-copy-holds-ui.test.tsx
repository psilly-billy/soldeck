// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render as baseRender, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';
import {
  OTHER_COPY_STOPPED_LABEL, RECORDS_COPY_REPLACE_LABEL, recordsCopyHoldText, type InstallIdentitySummary, type RecordsCopyHold,
} from '../packages/core/src';
import { InstallPrompt } from '../apps/web/src/components/install/install-prompt';

const router: AppRouterInstance = {
  push: vi.fn(), refresh: vi.fn(), replace: vi.fn(), back: vi.fn(), forward: vi.fn(), prefetch: vi.fn(), bfcacheId: 'test',
};
const render = (ui: ReactElement) => baseRender(<AppRouterContext.Provider value={router}>{ui}</AppRouterContext.Provider>);

const OTHER_INSTANCE = 'dddddddd-4444-4444-8444-444444444444';
const newer: RecordsCopyHold = {
  kind: 'records_copy_newer', environmentId: 'env-newer', environmentName: 'production', cloudTargetId: 't1', projectId: 'acme-prod',
  message: recordsCopyHoldText('records_copy_newer', ''), bucketGeneration: '41', bucketWrittenAt: new Date(Date.now() - 3600_000).toISOString(),
};
const running: RecordsCopyHold = {
  kind: 'another_running_copy', environmentId: 'env-running', environmentName: 'staging', cloudTargetId: 't1', projectId: 'acme-prod',
  message: recordsCopyHoldText('another_running_copy', OTHER_INSTANCE), otherInstanceId: OTHER_INSTANCE,
  seenAt: new Date(Date.now() - 600_000).toISOString(),
};

function summary(holds: RecordsCopyHold[]): InstallIdentitySummary {
  return {
    installId: 'cccccccc-3333-4333-8333-333333333333', shortId: 'cccccccc', createdAt: new Date().toISOString(), fingerprintKnown: true,
    history: [], conflicts: [], takeOverCandidates: [], liveInstall: null, copyAnswer: null, askTakeOver: false,
    recordsCopyHolds: holds,
  } as InstallIdentitySummary;
}

type Call = { url: string; method: string; body: unknown };
function stubApi(initial: InstallIdentitySummary, after: InstallIdentitySummary) {
  const calls: Call[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: string | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    calls.push({ url, method, body: init?.body ? JSON.parse(String(init.body)) : null });
    if (url === '/api/auth/session') return Response.json({ signedIn: true, account: 'ada@example.com', actor: 'ada@example.com', organizationId: 'org' });
    if (method === 'POST' && url.startsWith('/api/install/')) return Response.json(after);
    if (url === '/api/install') return Response.json(initial);
    return Response.json({});
  }));
  return calls;
}

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

describe('records-copy holds at the top of every page', () => {
  it.each(['/', '/settings'])('are shown on %s, name each environment and explain why changes stopped', async pathname => {
    stubApi(summary([newer, running]), summary([]));
    render(<InstallPrompt account="ada@example.com" pathname={pathname} />);
    const banner = await screen.findByTestId('records-copy-holds');
    expect(within(banner).getByRole('heading').textContent).toContain('Soldeck stopped changing 2 environments until you decide');
    expect(within(screen.getByTestId('records-copy-holds-newer')).getByText(newer.message)).toBeTruthy();
    expect(within(screen.getByTestId('records-copy-holds-running')).getByText(running.message)).toBeTruthy();
    expect(banner.textContent).toContain('production');
    expect(banner.textContent).toContain('staging');
    expect(banner.textContent).toContain('acme-prod');
  });

  it('replaces the copy only after the environment\'s name is typed, sending the generation it was shown', async () => {
    const calls = stubApi(summary([newer]), summary([]));
    render(<InstallPrompt account="ada@example.com" pathname="/" />);
    const banner = await screen.findByTestId('records-copy-holds');
    fireEvent.click(within(banner).getByRole('button', { name: `${RECORDS_COPY_REPLACE_LABEL}…` }));
    const replace = within(banner).getByRole('button', { name: 'Replace the copy' }) as HTMLButtonElement;
    expect(replace.disabled).toBe(true);
    fireEvent.change(within(banner).getByLabelText(/Type the environment's name/), { target: { value: 'production' } });
    expect(replace.disabled).toBe(false);
    await act(async () => { fireEvent.click(replace); });
    expect(calls.find(call => call.method === 'POST')).toEqual({
      url: '/api/install/records-copy/replace', method: 'POST',
      body: { environmentId: 'env-newer', bucketGeneration: '41', confirmation: 'production' },
    });
    expect(screen.queryByTestId('records-copy-holds')).toBeNull();
  });

  it('says the other copy is stopped only after the box is ticked', async () => {
    const calls = stubApi(summary([running]), summary([]));
    render(<InstallPrompt account="ada@example.com" pathname="/" />);
    const banner = await screen.findByTestId('records-copy-holds');
    const stopped = within(banner).getByRole('button', { name: OTHER_COPY_STOPPED_LABEL }) as HTMLButtonElement;
    expect(stopped.disabled).toBe(true);
    fireEvent.click(within(banner).getByRole('checkbox'));
    await act(async () => { fireEvent.click(stopped); });
    expect(calls.find(call => call.method === 'POST')).toMatchObject({ url: '/api/install/records-copy/other-stopped' });
    expect(screen.queryByTestId('records-copy-holds')).toBeNull();
  });
});
