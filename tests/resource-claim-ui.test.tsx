// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  CLAIM_RISK_EXPLANATION, CLAIM_UNSUPPORTED_TYPE_REFUSAL, FOREIGN_INSTALL_EXPLANATION, FOREIGN_INSTALL_LABEL,
  installConflict, type ExternalResource,
} from '../packages/core/src/index';
import { buildResourceMap } from '../apps/web/src/components/workspace/resource-map-model';
import { claimGate, claimTargets, type ClaimOptions } from '../apps/web/src/components/workspace/claim-resource-sheet';
import {
  FOREIGN_INSTALL_GROUP_CLAIM_DESCRIPTION, FOREIGN_INSTALL_ROW_CLAIM_EXPLANATION, SystemResourcesGroup,
} from '../apps/web/src/components/workspace/system-resources';

const { sendJson } = vi.hoisted(() => ({ sendJson: vi.fn() }));
// The claim is sent through sendWithOverrides; cancelling through sendJson. One mock records both.
vi.mock('@/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../apps/web/src/lib/api')>()), sendJson, sendWithOverrides: sendJson,
}));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const now = '2026-12-01T10:00:00Z';
const otherInstall = '6f1c2e3d-0000-4000-8000-00000000abcd';
const env = '9a8b7c6d-1111-4111-8111-111111111111';

function external(id: string, kind: ExternalResource['resourceType']): ExternalResource {
  return {
    id, nativeName: id, resourceType: kind, metadata: {}, cloudTargetId: 'target', projectId: 'project', organizationId: 'org',
    cloudTargetDisplayName: 'Project', ownership: 'external', region: 'us-central1', status: 'ready',
    consoleUrl: 'https://console.cloud.google.com/', lastSyncedAt: now,
    foreignInstall: { label: FOREIGN_INSTALL_LABEL, reason: FOREIGN_INSTALL_EXPLANATION, environmentId: env, installId: otherInstall },
  };
}

function rows() {
  return buildResourceMap({
    managed: [], external: [external('their-web', 'service'), external('their-db', 'database')],
    changes: [], environmentId: null, targetId: 'target', projectId: 'project', region: 'us-central1',
  }).system;
}

const environments = [
  { id: 'e1', name: 'dev', protectionTier: 'standard' },
  { id: 'e2', name: 'copied', protectionTier: 'standard', installConflict: installConflict('copied_database', otherInstall) },
];

/** Visible but blocked: natively disabled, or a GatedButton (aria-disabled, reason announced). */
function blocked(element: HTMLButtonElement) {
  return element.disabled || element.getAttribute('aria-disabled') === 'true';
}

function group(options: ClaimOptions) {
  render(<SystemResourcesGroup resources={rows()} claim={options} />);
  const region = screen.getByRole('region', { name: FOREIGN_INSTALL_LABEL });
  const row = (name: string) => within(region).getByText(name).closest('li') as HTMLElement;
  return { button: (name: string) => within(row(name)).getByRole<HTMLButtonElement>('button', { name: 'This is mine' }), row };
}

describe('This is mine', () => {
  it('is enabled for anyone signed in, only on services; disabled with the reason for a disconnected project', () => {
    const disconnected = group({ environments, disconnected: true });
    expect(blocked(disconnected.button('their-web'))).toBe(true);
    expect(disconnected.row('their-web').textContent).toContain('Reconnect this GCP project from Projects to claim a resource.');
    cleanup();
    const asAdmin = group({ environments });
    expect(blocked(asAdmin.button('their-web'))).toBe(false);
    // Other types are not offered: no button, a plain reason and what to do instead.
    expect(within(asAdmin.row('their-db')).queryByRole('button')).toBeNull();
    expect(asAdmin.row('their-db').textContent).toContain(CLAIM_UNSUPPORTED_TYPE_REFUSAL);
    // They come back with their whole environment ("Rebuild this environment here"), or in the console.
    expect(CLAIM_UNSUPPORTED_TYPE_REFUSAL).toMatch(/only by rebuilding its whole environment/);
    expect(CLAIM_UNSUPPORTED_TYPE_REFUSAL).toMatch(/"Rebuild this environment here"/);
    expect(CLAIM_UNSUPPORTED_TYPE_REFUSAL).toMatch(/Google Cloud console/);
  });

  it('never says "read-only; change it from that install" next to the claim', () => {
    const { row } = group({ environments });
    const region = screen.getByRole('region', { name: FOREIGN_INSTALL_LABEL });
    expect(region.textContent).not.toMatch(/read-only|change (it|them) from that install/);
    expect(region.textContent).toContain(FOREIGN_INSTALL_GROUP_CLAIM_DESCRIPTION);
    expect(row('their-web').textContent).toContain(FOREIGN_INSTALL_ROW_CLAIM_EXPLANATION);
  });

  it('never offers an environment in install conflict', () => {
    expect(claimTargets(environments).map(item => item.name)).toEqual(['dev']);
    expect(claimGate({ kind: 'service', origin: 'external' }, { environments: [environments[1]] }))
      .toContain('No environment of this project can receive it');
  });

  it('explains the risk, shows the labels, and needs the exact name before it starts the claim', async () => {
    sendJson.mockResolvedValue({ id: 'c1', status: 'planning', environmentId: 'e1', identity: {}, preview: null });
    const { button } = group({ environments });
    fireEvent.click(button('their-web'));
    const sheet = document.querySelector('[data-claim-sheet]') as HTMLElement;
    expect(sheet.textContent).toContain(CLAIM_RISK_EXPLANATION);
    // The title's "?" sits with the name, not as its own flex item with a gap before it (round 14).
    const title = within(sheet).getByRole('heading', { name: 'Claim their-web?' });
    expect(title.querySelector('.font-mono')!.parentElement).not.toBe(title);
    const labels = sheet.querySelector('[data-claim-labels]')!;
    // Plain words: no label keys, no raw environment id; the short install id is a secondary detail.
    expect(labels.textContent).not.toContain(env);
    expect(labels.textContent).not.toMatch(/soldeck-env|soldeck-install/);
    expect(labels.textContent).toContain('Another Soldeck install');
    expect(labels.textContent).toContain('Install 6f1c2e3d');
    expect(labels.textContent).toContain('An environment this install doesn\'t know');
    const select = within(sheet).getByRole<HTMLSelectElement>('combobox', { name: 'Environment' });
    expect([...select.options].map(option => option.value)).toEqual(['e1']);
    expect([...select.options].map(option => option.textContent)).toEqual(['dev (Standard)']);
    const submit = within(sheet).getByRole<HTMLButtonElement>('button', { name: 'Check and preview claim' });
    expect(submit.disabled).toBe(true);
    // The preview step changes nothing, so it is not styled destructive; the name field looks editable.
    expect(submit.className).not.toMatch(/(^| )bg-destructive/);
    expect(within(sheet).getByLabelText(/to confirm/).className).toMatch(/bg-background/);
    fireEvent.change(within(sheet).getByLabelText(/to confirm/), { target: { value: 'their-web ' } });
    expect(submit.disabled).toBe(true);
    fireEvent.change(within(sheet).getByLabelText(/to confirm/), { target: { value: 'their-web' } });
    expect(submit.disabled).toBe(false);
    fireEvent.click(submit);
    await vi.waitFor(() => expect(sendJson).toHaveBeenCalledWith('/api/external-resources/their-web/claim',
      expect.objectContaining({ environmentId: 'e1', confirmationName: 'their-web' })));
  });
});

