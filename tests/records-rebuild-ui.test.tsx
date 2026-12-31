// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  REBUILD_ENVIRONMENT_EXISTS_REFUSAL, REBUILD_EXPLANATION, REBUILD_LABEL, REBUILD_NEXT_STEP, REBUILD_STATE_CHANGED_CONFIRMATION,
  RECORDS_PANEL_TITLE,
  type RebuildResult, type RecordsCopyEntry, type RecordsCopyListing,
} from '../packages/core/src/records-rebuild';
import { RecordsCopiesPanel } from '../apps/web/src/components/workspace/records-copies-panel';

const { fetchJson, refresh } = vi.hoisted(() => ({ fetchJson: vi.fn(), refresh: vi.fn() }));
vi.mock('@/lib/api', async importOriginal => ({
  ...(await importOriginal<typeof import('../apps/web/src/lib/api')>()), fetchJson,
}));
vi.mock('next/navigation', () => ({ useRouter: () => ({ refresh }) }));
vi.mock('../apps/web/node_modules/next/navigation.js', () => ({ useRouter: () => ({ refresh }) }));

afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});

const install = '6f1c2e3d-0000-4000-8000-00000000abcd';

function copy(name: string, extra: Partial<RecordsCopyEntry> = {}): RecordsCopyEntry {
  return {
    bucket: 'proj-soldeck-state', key: `soldeck/org/${name}/records.json`, generation: '7', applicationId: 'app', applicationName: 'Shop',
    environmentId: name, environmentName: name, region: 'us-central1', resourceCount: 5, installId: install, installShortId: '6f1c2e3d',
    writtenAt: '2026-12-01T10:00:00Z', stateFound: true, refusal: null, confirmation: null, alsoIn: [],
    state: { found: true, generation: '3', copyGeneration: '3', changedSinceCopy: false, unknownResources: [], unreadable: false },
    live: { looksLive: false, lastSeenAt: '2026-12-01T10:00:00Z', seenBy: 'heartbeat', windowHours: 24, labelled: true }, ...extra,
  };
}

const listing: RecordsCopyListing = {
  cloudTargetId: 'target', readAt: '2026-12-11T10:00:00Z', bucketsChecked: ['proj-soldeck-state'], problems: [], error: null,
  otherProjectCopies: 2,
  copies: [
    copy('production'),
    copy('staging', { refusal: REBUILD_ENVIRONMENT_EXISTS_REFUSAL,
      live: { looksLive: true, lastSeenAt: '2026-12-11T09:00:00Z', seenBy: 'state_lock', windowHours: 24, labelled: false } }),
  ],
};

const result: RebuildResult = {
  environmentId: 'production', environmentName: 'production', applicationId: 'app', applicationName: 'Shop', applicationReused: false,
  resourceCount: 5, deploymentSourceCount: 1, originInstallId: install, notes: ['A note about names.'], looksLive: false,
};

