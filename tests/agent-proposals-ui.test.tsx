// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:4123/projects/11111111-1111-4111-8111-111111111111/environments/22222222-2222-4222-8222-222222222222"}

/**
 * Environment page AI agent proposal cards and pre-filled service forms:
 * - renders rows, changed highlights, risk warnings, full variable values, and plain-text notes;
 * - dismisses proposals via POST /api/agent-proposals/{id}/dismiss;
 * - stale proposals explain why and offer only Dismiss;
 * - "Use this proposal" opens the existing form pre-filled for an edit, a new service, and a new
 *   service with an image, marks the proposal used only after a successful save, and leaves it
 *   waiting when the form is closed or save fails;
 * - a proposal of a new image for an existing service opens the deploy form for that service, and a
 *   proposal to delete a service opens the usual delete confirmation; each is marked used with what
 *   the person's own deploy or delete became;
 * - forms behave as before when the new optional props are omitted.
 */
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import type { CloudTarget, Environment, ManagedResource } from '../packages/core/src/index';
import type { ProposalCard } from '../apps/web/src/agent/proposals';
import { ContainerImageDeploy } from '../apps/web/src/components/services/container-image-deploy';
import { resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { AgentProposalsSection } from '../apps/web/src/components/workspace/agent-proposals';
import { RemoveResourceDialog } from '../apps/web/src/components/workspace/remove-resource-dialog';
import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';
import { WorkspaceProvider, useWorkspace } from '../apps/web/src/components/workspace/workspace-context';
import { ALL_CHECKED_PERMISSIONS, summarizeProjectAccess } from '../packages/core/src/gcp-permissions';
import { workspaceSnapshotResponse } from './workspace-snapshot-fixture';

const TARGET: CloudTarget = {
  id: '11111111-1111-4111-8111-111111111111',
  organizationId: '00000000-0000-4000-8000-000000000001',
  projectId: 'acme-sandbox-42',
  displayName: 'Sandbox',
  defaultRegion: 'us-central1',
  status: 'healthy',
  diagnostics: [],
};

const ENVIRONMENT: Environment = {
  id: '22222222-2222-4222-8222-222222222222',
  organizationId: TARGET.organizationId,
  applicationId: '33333333-3333-4333-8333-333333333333',
  cloudTargetId: TARGET.id,
  name: 'staging',
  protectionTier: 'standard',
  reviewChanges: true,
};

const EXISTING_SERVICE_ID = '44444444-4444-4444-8444-444444444444';
const FULL_DIGEST_IMAGE = `us-central1-docker.pkg.dev/acme-sandbox-42/apps/api@sha256:${'a'.repeat(64)}`;

const EXISTING_SERVICE: ManagedResource = {
  id: EXISTING_SERVICE_ID,
  organizationId: TARGET.organizationId,
  environmentId: ENVIRONMENT.id,
  resourceType: 'service',
  name: 'web',
  computeDriver: 'cloud_run',
  consoleUrl: null,
  status: 'healthy',
  spec: {
    name: 'web',
    port: 8080,
    cpuPreset: '1',
    memoryPreset: '512Mi',
    minInstances: 0,
    maxInstances: 3,
    ingress: 'private',
    computeDriver: 'cloud_run',
    env: [{ name: 'API_BASE', value: 'https://old.internal.example' }],
  },
  createdAt: '2026-12-18T10:00:00.000Z',
  updatedAt: '2026-12-18T10:00:00.000Z',
};

function makeEditProposal(overrides: Partial<ProposalCard> = {}): ProposalCard {
  return {
    id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
    kind: 'service',
    agentName: 'Claude Code',
    serviceName: 'web',
    createdAt: '2026-12-19T06:00:00.000Z',
    isNewService: false,
    stale: false,
    rows: [
      { label: 'CPU', current: '1', proposed: '2', changed: true, risk: 'Can cost more.' },
      { label: 'Memory', current: '512Mi', proposed: '1Gi', changed: true, risk: 'Can cost more.' },
      { label: 'Port', current: '8080', proposed: '8080', changed: false, risk: null },
      {
        label: 'Who can reach it',
        current: "Internal: only from inside the project's network",
        proposed: 'Authenticated: from the internet, callers need Google Cloud permission',
        changed: true,
        risk: 'Reachable from the internet.',
      },
      {
        label: 'Variable API_BASE',
        current: 'https://old.internal.example',
        proposed: 'https://new.internal.example/v2?token=visible-in-full',
        changed: true,
        risk: 'A variable value the service will use: check where it points.',
      },
    ],
    note: 'Line one with <img src=x onerror=alert(1)>\nLine two with https://untrusted.example/click',
    formSettings: {
      kind: 'service',
      isNewService: false,
      resourceId: EXISTING_SERVICE_ID,
      serviceName: 'web',
      spec: {
        name: 'web',
        port: 8080,
        cpuPreset: '2',
        memoryPreset: '1Gi',
        minInstances: 0,
        maxInstances: 3,
        ingress: 'public',
        computeDriver: 'cloud_run',
        env: [{ name: 'API_BASE', value: 'https://new.internal.example/v2?token=visible-in-full' }],
      },
      image: null,
    },
    ...overrides,
  };
}

function makeNewServiceProposal(overrides: Partial<ProposalCard> = {}): ProposalCard {
  return {
    id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
    kind: 'service',
    agentName: 'Helper',
    serviceName: 'worker-api',
    createdAt: '2026-12-19T06:05:00.000Z',
    isNewService: true,
    stale: false,
    rows: [
      { label: 'Name', current: null, proposed: 'worker-api', changed: true, risk: null },
      { label: 'CPU', current: null, proposed: '2', changed: true, risk: null },
      { label: 'Memory', current: null, proposed: '1Gi', changed: true, risk: null },
      { label: 'Minimum instances', current: null, proposed: '1', changed: true, risk: 'Instances that always run cost money even without traffic.' },
      { label: 'Maximum instances', current: null, proposed: '5', changed: true, risk: null },
      { label: 'Port', current: null, proposed: '3000', changed: true, risk: null },
      { label: 'Who can reach it', current: null, proposed: "Internal: only from inside the project's network", changed: true, risk: null },
      { label: 'Variable WORKER_MODE', current: null, proposed: 'batch-full-value', changed: true, risk: 'A variable value the service will use: check where it points.' },
    ],
    note: 'Created for background processing.',
    formSettings: {
      kind: 'service',
      isNewService: true,
      resourceId: null,
      serviceName: 'worker-api',
      spec: {
        name: 'worker-api',
        port: 3000,
        cpuPreset: '2',
        memoryPreset: '1Gi',
        minInstances: 1,
        maxInstances: 5,
        ingress: 'private',
        computeDriver: 'cloud_run',
        env: [{ name: 'WORKER_MODE', value: 'batch-full-value' }],
      },
      image: null,
    },
    ...overrides,
  };
}

function makeImageServiceProposal(overrides: Partial<ProposalCard> = {}): ProposalCard {
  return {
    id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
    kind: 'service',
    agentName: 'DeployBot',
    serviceName: 'api',
    createdAt: '2026-12-19T06:10:00.000Z',
    isNewService: true,
    stale: false,
    rows: [
      { label: 'Name', current: null, proposed: 'api', changed: true, risk: null },
      { label: 'Image', current: null, proposed: FULL_DIGEST_IMAGE, changed: true, risk: "New code: approving runs this image with this service's access." },
      { label: 'CPU', current: null, proposed: '2', changed: true, risk: null },
      { label: 'Memory', current: null, proposed: '1Gi', changed: true, risk: null },
      { label: 'Minimum instances', current: null, proposed: '1', changed: true, risk: 'Instances that always run cost money even without traffic.' },
      { label: 'Maximum instances', current: null, proposed: '4', changed: true, risk: null },
      { label: 'Port', current: null, proposed: '4000', changed: true, risk: null },
      { label: 'Who can reach it', current: null, proposed: "Internal: only from inside the project's network", changed: true, risk: null },
      { label: 'Variable LOG_LEVEL', current: null, proposed: 'debug', changed: true, risk: 'A variable value the service will use: check where it points.' },
    ],
    note: 'First container image deployment.',
    formSettings: {
      kind: 'service',
      isNewService: true,
      resourceId: null,
      serviceName: 'api',
      spec: {
        name: 'api',
        port: 4000,
        cpuPreset: '2',
        memoryPreset: '1Gi',
        minInstances: 1,
        maxInstances: 4,
        ingress: 'private',
        computeDriver: 'cloud_run',
        env: [{ name: 'LOG_LEVEL', value: 'debug' }],
      },
      image: FULL_DIGEST_IMAGE,
    },
    ...overrides,
  };
}

interface RecordedRequest {
  url: string;
  method: string;
  body?: unknown;
}

function stubWorkspaceFetch(options: {
  /** A function: the list as the server would answer it at that moment (it may wait). */
  proposals: ProposalCard[] | (() => ProposalCard[] | Promise<ProposalCard[]>);
  managed?: ManagedResource[] | (() => ManagedResource[]);
  onServicePost?: (body: Record<string, unknown>) => Response;
  onDismissPost?: (url: string) => Response;
  onUsedPost?: (url: string, body: Record<string, unknown>) => Response | Promise<Response>;
  /** The id of the deployment a deploy to an existing service answers with. */
  deploymentId?: string;
  /** The id of the change a delete of a service answers with. */
  deletionChangeId?: string;
}) {
  const requests: RecordedRequest[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) as Record<string, unknown> : undefined;
    requests.push({ url, method, body });

    if (url.includes('/api/cloud-targets/') && url.includes('/access')) {
      return Response.json({
        project: { cloudTargetId: TARGET.id, projectId: TARGET.projectId, name: TARGET.displayName },
        access: summarizeProjectAccess(TARGET.projectId, ALL_CHECKED_PERMISSIONS, 'you@example.com'),
      });
    }
    if (url === `/api/environments/${ENVIRONMENT.id}/agent-proposals` && method === 'GET') {
      return Response.json({ proposals: typeof options.proposals === 'function' ? await options.proposals() : options.proposals });
    }
    if (url.endsWith('/dismiss') && method === 'POST') {
      return options.onDismissPost ? options.onDismissPost(url) : Response.json({ ok: true });
    }
    if (url.endsWith('/used') && method === 'POST') {
      return options.onUsedPost ? await options.onUsedPost(url, body ?? {}) : Response.json({ ok: true });
    }
    if (url === `/api/environments/${ENVIRONMENT.id}/services` && method === 'POST') {
      if (options.onServicePost) return options.onServicePost(body ?? {});
      return Response.json({
        resource: { id: '55555555-5555-4555-8555-555555555555', name: String(body?.name ?? 'web') },
        change: { id: '99999999-9999-4999-8999-999999999999', status: 'planning' },
      }, { status: 202 });
    }
    if (url === `/api/environments/${ENVIRONMENT.id}/services` && method === 'DELETE') {
      return Response.json({
        resource: { id: EXISTING_SERVICE_ID, name: 'web' },
        change: { id: options.deletionChangeId ?? '99999999-9999-4999-8999-999999999998', action: 'destroy', status: 'planning' },
      }, { status: 202 });
    }
    if (url === `/api/environments/${ENVIRONMENT.id}/deployments` && method === 'POST') {
      return Response.json({ id: options.deploymentId ?? 'deployment-1', status: 'queued' }, { status: 202 });
    }
    if (url.startsWith('/api/deployments/')) return Response.json({ id: url.split('/').at(-1), status: 'rolling_out' });
    if (url.includes(`/api/environments/${ENVIRONMENT.id}/changes?changeId=`)) {
      return Response.json({ status: 'awaiting_confirmation' });
    }
    if (url === `/api/environments/${ENVIRONMENT.id}/workspace`) {
      return workspaceSnapshotResponse({
        managed: typeof options.managed === 'function' ? options.managed() : options.managed ?? [EXISTING_SERVICE],
      });
    }
    if (url.startsWith('/api/external-resources')) {
      return Response.json({ resources: [], cloudTargets: [{ ...TARGET, lastDiscoveredAt: '2026-12-19T00:00:00.000Z' }] });
    }
    if (url.endsWith('/audit')) return Response.json([]);
    if (url.startsWith('/api/audit-log')) return Response.json({ entries: [] });
    return Response.json({});
  }));
  return requests;
}