describe('closing the claim sheet', () => {
  const awaiting = {
    id: 'c9', status: 'awaiting_confirmation', environmentId: 'e1', identity: {}, previewDigest: 'd',
    preview: { canConfirm: true, imports: 1, forgets: 0, stateAddress: 'x', diff: { toCreate: 0, toUpdate: 0, toDestroy: 0 }, limitations: [], dependencies: [] },
  };

  async function prepare() {
    sendJson.mockImplementation(async (url: string) => url.endsWith('/claim') ? awaiting : {});
    const { button } = group({ environments });
    fireEvent.click(button('their-web'));
    const sheet = document.querySelector('[data-claim-sheet]') as HTMLElement;
    fireEvent.change(within(sheet).getByLabelText(/to confirm/), { target: { value: 'their-web' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Check and preview claim' }));
    await vi.waitFor(() => expect(within(sheet).getByRole('button', { name: 'Cancel claim' })).toBeTruthy());
  }

  it('Escape cancels a claim that is waiting for confirmation, once', async () => {
    await prepare();
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    await vi.waitFor(() => expect(sendJson).toHaveBeenCalledWith('/api/ownership-changes/c9/cancel', {}));
    await vi.waitFor(() => expect(document.querySelector('[data-claim-sheet]')).toBeNull());
    expect(sendJson.mock.calls.filter(([url]) => url === '/api/ownership-changes/c9/cancel')).toHaveLength(1);
  });

  it('the close button cancels it too', async () => {
    await prepare();
    fireEvent.click(screen.getByRole('button', { name: /close/i }));
    await vi.waitFor(() => expect(sendJson).toHaveBeenCalledWith('/api/ownership-changes/c9/cancel', {}));
    expect(sendJson.mock.calls.filter(([url]) => url === '/api/ownership-changes/c9/cancel')).toHaveLength(1);
  });

  it('"Cancel claim" cancels it once and closes', async () => {
    await prepare();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel claim' }));
    await vi.waitFor(() => expect(document.querySelector('[data-claim-sheet]')).toBeNull());
    expect(sendJson.mock.calls.filter(([url]) => url === '/api/ownership-changes/c9/cancel')).toHaveLength(1);
  });

  it('a claim that arrives after the sheet was closed is cancelled at once', async () => {
    let resolveClaim: (value: unknown) => void = () => {};
    sendJson.mockImplementation((url: string) => url.endsWith('/claim')
      ? new Promise(resolve => { resolveClaim = resolve; }) : Promise.resolve({}));
    const { button } = group({ environments });
    fireEvent.click(button('their-web'));
    const sheet = document.querySelector('[data-claim-sheet]') as HTMLElement;
    fireEvent.change(within(sheet).getByLabelText(/to confirm/), { target: { value: 'their-web' } });
    fireEvent.click(within(sheet).getByRole('button', { name: 'Check and preview claim' }));
    await vi.waitFor(() => expect(sendJson).toHaveBeenCalledWith('/api/external-resources/their-web/claim', expect.anything()));
    fireEvent.keyDown(document.activeElement ?? document.body, { key: 'Escape' });
    resolveClaim({ ...awaiting, status: 'planning' });
    await vi.waitFor(() => expect(sendJson).toHaveBeenCalledWith('/api/ownership-changes/c9/cancel', {}));
  });
});