describe('Records from another install', () => {
  it('reads only when asked, lists copies with who wrote them, and rebuilds one after confirming', async () => {
    fetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return { jobId: '11111111-1111-4111-8111-111111111111' };
      if (url.includes('/rebuild?job=')) return { status: 'succeeded', result };
      return { status: 'succeeded', result: listing };
    });
    render(<RecordsCopiesPanel targetId="target" disconnected={false} />);
    // Nothing is read on page load.
    expect(fetchJson).not.toHaveBeenCalled();
    fireEvent.click(screen.getByRole('button', { name: /Read records bucket/ }));
    const list = await screen.findByRole('list', { name: RECORDS_PANEL_TITLE });
    expect(fetchJson).toHaveBeenCalledWith('/api/cloud-targets/target/records-copies', expect.objectContaining({ method: 'POST' }));
    const [production, staging] = within(list).getAllByRole('listitem');
    expect(production.textContent).toContain('Shop / production');
    expect(production.textContent).toContain('written by install 6f1c2e3d');
    // A label is no sign of a running install: the line says the install was not seen running, and
    // that its resources are still labelled with its id.
    expect(production.textContent).toContain('was not seen running in the last 24 hours');
    expect(production.textContent).toContain('still labelled with its id');
    expect(staging.textContent).toContain('was seen running at');
    expect(staging.textContent).toContain('is currently changing this environment');
    expect(staging.textContent).toContain('may still be running');
    // Copies of other projects in a shared bucket are counted, never named.
    expect(document.body.textContent).toContain('2 records copies in these buckets belong to other projects and are not listed.');
    expect(staging.textContent).toContain(REBUILD_ENVIRONMENT_EXISTS_REFUSAL);
    expect(within(staging).getByRole('button', { name: REBUILD_LABEL }).getAttribute('aria-disabled')).toBe('true');

    fireEvent.click(within(production).getByRole('button', { name: REBUILD_LABEL }));
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain(REBUILD_EXPLANATION);
    fireEvent.click(within(dialog).getByRole('button', { name: 'Rebuild' }));
    await waitFor(() => expect(screen.getByText(/Rebuilt "production"/)).toBeTruthy());
    expect(fetchJson).toHaveBeenCalledWith('/api/cloud-targets/target/records-copies/rebuild', expect.objectContaining({
      method: 'POST', body: JSON.stringify({ bucket: 'proj-soldeck-state', key: 'soldeck/org/production/records.json', generation: '7' }),
    }));
    expect(document.body.textContent).toContain(REBUILD_NEXT_STEP);
    expect(document.body.textContent).toContain('A note about names.');
    expect(refresh).toHaveBeenCalled();
  });

  it('shows a refusal in the dialog and rebuilds nothing', async () => {
    fetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return { jobId: '11111111-1111-4111-8111-111111111111' };
      if (url.includes('/rebuild?job=')) return { status: 'refused', message: 'Refused for a plain reason.' };
      return { status: 'succeeded', result: { ...listing, copies: [copy('production')] } };
    });
    render(<RecordsCopiesPanel targetId="target" disconnected={false} />);
    fireEvent.click(screen.getByRole('button', { name: /Read records bucket/ }));
    fireEvent.click(await screen.findByRole('button', { name: REBUILD_LABEL }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Rebuild' }));
    await waitFor(() => expect(screen.getByRole('dialog').textContent).toContain('Refused for a plain reason.'));
    expect(refresh).not.toHaveBeenCalled();
  });

  it('a disconnected project cannot be read', () => {
    render(<RecordsCopiesPanel targetId="target" disconnected />);
    expect(screen.getByRole('button', { name: /Read records bucket/ }).getAttribute('aria-disabled')).toBe('true');
  });
});

describe('a copy older than the state', () => {
  it('asks to confirm in the dialog before it rebuilds, and sends the confirmation', async () => {
    const changed = copy('production', { confirmation: REBUILD_STATE_CHANGED_CONFIRMATION, alsoIn: ['shared-legacy-state'] });
    fetchJson.mockImplementation(async (url: string, init?: RequestInit) => {
      if (init?.method === 'POST') return { jobId: '11111111-1111-4111-8111-111111111111' };
      if (url.includes('/rebuild?job=')) return { status: 'succeeded', result };
      return { status: 'succeeded', result: { ...listing, otherProjectCopies: 0, copies: [changed] } };
    });
    render(<RecordsCopiesPanel targetId="target" disconnected={false} />);
    fireEvent.click(screen.getByRole('button', { name: /Read records bucket/ }));
    const [item] = within(await screen.findByRole('list', { name: RECORDS_PANEL_TITLE })).getAllByRole('listitem');
    expect(item.textContent).toContain(REBUILD_STATE_CHANGED_CONFIRMATION);
    expect(item.textContent).toContain('An older copy of this environment is also in gs://shared-legacy-state');
    expect(document.body.textContent).not.toContain('belong to other projects');
    fireEvent.click(within(item).getByRole('button', { name: REBUILD_LABEL }));
    const dialog = await screen.findByRole('dialog');
    const button = within(dialog).getByRole('button', { name: 'Rebuild' }) as HTMLButtonElement;
    expect(button.disabled).toBe(true);
    fireEvent.click(within(dialog).getByRole('checkbox'));
    expect(button.disabled).toBe(false);
    fireEvent.click(button);
    await waitFor(() => expect(screen.getByText(/Rebuilt "production"/)).toBeTruthy());
    expect(fetchJson).toHaveBeenCalledWith('/api/cloud-targets/target/records-copies/rebuild', expect.objectContaining({
      body: JSON.stringify({ bucket: 'proj-soldeck-state', key: 'soldeck/org/production/records.json', generation: '7', confirmStateChanged: true }),
    }));
  });
});