function OpenBlankServiceFormButton() {
  const { openForm } = useWorkspace();
  return <button type="button" onClick={() => openForm('service')}>Open blank service form</button>;
}

function DeleteByHandButton() {
  const { askRemove, resources } = useWorkspace();
  const web = (resources ?? []).find(item => item.id === EXISTING_SERVICE_ID);
  return <button type="button" onClick={() => { if (web) askRemove(web); }}>Delete web by hand</button>;
}

function renderHarness(options: { disconnected?: boolean; includeBlankTrigger?: boolean; includeDeleteTrigger?: boolean } = {}) {
  return render(
    <WorkspaceProvider
      target={TARGET}
      environment={ENVIRONMENT}
      initialExternalResources={[]}
      initialAuditEntries={[]}
      standalone
    >
      <AgentProposalsSection disconnected={options.disconnected} pollIntervalMs={60_000} imageDebounceMs={0} />
      <ResourceFormSheet />
      <RemoveResourceDialog />
      {options.includeBlankTrigger && <OpenBlankServiceFormButton />}
      {options.includeDeleteTrigger && <DeleteByHandButton />}
    </WorkspaceProvider>,
  );
}

beforeEach(() => {
  if (!HTMLElement.prototype.scrollTo) {
    HTMLElement.prototype.scrollTo = () => {};
  }
});

afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  resetProjectAccessCache();
});

describe('AgentProposalsSection', () => {
  test('renders heading, rows, changed highlight, risks, full variable values, and inert plain-text note', async () => {
    const proposal = makeEditProposal();
    stubWorkspaceFetch({ proposals: [proposal] });

    renderHarness();

    const card = await screen.findByTestId('agent-proposal-card');
    expect(within(card).getByRole('heading', { name: 'AI agent Claude Code proposes: service web' })).toBeTruthy();
    expect(within(card).getByText('Change to an existing service')).toBeTruthy();

    // A change lists only the settings it changes; the rest are one click away, with "Changed" tags.
    expect(within(card).getAllByTestId('proposal-row')).toHaveLength(4);
    expect(within(card).getByRole('columnheader', { name: 'Current value' })).toBeTruthy();
    expect(within(card).queryByText('Changed')).toBeNull();
    expect(card.textContent).not.toContain('8080');
    fireEvent.click(within(card).getByRole('button', { name: 'Show all settings' }));
    const rows = within(card).getAllByTestId('proposal-row');
    expect(rows).toHaveLength(5);
    expect(rows[0]!.getAttribute('data-changed')).toBe('true');
    expect(rows[2]!.getAttribute('data-changed')).toBe('false');
    expect(within(card).getAllByText('Changed')).toHaveLength(4);
    fireEvent.click(within(card).getByRole('button', { name: 'Show only the changes' }));
    expect(within(card).getAllByTestId('proposal-row')).toHaveLength(4);

    // Variable values are displayed in full, unmasked.
    expect(card.textContent).toContain('https://old.internal.example');
    expect(card.textContent).toContain('https://new.internal.example/v2?token=visible-in-full');

    // Risk sentences appear in warning blocks.
    const risks = within(card).getAllByTestId('proposal-row-risk');
    expect(risks.map(node => node.textContent)).toEqual([
      'Can cost more.',
      'Can cost more.',
      'Reachable from the internet.',
      'A variable value the service will use: check where it points.',
    ]);

    // Agent's note appears under the required label as pure text (no HTML elements, no clickable links).
    const noteBox = within(card).getByTestId('proposal-note');
    expect(within(noteBox).getByText("The agent's own words (not checked by Soldeck)")).toBeTruthy();
    expect(noteBox.textContent).toContain('<img src=x onerror=alert(1)>');
    expect(noteBox.textContent).toContain('https://untrusted.example/click');
    expect(noteBox.querySelector('img')).toBeNull();
    expect(noteBox.querySelector('a')).toBeNull();
    // Preserves line breaks.
    expect(noteBox.textContent).toContain('\nLine two');

    // Note appears after the settings table in DOM order.
    const table = card.querySelector('table')!;
    expect(Boolean(table.compareDocumentPosition(noteBox) & Node.DOCUMENT_POSITION_FOLLOWING)).toBe(true);

    // No punctuation dashes in user-visible text.
    expect(card.textContent).not.toMatch(/[—–]| - /);
  });

  test('dismiss posts to /api/agent-proposals/{id}/dismiss and removes the card', async () => {
    const proposal = makeEditProposal();
    let dismissed = false;
    const requests = stubWorkspaceFetch({
      proposals: () => (dismissed ? [] : [proposal]),
      onDismissPost: () => {
        dismissed = true;
        return Response.json({ ok: true });
      },
    });

    renderHarness();

    const card = await screen.findByTestId('agent-proposal-card');
    fireEvent.click(within(card).getByRole('button', { name: 'Dismiss' }));

    await waitFor(() => expect(screen.queryByTestId('agent-proposal-card')).toBeNull());
    expect(requests.some(req => req.url === `/api/agent-proposals/${proposal.id}/dismiss` && req.method === 'POST')).toBe(true);
  });

  test('a list request already in flight when Dismiss is clicked does not bring the dismissed card back', async () => {
    const proposal = makeEditProposal();
    let listCalls = 0;
    let releaseInFlightList: () => void = () => undefined;
    const inFlightList = new Promise<void>(resolve => { releaseInFlightList = resolve; });
    const requests = stubWorkspaceFetch({
      proposals: async () => {
        listCalls += 1;
        if (listCalls === 1) return [proposal];
        // Simulates a list read that started before Dismiss finished and still contains the proposal.
        await inFlightList;
        return [proposal];
      },
    });

    renderHarness();

    const card = await screen.findByTestId('agent-proposal-card');
    // Wait until the workspace snapshot triggers the second (in-flight) proposals list request.
    await waitFor(() => expect(requests.filter(req => req.url.endsWith('/agent-proposals')).length).toBeGreaterThanOrEqual(2));

    fireEvent.click(within(card).getByRole('button', { name: 'Dismiss' }));
    await waitFor(() => expect(screen.queryByTestId('agent-proposal-card')).toBeNull());

    // Now the stale in-flight list response arrives containing the dismissed proposal: it must stay gone.
    releaseInFlightList();
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(screen.queryByTestId('agent-proposal-card')).toBeNull();
  });

  test('stale card explains that the service changed, shows the rows, and offers only Dismiss', async () => {
    const staleProposal = makeEditProposal({ stale: true });
    stubWorkspaceFetch({ proposals: [staleProposal] });

    renderHarness();

    const card = await screen.findByTestId('agent-proposal-card');
    expect(within(card).getByTestId('proposal-stale-notice').textContent).toMatch(/changed since the agent looked/i);
    expect(within(card).getAllByTestId('proposal-row')).toHaveLength(4);
    expect(within(card).queryByRole('button', { name: 'Use this proposal' })).toBeNull();
    expect(within(card).getByRole('button', { name: 'Dismiss' })).toBeTruthy();
  });

  test('a removed variable shows as removed, unlike a value that is the word Removed; long values scroll in a capped cell', async () => {
    const proposal = makeEditProposal({
      rows: [
        { label: 'Variable OLD', current: 'kept-before', proposed: 'Removed', changed: true, removed: true, risk: 'Removes this variable: check the service does not need it.' },
        { label: 'Variable WORD', current: 'x', proposed: 'Removed', changed: true, risk: 'A variable value the service will use: check where it points.' },
        { label: 'Variable LONG', current: 'y'.repeat(4096), proposed: 'z'.repeat(4096), changed: true, risk: null },
      ],
    });
    stubWorkspaceFetch({ proposals: [proposal] });
    renderHarness();
    const card = await screen.findByTestId('agent-proposal-card');
    const [removed, word, long] = within(card).getAllByTestId('proposal-row');
    expect(within(removed!).getByTestId('proposal-row-removed').textContent).toBe('Variable removed');
    expect(within(removed!).getByTestId('proposal-row-risk').textContent).toMatch(/Removes this variable/);
    expect(within(word!).queryByTestId('proposal-row-removed')).toBeNull();
    expect(within(word!).getByText('Removed').className).toContain('font-mono');
    expect(within(long!).getByText('z'.repeat(4096)).className).toMatch(/max-h-40.*overflow-y-auto/);
    expect(within(long!).getByText('y'.repeat(4096)).className).toMatch(/max-h-40.*overflow-y-auto/);
    // Long values wrap between words, not in the middle of one.
    expect(card.querySelector('.break-all')).toBeNull();
    expect(within(long!).getByText('z'.repeat(4096)).className).toContain('break-words');
  });

  test('a new service shows two columns, setting and proposed value, with no "Changed" tags', async () => {
    stubWorkspaceFetch({ proposals: [makeNewServiceProposal()] });
    renderHarness();
    const card = await screen.findByTestId('agent-proposal-card');
    expect(within(card).getAllByRole('columnheader').map(cell => cell.textContent)).toEqual(['Setting', 'Proposed value']);
    expect(within(card).getAllByTestId('proposal-row')).toHaveLength(8);
    expect(within(card).getAllByTestId('proposal-row')[0]!.querySelectorAll('td')).toHaveLength(1);
    expect(card.textContent).not.toContain('Not set');
    expect(within(card).queryByText('Changed')).toBeNull();
    expect(within(card).queryByRole('button', { name: 'Show all settings' })).toBeNull();
  });

  test('Use this proposal looks again at the click: a proposal now stale, or gone, opens nothing and shows the stale notice', async () => {
    for (const later of [[makeEditProposal({ stale: true })], []]) {
      const proposals = [makeEditProposal()];
      const requests = stubWorkspaceFetch({ proposals });
      renderHarness();
      const card = await screen.findByTestId('agent-proposal-card');
      await waitFor(() => expect(requests.some(req => req.url.endsWith('/workspace'))).toBe(true));
      proposals.splice(0, 1, ...later);
      const before = requests.filter(req => req.url.endsWith('/agent-proposals')).length;
      fireEvent.click(within(card).getByRole('button', { name: 'Use this proposal' }));
      expect(await screen.findByTestId('proposal-stale-notice')).toBeTruthy();
      expect(requests.filter(req => req.url.endsWith('/agent-proposals')).length).toBe(before + 1);
      expect(screen.queryByRole('heading', { name: /Edit web/i })).toBeNull();
      expect(screen.queryByRole('button', { name: 'Use this proposal' })).toBeNull();
      cleanup();
      vi.unstubAllGlobals();
    }
  });

  test('Use this proposal (edit): opens ResourceForm pre-filled, leaves proposal waiting on close, and marks used only after save succeeds', async () => {
    const proposal = makeEditProposal();
    const changeId = '77777777-7777-4777-8777-777777777777';
    let failNextSave = true;
    const requests = stubWorkspaceFetch({
      proposals: [proposal],
      onServicePost: () => {
        if (failNextSave) {
          failNextSave = false;
          return Response.json({ error: 'Temporary failure.' }, { status: 500 });
        }
        return Response.json({ resource: { id: EXISTING_SERVICE_ID }, change: { id: changeId } }, { status: 202 });
      },
    });

    renderHarness();

    // Wait for workspace resources and proposal card to load.
    const card = await screen.findByTestId('agent-proposal-card');
    await waitFor(() => expect(requests.some(req => req.url.endsWith('/workspace'))).toBe(true));

    fireEvent.click(within(card).getByRole('button', { name: 'Use this proposal' }));

    // Nothing applied on click.
    expect(requests.some(req => req.url.endsWith('/services') && req.method === 'POST')).toBe(false);
    expect(requests.some(req => req.url.endsWith('/used'))).toBe(false);

    // Form opens in edit mode with proposed settings, says whose proposal they come from, and keeps the note.
    expect(await screen.findByRole('heading', { name: /Edit web/i })).toBeTruthy();
    const intro = screen.getByTestId('proposal-form-intro');
    expect(intro.textContent).toContain('Filled in from a proposal by AI agent Claude Code');
    expect(within(intro).getByText("The agent's own words (not checked by Soldeck)")).toBeTruthy();
    expect(within(intro).getByTestId('proposal-note').textContent).toContain('Line two with https://untrusted.example/click');
    expect(within(intro).getByTestId('proposal-note').querySelector('a')).toBeNull();
    expect((screen.getByLabelText(/^Name/) as HTMLInputElement).readOnly).toBe(true);
    expect((screen.getByLabelText(/^Name/) as HTMLInputElement).value).toBe('web');
    expect((screen.getByLabelText('CPU') as HTMLSelectElement).value).toBe('2');
    expect((screen.getByLabelText(/^Memory/) as HTMLSelectElement).value).toBe('1Gi');
    expect((screen.getByLabelText('Variable name 1') as HTMLInputElement).value).toBe('API_BASE');
    expect((screen.getByLabelText('Variable value 1') as HTMLInputElement).value).toBe('https://new.internal.example/v2?token=visible-in-full');

    // Closing without saving keeps the proposal waiting.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: /Edit web/i })).toBeNull());
    expect(screen.getByTestId('agent-proposal-card')).toBeTruthy();
    expect(requests.some(req => req.url.endsWith('/used'))).toBe(false);

    // Open again, fail the first save -> proposal still waits.
    fireEvent.click(within(screen.getByTestId('agent-proposal-card')).getByRole('button', { name: 'Use this proposal' }));
    expect(await screen.findByRole('heading', { name: /Edit web/i })).toBeTruthy();
    fireEvent.submit(screen.getByRole('button', { name: 'Save changes' }).closest('form')!);
    expect(await screen.findByText('Temporary failure.')).toBeTruthy();
    expect(requests.some(req => req.url.endsWith('/used'))).toBe(false);
    expect(screen.getByTestId('agent-proposal-card')).toBeTruthy();

    // Save again and succeed -> marks proposal used with the returned changeId and removes the card.
    fireEvent.submit(screen.getByRole('button', { name: 'Save changes' }).closest('form')!);
    await waitFor(() => expect(screen.queryByTestId('agent-proposal-card')).toBeNull());
    const usedCall = requests.find(req => req.url === `/api/agent-proposals/${proposal.id}/used` && req.method === 'POST');
    expect(usedCall?.body).toEqual({ changeId });
  });

  // The person's save changes the service; the list read because of that change (the workspace poll
  // sees the service change) still has the proposal waiting, now out of date against the saved service.
  describe('a proposal the person saved is never shown out of date because of that save', () => {
    const changeId = '66666666-6666-4666-8666-666666666666';
    function savedWorld() {
      const proposal = makeEditProposal();
      let saved = false;
      const savedService = { ...EXISTING_SERVICE, spec: proposal.formSettings.spec!, updatedAt: '2026-12-19T07:00:00.000Z' };
      let answerList: () => void = () => undefined;
      let answerUsed: () => void = () => undefined;
      const listHeld = new Promise<void>(resolve => { answerList = resolve; });
      const usedHeld = new Promise<void>(resolve => { answerUsed = resolve; });
      return {
        proposal, answerList: () => answerList(), answerUsed: () => answerUsed(),
        save: () => { saved = true; return Response.json({ resource: { id: EXISTING_SERVICE_ID }, change: { id: changeId } }, { status: 202 }); },
        managed: () => [saved ? savedService : EXISTING_SERVICE],
        listHeld, usedHeld, isSaved: () => saved,
      };
    }

    async function useAndSave() {
      const card = await screen.findByTestId('agent-proposal-card');
      fireEvent.click(within(card).getByRole('button', { name: 'Use this proposal' }));
      expect(await screen.findByRole('heading', { name: /Edit web/i })).toBeTruthy();
      fireEvent.submit(screen.getByRole('button', { name: 'Save changes' }).closest('form')!);
    }

    test('a list answered while the proposal is being marked used', async () => {
      const world = savedWorld();
      const requests = stubWorkspaceFetch({
        proposals: () => [world.isSaved() ? { ...world.proposal, stale: true } : world.proposal],
        managed: world.managed,
        onServicePost: world.save,
        onUsedPost: async () => { await world.usedHeld; return Response.json({ ok: true }); },
      });
      renderHarness();
      await useAndSave();
      await waitFor(() => expect(requests.some(req => req.url.endsWith('/used'))).toBe(true));
      // The list read after the save says "out of date"; the page does not show it.
      const savedAt = requests.findIndex(req => req.url.endsWith('/services') && req.method === 'POST');
      await waitFor(() => expect(requests.slice(savedAt).some(req => req.url.endsWith('/agent-proposals'))).toBe(true));
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(screen.getByTestId('agent-proposal-card')).toBeTruthy();
      expect(screen.queryByText('Out of date')).toBeNull();
      expect(screen.queryByTestId('proposal-stale-notice')).toBeNull();
      world.answerUsed();
      await waitFor(() => expect(screen.queryByTestId('agent-proposal-card')).toBeNull());
    });

    test('a list read before the proposal was marked used and answered after', async () => {
      const world = savedWorld();
      let holdLists = false;
      const requests = stubWorkspaceFetch({
        proposals: async () => {
          if (!holdLists) return [world.proposal];
          // Read while the proposal still waited: out of date against the saved service.
          await world.listHeld;
          return [{ ...world.proposal, stale: true }];
        },
        managed: world.managed,
        onServicePost: () => { holdLists = true; return world.save(); },
      });
      renderHarness();
      await useAndSave();
      await waitFor(() => expect(requests.some(req => req.url.endsWith('/used'))).toBe(true));
      await waitFor(() => expect(screen.queryByTestId('agent-proposal-card')).toBeNull());
      world.answerList();
      await new Promise(resolve => setTimeout(resolve, 50));
      expect(screen.queryByTestId('agent-proposal-card')).toBeNull();
      expect(screen.queryByText('Out of date')).toBeNull();
    });

    test('marking it used failed: the card keeps the error, is not out of date and is not offered again', async () => {
      const world = savedWorld();
      stubWorkspaceFetch({
        proposals: () => [world.isSaved() ? { ...world.proposal, stale: true } : world.proposal],
        managed: world.managed,
        onServicePost: world.save,
        onUsedPost: () => Response.json({ error: 'Database unavailable.' }, { status: 500 }),
      });
      renderHarness();
      await useAndSave();
      expect(await screen.findByText(/Your service change was saved, but Soldeck could not mark this proposal as used/)).toBeTruthy();
      const card = screen.getByTestId('agent-proposal-card');
      expect(within(card).queryByText('Out of date')).toBeNull();
      expect(within(card).queryByRole('button', { name: 'Use this proposal' })).toBeNull();
      expect(within(card).getByRole('button', { name: 'Dismiss' })).toBeTruthy();
    });
  });

  test('Use this proposal (new service without image): opens ResourceForm in create mode pre-filled and marks used on save', async () => {
    const proposal = makeNewServiceProposal();
    const changeId = '88888888-8888-4888-8888-888888888888';
    const requests = stubWorkspaceFetch({
      proposals: [proposal],
      onServicePost: () => Response.json({ resource: { id: 'svc-new' }, change: { id: changeId } }, { status: 202 }),
    });

    renderHarness();

    const card = await screen.findByTestId('agent-proposal-card');
    expect(within(card).getByText('New service')).toBeTruthy();
    fireEvent.click(within(card).getByRole('button', { name: 'Use this proposal' }));

    expect(await screen.findByRole('heading', { name: 'New Service' })).toBeTruthy();
    expect(screen.getByTestId('proposal-form-intro').textContent).toContain('Filled in from a proposal by AI agent Helper');
    expect(screen.getByTestId('proposal-form-intro').textContent).toContain('Created for background processing.');
    const nameInput = screen.getByLabelText(/^Name/) as HTMLInputElement;
    expect(nameInput.readOnly).toBe(false);
    expect(nameInput.value).toBe('worker-api');
    expect((screen.getByLabelText(/^Port/) as HTMLInputElement).value).toBe('3000');
    expect((screen.getByLabelText('CPU') as HTMLSelectElement).value).toBe('2');
    expect((screen.getByLabelText(/^Memory/) as HTMLSelectElement).value).toBe('1Gi');
    expect((screen.getByLabelText(/^Minimum instances/) as HTMLInputElement).value).toBe('1');
    expect((screen.getByLabelText(/^Maximum instances/) as HTMLInputElement).value).toBe('5');
    expect((screen.getByLabelText('Variable name 1') as HTMLInputElement).value).toBe('WORKER_MODE');
    expect((screen.getByLabelText('Variable value 1') as HTMLInputElement).value).toBe('batch-full-value');
    const exposureGroup = screen.getByRole('group', { name: 'Who can reach it' });
    expect(within(exposureGroup).getByRole<HTMLInputElement>('radio', { name: /^Internal/ }).checked).toBe(true);

    // Close without saving -> proposal remains.
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'New Service' })).toBeNull());
    expect(screen.getByTestId('agent-proposal-card')).toBeTruthy();

    // Open and save -> POST /services then POST /used.
    fireEvent.click(within(screen.getByTestId('agent-proposal-card')).getByRole('button', { name: 'Use this proposal' }));
    expect(await screen.findByRole('heading', { name: 'New Service' })).toBeTruthy();
    fireEvent.submit(screen.getByRole('button', { name: 'Create Service' }).closest('form')!);

    await waitFor(() => expect(screen.queryByTestId('agent-proposal-card')).toBeNull());
    const serviceCall = requests.find(req => req.url === `/api/environments/${ENVIRONMENT.id}/services` && req.method === 'POST');
    expect(serviceCall?.body).toMatchObject({
      name: 'worker-api',
      port: 3000,
      cpuPreset: '2',
      memoryPreset: '1Gi',
      minInstances: 1,
      maxInstances: 5,
      ingress: 'private',
      env: [{ name: 'WORKER_MODE', value: 'batch-full-value' }],
    });
    const usedCall = requests.find(req => req.url === `/api/agent-proposals/${proposal.id}/used` && req.method === 'POST');
    expect(usedCall?.body).toEqual({ changeId });
  });

  test('Use this proposal (new service with image): opens ContainerImageDeploy pre-filled with full agent-marked image and marks used after deploy', async () => {
    const proposal = makeImageServiceProposal();
    const changeId = '66666666-6666-4666-8666-666666666666';
    const requests = stubWorkspaceFetch({
      proposals: [proposal],
      onServicePost: () => Response.json({
        resource: { id: 'svc-api' },
        change: { id: changeId, status: 'awaiting_confirmation' },
      }, { status: 202 }),
    });

    renderHarness();

    const card = await screen.findByTestId('agent-proposal-card');
    fireEvent.click(within(card).getByRole('button', { name: 'Use this proposal' }));

    // Sheet opens with ContainerImageDeploy pre-filled and image clearly marked as from the agent.
    const agentBanner = await screen.findByTestId('agent-proposed-image');
    expect(agentBanner.textContent).toContain('Proposed by AI agent DeployBot');
    expect(agentBanner.textContent).toContain(FULL_DIGEST_IMAGE);
    expect(screen.getAllByTestId('proposal-note').at(-1)!.textContent).toContain('First container image deployment.');

    const imageInput = screen.getByLabelText(/^Image to deploy$/) as HTMLInputElement;
    expect(imageInput.value).toBe(FULL_DIGEST_IMAGE);
    // Focus starts on the sheet, not in the image field (which would scroll to the end of the address).
    await waitFor(() => expect(document.activeElement?.getAttribute('data-slot')).toBe('sheet-content'));
    // The form has no Source step here, so its steps count from 1.
    expect(screen.getAllByRole('heading', { level: 2 }).map(heading => heading.textContent))
      .toEqual(expect.arrayContaining(['1. Image', '2. Service', '3. Review']));
    expect(screen.getByRole('group', { name: 'Who can reach it' }).textContent).not.toContain('is the default');
    expect((screen.getByLabelText(/^Service name/) as HTMLInputElement).value).toBe('api');
    expect((screen.getByLabelText(/^Port/) as HTMLInputElement).value).toBe('4000');
    expect((screen.getByTestId('advanced-sizing') as HTMLDetailsElement).open).toBe(true);
    expect((screen.getByLabelText('CPU') as HTMLSelectElement).value).toBe('2');
    expect((screen.getByLabelText(/^Memory/) as HTMLSelectElement).value).toBe('1Gi');
    expect((screen.getByLabelText(/^Minimum instances/) as HTMLInputElement).value).toBe('1');
    expect((screen.getByLabelText(/^Maximum instances/) as HTMLInputElement).value).toBe('4');
    expect((screen.getByLabelText('Variable name 1') as HTMLInputElement).value).toBe('LOG_LEVEL');
    expect((screen.getByLabelText('Variable value 1') as HTMLInputElement).value).toBe('debug');
    const exposureGroup = screen.getByRole('group', { name: 'Who can reach it' });
    expect(within(exposureGroup).getByRole<HTMLInputElement>('radio', { name: /^Internal/ }).checked).toBe(true);

    // Nothing applied by clicking "Use this proposal".
    expect(requests.some(req => req.url.endsWith('/services') && req.method === 'POST')).toBe(false);

    // Closing the sheet without deploying leaves the proposal waiting.
    fireEvent.click(screen.getByRole('button', { name: 'Close' }));
    await waitFor(() => expect(screen.queryByTestId('agent-proposed-image')).toBeNull());
    expect(screen.getByTestId('agent-proposal-card')).toBeTruthy();
    expect(requests.some(req => req.url.endsWith('/used'))).toBe(false);

    // Open again and click Deploy.
    fireEvent.click(within(screen.getByTestId('agent-proposal-card')).getByRole('button', { name: 'Use this proposal' }));
    await screen.findByTestId('agent-proposed-image');
    const deployButton = screen.getByRole('button', { name: 'Deploy' });
    await waitFor(() => expect(deployButton.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(deployButton);

    await waitFor(() => expect(screen.queryByTestId('agent-proposal-card')).toBeNull());
    const serviceCall = requests.find(req => req.url === `/api/environments/${ENVIRONMENT.id}/services` && req.method === 'POST');
    expect(serviceCall?.body).toMatchObject({
      name: 'api',
      port: 4000,
      cpuPreset: '2',
      memoryPreset: '1Gi',
      minInstances: 1,
      maxInstances: 4,
      ingress: 'private',
      env: [{ name: 'LOG_LEVEL', value: 'debug' }],
      firstImage: { image: FULL_DIGEST_IMAGE, confirmationText: FULL_DIGEST_IMAGE, promote: true },
    });
    const usedCall = requests.find(req => req.url === `/api/agent-proposals/${proposal.id}/used` && req.method === 'POST');
    expect(usedCall?.body).toEqual({ changeId });
    // Like the service form, the sheet closes once the change exists, so it does not cover the workspace's "Apply change".
    await waitFor(() => expect(screen.queryByTestId('agent-proposed-image')).toBeNull());
    expect(screen.queryByRole('dialog')).toBeNull();
  });

  test('Use this proposal (new image for an existing service): opens the deploy form for that service and marks used once the deploy is accepted', async () => {
    const image = `us-central1-docker.pkg.dev/acme-sandbox-42/apps/web@sha256:${'b'.repeat(64)}`;
    const proposal = makeEditProposal({
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd', kind: 'image', agentName: 'DeployBot', note: 'The build with the fix.',
      rows: [{ label: 'Image', current: 'Not known to Soldeck', proposed: image, changed: true, risk: "New code: approving runs this image with this service's access." }],
      formSettings: { kind: 'service', isNewService: false, resourceId: EXISTING_SERVICE_ID, serviceName: 'web', spec: EXISTING_SERVICE.spec, image },
    });
    const deploymentId = '77777777-7777-4777-8777-777777777777';
    const requests = stubWorkspaceFetch({ proposals: [proposal], deploymentId });

    renderHarness();

    const card = await screen.findByTestId('agent-proposal-card');
    expect(within(card).getByRole('heading', { name: 'AI agent DeployBot proposes: a new image for service web' })).toBeTruthy();
    expect(within(card).getByText('New code for an existing service')).toBeTruthy();
    expect(within(card).getAllByTestId('proposal-row')).toHaveLength(1);
    expect(within(card).getByTestId('proposal-row-risk').textContent).toContain('New code');
    fireEvent.click(within(card).getByRole('button', { name: 'Use this proposal' }));

    // The same deploy form, for that service: the image marked as the agent's, and no fields of a new service.
    const banner = await screen.findByTestId('agent-proposed-image');
    expect(banner.textContent).toContain('Proposed by AI agent DeployBot');
    expect(banner.textContent).toContain(image);
    expect(screen.getByRole('dialog').textContent).toContain('Review proposed image for service web');
    expect(screen.getAllByTestId('proposal-note').at(-1)!.textContent).toContain('The build with the fix.');
    expect((screen.getByLabelText(/^Image to deploy$/) as HTMLInputElement).value).toBe(image);
    expect(screen.queryByLabelText(/^Service name/)).toBeNull();
    expect(screen.queryByLabelText(/^Port/)).toBeNull();
    // Nothing deployed by clicking "Use this proposal".
    expect(requests.some(req => req.url.endsWith('/deployments') && req.method === 'POST')).toBe(false);

    const deployButton = screen.getByRole('button', { name: 'Deploy' });
    await waitFor(() => expect(deployButton.getAttribute('aria-disabled')).toBeNull());
    fireEvent.click(deployButton);

    await waitFor(() => expect(requests.find(req => req.url === `/api/agent-proposals/${proposal.id}/used`)?.body).toEqual({ deploymentId }));
    expect(requests.find(req => req.url === `/api/environments/${ENVIRONMENT.id}/deployments` && req.method === 'POST')?.body).toMatchObject({
      managedResourceId: EXISTING_SERVICE_ID, action: 'stage_image', image, confirmationText: image,
    });
    // No service was created or changed: a deploy is not a change of settings.
    expect(requests.some(req => req.url.endsWith('/services') && req.method !== 'GET')).toBe(false);
    await waitFor(() => expect(screen.queryByTestId('agent-proposal-card')).toBeNull());
    // The sheet stays open on the rollout the person just started.
    expect(screen.getByRole('dialog').textContent).toContain('Deploying to web');
  });

  test('Use this proposal (delete a service): opens the usual delete confirmation naming the agent, and marks used with the deletion', async () => {
    const proposal = makeEditProposal({
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', kind: 'delete', agentName: 'Cleaner', note: 'Nothing has called it for a month.',
      rows: [{ label: 'Service', current: 'web', proposed: 'Deleted from Google Cloud, with every revision', changed: true, risk: 'Deletes the service: this cannot be undone.' }],
      formSettings: { kind: 'service', isNewService: false, resourceId: EXISTING_SERVICE_ID, serviceName: 'web', spec: EXISTING_SERVICE.spec, image: null },
    });
    const changeId = '88888888-8888-4888-8888-888888888888';
    const requests = stubWorkspaceFetch({ proposals: [proposal], deletionChangeId: changeId });

    renderHarness();

    const card = await screen.findByTestId('agent-proposal-card');
    expect(within(card).getByRole('heading', { name: 'AI agent Cleaner proposes: deleting service web' })).toBeTruthy();
    expect(within(card).getByText('Delete an existing service')).toBeTruthy();
    expect(within(card).getByTestId('proposal-row-risk').textContent).toContain('cannot be undone');
    fireEvent.click(within(card).getByRole('button', { name: 'Use this proposal' }));

    // The usual confirmation, saying whose proposal it is, with the agent's reason in view.
    const dialog = await screen.findByRole('dialog');
    expect(dialog.textContent).toContain('Delete service web?');
    const intro = within(dialog).getByTestId('proposal-delete-intro');
    expect(intro.textContent).toContain('Proposed by AI agent Cleaner');
    expect(intro.textContent).toContain('Nothing has called it for a month.');
    expect(requests.some(req => req.method === 'DELETE')).toBe(false);

    // Cancelling deletes nothing and leaves the proposal waiting.
    fireEvent.click(within(dialog).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(requests.some(req => req.method === 'DELETE' || req.url.endsWith('/used'))).toBe(false);
    expect(screen.getByTestId('agent-proposal-card')).toBeTruthy();

    fireEvent.click(within(screen.getByTestId('agent-proposal-card')).getByRole('button', { name: 'Use this proposal' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Delete service' }));

    await waitFor(() => expect(requests.find(req => req.url === `/api/agent-proposals/${proposal.id}/used`)?.body).toEqual({ changeId }));
    expect(requests.find(req => req.method === 'DELETE')).toMatchObject({
      url: `/api/environments/${ENVIRONMENT.id}/services`, body: { serviceId: EXISTING_SERVICE_ID, confirmOverrides: ['permanent_delete'] },
    });
    await waitFor(() => expect(screen.queryByTestId('agent-proposal-card')).toBeNull());
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });

  test('a delete opened by hand afterwards carries no proposal', async () => {
    const proposal = makeEditProposal({
      id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', kind: 'delete', agentName: 'Cleaner', note: 'Unused.',
      formSettings: { kind: 'service', isNewService: false, resourceId: EXISTING_SERVICE_ID, serviceName: 'web', spec: EXISTING_SERVICE.spec, image: null },
    });
    const requests = stubWorkspaceFetch({ proposals: [proposal] });
    renderHarness({ includeDeleteTrigger: true });

    fireEvent.click(within(await screen.findByTestId('agent-proposal-card')).getByRole('button', { name: 'Use this proposal' }));
    fireEvent.click(within(await screen.findByRole('dialog')).getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());

    // The person's own delete of the same service: no agent named, and the proposal is not marked used.
    fireEvent.click(screen.getByRole('button', { name: 'Delete web by hand' }));
    const dialog = await screen.findByRole('dialog');
    expect(within(dialog).queryByTestId('proposal-delete-intro')).toBeNull();
    fireEvent.click(within(dialog).getByRole('button', { name: 'Delete service' }));
    await waitFor(() => expect(requests.some(req => req.method === 'DELETE')).toBe(true));
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
    expect(requests.some(req => req.url.endsWith('/used'))).toBe(false);
  });

  test('forms behave as before when opened without the new optional props', async () => {
    const requests = stubWorkspaceFetch({ proposals: [] });

    renderHarness({ includeBlankTrigger: true });
    fireEvent.click(screen.getByRole('button', { name: 'Open blank service form' }));

    expect(await screen.findByRole('heading', { name: 'New Service' })).toBeTruthy();
    expect(screen.queryByTestId('proposal-form-intro')).toBeNull();
    expect((screen.getByLabelText(/^Name/) as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText(/^Port/) as HTMLInputElement).value).toBe('8080');
    expect((screen.getByLabelText('CPU') as HTMLSelectElement).value).toBe('1');
    expect((screen.getByLabelText(/^Memory/) as HTMLSelectElement).value).toBe('512Mi');
    expect(screen.queryByLabelText('Variable name 1')).toBeNull();

    fireEvent.change(screen.getByLabelText(/^Name/), { target: { value: 'plain-svc' } });
    fireEvent.submit(screen.getByRole('button', { name: 'Create Service' }).closest('form')!);
    await waitFor(() => expect(screen.queryByRole('heading', { name: 'New Service' })).toBeNull());
    expect(requests.some(req => req.url.endsWith('/used'))).toBe(false);

    cleanup();
    stubWorkspaceFetch({ proposals: [] });
    render(<ContainerImageDeploy environmentId={ENVIRONMENT.id} cloudTargetId={TARGET.id} pollIntervalMs={60_000} imageDebounceMs={0} />);
    expect(screen.queryByTestId('agent-proposed-image')).toBeNull();
    expect((screen.getByLabelText(/^Image to deploy$/) as HTMLInputElement).value).toBe('');
    expect((screen.getByLabelText(/^Service name/) as HTMLInputElement).value).toBe('');
    expect((screen.getByTestId('advanced-sizing') as HTMLDetailsElement).open).toBe(false);
  });
});
