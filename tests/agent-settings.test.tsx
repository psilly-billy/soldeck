// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:4123/settings"}

import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import type { CloudTarget } from '../packages/core/src/index';
import type { AgentKeySummary } from '../packages/core/src/agent-keys';
import {
  AgentSettings,
  agentKeyReadSummary,
  antigravityCommand,
  claudeCodeCommand,
  codexCommand,
} from '../apps/web/src/app/settings/agent-settings';

afterEach(() => {
  cleanup();
  vi.useRealTimers();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  window.localStorage.clear();
  window.sessionStorage.clear();
});

const PROJECT_A: CloudTarget = {
  id: '11111111-1111-4111-8111-111111111111',
  organizationId: '00000000-0000-4000-8000-000000000001',
  projectId: 'acme-staging-42',
  displayName: 'Staging',
  defaultRegion: 'us-central1',
  status: 'healthy',
  diagnostics: [],
};

const PROJECT_B: CloudTarget = {
  id: '22222222-2222-4222-8222-222222222222',
  organizationId: '00000000-0000-4000-8000-000000000001',
  projectId: 'acme-prod-99',
  displayName: 'Production',
  defaultRegion: 'europe-west1',
  status: 'healthy',
  diagnostics: [],
};

const KEY_ONE: AgentKeySummary = {
  id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  name: 'Claude Code',
  projectId: PROJECT_A.id,
  mayReadVariableValues: false,
  mayReadLogs: false,
  createdAt: '2026-12-18T10:00:00.000Z',
};

const KEY_TWO: AgentKeySummary = {
  id: 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb',
  name: 'Log reader',
  projectId: PROJECT_B.id,
  mayReadVariableValues: true,
  mayReadLogs: true,
  createdAt: '2026-12-18T11:30:00.000Z',
};

const SAMPLE_SECRET_KEY = 'soldeck_agent_ABCDEFGHIJKLMNOPQRSTUVWXYZ0123456789abcdefg';

interface RecordedCall {
  url: string;
  method: string;
  body?: unknown;
}

function stubFetch(handler: (url: string, init?: RequestInit) => Response | Promise<Response>) {
  const calls: RecordedCall[] = [];
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? 'GET';
    const body = typeof init?.body === 'string' ? JSON.parse(init.body) : undefined;
    calls.push({ url, method, body });
    return handler(url, init);
  }));
  return calls;
}

describe('Settings -> AI agents helpers', () => {
  test('builds the exact Claude Code command for the current address', () => {
    expect(codexCommand('http://127.0.0.1:4123/')).toBe(
      'codex mcp add soldeck --url http://127.0.0.1:4123/api/agent/mcp --bearer-token-env-var AGENT_KEY_FOR_SOLDECK',
    );
    expect(antigravityCommand('http://127.0.0.1:4123/', SAMPLE_SECRET_KEY)).toBe(
      `agy mcp add --header "Authorization: Bearer ${SAMPLE_SECRET_KEY}" soldeck http://127.0.0.1:4123/api/agent/mcp`,
    );
    expect(claudeCodeCommand('http://127.0.0.1:4123/', SAMPLE_SECRET_KEY)).toBe(
      `claude mcp add --transport http --scope user soldeck http://127.0.0.1:4123/api/agent/mcp --header "Authorization: Bearer ${SAMPLE_SECRET_KEY}"`,
    );
  });

  test('summarises read permissions in plain English', () => {
    expect(agentKeyReadSummary({ mayReadVariableValues: false, mayReadLogs: false })).toBe(
      'Environments and settings (no variable values or logs)',
    );
    expect(agentKeyReadSummary({ mayReadVariableValues: true, mayReadLogs: false })).toBe(
      'Environments, settings, and variable values',
    );
    expect(agentKeyReadSummary({ mayReadVariableValues: false, mayReadLogs: true })).toBe(
      'Environments, settings, and service logs',
    );
    expect(agentKeyReadSummary({ mayReadVariableValues: true, mayReadLogs: true })).toBe(
      'Environments, settings, variable values, and service logs',
    );
  });
});

describe('AgentSettings', () => {
  test('lists existing keys with project, permissions, created time, honest security note, and reset note', async () => {
    const orphanKey: AgentKeySummary = {
      id: 'cccccccc-cccc-4ccc-8ccc-cccccccccccc',
      name: 'Old project key',
      projectId: '33333333-3333-4333-8333-333333333333',
      mayReadVariableValues: false,
      mayReadLogs: true,
      createdAt: '2026-12-17T08:00:00.000Z',
    };
    stubFetch(url => {
      if (url === '/api/agent-keys') return Response.json({ keys: [KEY_ONE, KEY_TWO, orphanKey] });
      if (url === '/api/cloud-targets') return Response.json([PROJECT_A, PROJECT_B]);
      return new Response(null, { status: 404 });
    });

    render(<AgentSettings />);

    const rows = await screen.findAllByTestId('agent-key-row');
    expect(rows).toHaveLength(3);

    expect(within(rows[0]!).getByText('Claude Code')).toBeTruthy();
    expect(within(rows[0]!).getByText(/Staging/)).toBeTruthy();
    expect(within(rows[0]!).getByText(/acme-staging-42/)).toBeTruthy();
    expect(within(rows[0]!).getByText('Environments and settings (no variable values or logs)')).toBeTruthy();
    expect(rows[0]!.querySelector('time')?.getAttribute('dateTime')).toBe(KEY_ONE.createdAt);

    expect(within(rows[1]!).getByText('Log reader')).toBeTruthy();
    expect(within(rows[1]!).getByText(/Production/)).toBeTruthy();
    expect(within(rows[1]!).getByText('Environments, settings, variable values, and service logs')).toBeTruthy();

    expect(within(rows[2]!).getByText('Old project key')).toBeTruthy();
    expect(within(rows[2]!).getByText('Project unavailable')).toBeTruthy();
    expect(within(rows[2]!).getByText('Environments, settings, and service logs')).toBeTruthy();

    const securityNote = screen.getByTestId('agent-security-note').textContent ?? '';
    expect(securityNote).toMatch(/run commands on this computer/i);
    expect(securityNote).toMatch(/reviewable path/i);
    expect(securityNote).toMatch(/GitHub branch/i);
    expect(securityNote).toMatch(/AI provider/i);

    const resetNote = screen.getByTestId('agent-reset-note').textContent ?? '';
    expect(resetNote).toMatch(/Resetting Soldeck's access key removes all agent keys/i);

    // No punctuation dashes in user-visible prose.
    const panelText = screen.getByTestId('agent-settings').textContent ?? '';
    expect(panelText).not.toMatch(/[—–]| - /);
  });

  test('shows empty state when no keys exist', async () => {
    stubFetch(url => {
      if (url === '/api/agent-keys') return Response.json({ keys: [] });
      if (url === '/api/cloud-targets') return Response.json([PROJECT_A]);
      return new Response(null, { status: 404 });
    });

    render(<AgentSettings />);
    expect(await screen.findByText('No AI agents connected')).toBeTruthy();
  });

  test('connects an agent, keeps both tick boxes off by default, shows the key once with command and warnings, and never leaks the key', async () => {
    const clipboardWrite = vi.fn().mockResolvedValue(undefined);
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: clipboardWrite },
    });
    const consoleLog = vi.spyOn(console, 'log').mockImplementation(() => {});
    const consoleInfo = vi.spyOn(console, 'info').mockImplementation(() => {});
    const consoleWarn = vi.spyOn(console, 'warn').mockImplementation(() => {});
    const consoleError = vi.spyOn(console, 'error').mockImplementation(() => {});

    const createdRecord: AgentKeySummary = {
      id: 'dddddddd-dddd-4ddd-8ddd-dddddddddddd',
      name: 'My Claude Code',
      projectId: PROJECT_B.id,
      mayReadVariableValues: true,
      mayReadLogs: false,
      createdAt: '2026-12-19T00:10:00.000Z',
    };

    const calls = stubFetch((url, init) => {
      if (url === '/api/agent-keys' && (init?.method ?? 'GET') === 'GET') {
        return Response.json({ keys: [] });
      }
      if (url === '/api/cloud-targets') {
        return Response.json([PROJECT_A, PROJECT_B]);
      }
      if (url === '/api/agent-keys' && init?.method === 'POST') {
        return Response.json({ key: SAMPLE_SECRET_KEY, record: createdRecord }, { status: 201 });
      }
      return new Response(null, { status: 404 });
    });

    render(<AgentSettings />);

    const connectButton = await screen.findByRole('button', { name: 'Connect an agent' }) as HTMLButtonElement;
    await waitFor(() => expect(connectButton.disabled).toBe(false));
    fireEvent.click(connectButton);

    const dialog = await screen.findByRole('dialog');
    const nameInput = within(dialog).getByLabelText(/Agent name/) as HTMLInputElement;
    const projectSelect = within(dialog).getByLabelText(/Project/) as HTMLSelectElement;
    const valuesCheckbox = within(dialog).getByLabelText(/May read variable values/) as HTMLInputElement;
    const logsCheckbox = within(dialog).getByLabelText(/May read logs/) as HTMLInputElement;
    const createButton = within(dialog).getByRole('button', { name: 'Create key' }) as HTMLButtonElement;

    // Both tick boxes start off, with plain explanations of what is sent to the AI provider.
    expect(valuesCheckbox.checked).toBe(false);
    expect(logsCheckbox.checked).toBe(false);
    expect(dialog.textContent).toMatch(/sent to the AI provider the agent uses/i);
    expect(dialog.textContent).toMatch(/Secret values are never shared/i);
    expect(dialog.textContent).toMatch(/Recent service log lines are sent to the AI provider/i);

    // The name starts filled in (no tool found here: "Another tool"), so only the project is missing.
    expect(nameInput.value).toBe('AI agent');
    // With multiple projects, a project must be chosen before creating.
    expect(projectSelect.value).toBe('');
    expect(createButton.disabled).toBe(true);

    fireEvent.change(nameInput, { target: { value: '  My Claude Code  ' } });
    expect(createButton.disabled).toBe(true);

    fireEvent.change(projectSelect, { target: { value: PROJECT_B.id } });
    expect(createButton.disabled).toBe(false);

    fireEvent.click(valuesCheckbox);
    expect(valuesCheckbox.checked).toBe(true);

    fireEvent.click(createButton);

    // Key is shown once with exact Claude Code command for window.location.origin and .mcp.json warning.
    const keyDisplay = await screen.findByTestId('created-agent-key');
    expect(keyDisplay.textContent).toBe(SAMPLE_SECRET_KEY);

    const expectedCommand = `claude mcp add --transport http --scope user soldeck http://127.0.0.1:4123/api/agent/mcp --header "Authorization: Bearer ${SAMPLE_SECRET_KEY}"`;
    const commandDisplay = screen.getByTestId('claude-code-command');
    expect(commandDisplay.textContent).toBe(expectedCommand);

    expect(screen.getByText(/Keep this key out of git/)).toBeTruthy();
    expect(screen.getByTestId('command-history-note').textContent).toBe("Never put it in a project's .mcp.json, which is saved to git. "
      + 'Your terminal history keeps it too. Revoking the key here makes every copy useless.');

    // One command at a time: Claude Code first, the others one click away.
    expect(screen.queryByTestId('codex-command')).toBeNull();
    expect(screen.queryByTestId('antigravity-command')).toBeNull();
    expect(screen.queryByTestId('codex-key-note')).toBeNull();
    expect(screen.getByRole('button', { name: 'Claude Code' }).getAttribute('aria-pressed')).toBe('true');
    // The other commands only hold the dialog's height: hidden, out of reach of the keyboard and screen readers.
    expect(screen.getAllByRole('button', { name: /^Copy .* command$/ }).map(button => button.getAttribute('aria-label')))
      .toEqual(['Copy Claude Code command']);

    // Verify exact POST body sent.
    expect(calls).toContainEqual({
      url: '/api/agent-keys',
      method: 'POST',
      body: {
        name: 'My Claude Code',
        projectId: PROJECT_B.id,
        mayReadVariableValues: true,
        mayReadLogs: false,
      },
    });

    // Copy buttons copy the raw key and the full command.
    fireEvent.click(screen.getByRole('button', { name: 'Copy agent key' }));
    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith(SAMPLE_SECRET_KEY));

    fireEvent.click(screen.getByRole('button', { name: 'Copy Claude Code command' }));
    await waitFor(() => expect(clipboardWrite).toHaveBeenCalledWith(expectedCommand));

    fireEvent.click(screen.getByRole('button', { name: 'Codex CLI' }));
    expect(screen.queryByTestId('claude-code-command')).toBeNull();
    expect(screen.getByTestId('codex-command').textContent).toBe(
      'codex mcp add soldeck --url http://127.0.0.1:4123/api/agent/mcp --bearer-token-env-var AGENT_KEY_FOR_SOLDECK');
    expect(screen.getByTestId('codex-key-note')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Antigravity CLI' }));
    expect(screen.getByTestId('antigravity-command').textContent).toContain(SAMPLE_SECRET_KEY);

    // Closing the dialog clears the secret key from the DOM and leaves the record in the list.
    fireEvent.click(screen.getByRole('button', { name: 'Done' }));
    await waitFor(() => expect(screen.queryByTestId('created-agent-key')).toBeNull());
    expect(document.body.textContent).not.toContain(SAMPLE_SECRET_KEY);

    const rows = screen.getAllByTestId('agent-key-row');
    expect(rows).toHaveLength(1);
    expect(within(rows[0]!).getByText('My Claude Code')).toBeTruthy();
    expect(within(rows[0]!).getByText(/Production/)).toBeTruthy();
    expect(within(rows[0]!).getByText('Environments, settings, and variable values')).toBeTruthy();

    // The secret key was never logged, stored, or placed in the address bar.
    for (const spy of [consoleLog, consoleInfo, consoleWarn, consoleError]) {
      for (const args of spy.mock.calls) {
        expect(args.map(String).join(' ')).not.toContain(SAMPLE_SECRET_KEY);
      }
    }
    expect(JSON.stringify(window.localStorage)).not.toContain(SAMPLE_SECRET_KEY);
    expect(JSON.stringify(window.sessionStorage)).not.toContain(SAMPLE_SECRET_KEY);
    expect(window.location.href).not.toContain(SAMPLE_SECRET_KEY);
  });

  test('preselects the only project when the user has one project and surfaces POST errors', async () => {
    stubFetch((url, init) => {
      if (url === '/api/agent-keys' && (init?.method ?? 'GET') === 'GET') {
        return Response.json({ keys: [] });
      }
      if (url === '/api/cloud-targets') {
        return Response.json([PROJECT_A]);
      }
      if (url === '/api/agent-keys' && init?.method === 'POST') {
        return Response.json({ error: 'The project is not available to this Google account.' }, { status: 404 });
      }
      return new Response(null, { status: 404 });
    });

    render(<AgentSettings />);
    const connectButton = await screen.findByRole('button', { name: 'Connect an agent' }) as HTMLButtonElement;
    await waitFor(() => expect(connectButton.disabled).toBe(false));
    fireEvent.click(connectButton);

    const dialog = await screen.findByRole('dialog');
    const projectSelect = within(dialog).getByLabelText(/Project/) as HTMLSelectElement;
    expect(projectSelect.value).toBe(PROJECT_A.id);

    fireEvent.change(within(dialog).getByLabelText(/Agent name/), { target: { value: 'Claude Code' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create key' }));

    const alert = await within(dialog).findByRole('alert');
    expect(alert.textContent).toContain('The project is not available to this Google account.');
    expect(screen.queryByTestId('created-agent-key')).toBeNull();
  });

  test('confirms before revoking a key, supports cancel, sends DELETE on confirm, and handles DELETE errors', async () => {
    let failDelete = true;
    const calls = stubFetch((url, init) => {
      if (url === '/api/agent-keys' && (init?.method ?? 'GET') === 'GET') {
        return Response.json({ keys: [KEY_ONE, KEY_TWO] });
      }
      if (url === '/api/cloud-targets') {
        return Response.json([PROJECT_A, PROJECT_B]);
      }
      if (url === `/api/agent-keys/${KEY_ONE.id}` && init?.method === 'DELETE') {
        if (failDelete) {
          return Response.json({ error: 'Could not write the agent keys file.' }, { status: 500 });
        }
        return Response.json({ ok: true });
      }
      return new Response(null, { status: 404 });
    });

    render(<AgentSettings />);
    const rows = await screen.findAllByTestId('agent-key-row');
    expect(rows).toHaveLength(2);

    // Click Revoke, then Cancel: no DELETE sent.
    fireEvent.click(within(rows[0]!).getByRole('button', { name: 'Revoke' }));
    expect(await screen.findByText('Revoke "Claude Code"?')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
    await waitFor(() => expect(screen.queryByText('Revoke "Claude Code"?')).toBeNull());
    expect(calls.filter(call => call.method === 'DELETE')).toHaveLength(0);

    // Open again and confirm while DELETE fails: error shown inside dialog, row stays.
    fireEvent.click(within(rows[0]!).getByRole('button', { name: 'Revoke' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke key' }));
    expect((await screen.findByRole('alert')).textContent).toContain('Could not write the agent keys file.');
    expect(screen.getAllByTestId('agent-key-row')).toHaveLength(2);

    // Retry and succeed: key removed and notice shown.
    failDelete = false;
    fireEvent.click(screen.getByRole('button', { name: 'Revoke key' }));
    await waitFor(() => expect(screen.queryByText('Revoke "Claude Code"?')).toBeNull());
    expect(screen.getAllByTestId('agent-key-row')).toHaveLength(1);
    expect(screen.queryByText('Claude Code')).toBeNull();
    expect(screen.getByText(/Revoked "Claude Code"/)).toBeTruthy();
    expect(calls.filter(call => call.method === 'DELETE').map(call => call.url)).toEqual([
      `/api/agent-keys/${KEY_ONE.id}`,
      `/api/agent-keys/${KEY_ONE.id}`,
    ]);
  });

  test('disables Connect an agent when there are no projects, and still allows revoking if projects fail to load', async () => {
    let failProjects = false;
    stubFetch((url, init) => {
      if (url === '/api/agent-keys' && (init?.method ?? 'GET') === 'GET') {
        return Response.json({ keys: [KEY_ONE] });
      }
      if (url === '/api/cloud-targets') {
        if (failProjects) return Response.json({ error: 'Projects unavailable right now.' }, { status: 503 });
        return Response.json([]);
      }
      if (url === `/api/agent-keys/${KEY_ONE.id}` && init?.method === 'DELETE') {
        return Response.json({ ok: true });
      }
      return new Response(null, { status: 404 });
    });

    const first = render(<AgentSettings />);
    expect(await screen.findByText('Add a project to Soldeck before connecting an agent.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Connect an agent' }) as HTMLButtonElement).disabled).toBe(true);
    first.unmount();

    // Now projects request fails, yet existing keys still render and can be revoked.
    failProjects = true;
    render(<AgentSettings />);
    expect(await screen.findByText('Projects unavailable right now.')).toBeTruthy();
    expect((screen.getByRole('button', { name: 'Connect an agent' }) as HTMLButtonElement).disabled).toBe(true);
    const row = await screen.findByTestId('agent-key-row');
    fireEvent.click(within(row).getByRole('button', { name: 'Revoke' }));
    fireEvent.click(await screen.findByRole('button', { name: 'Revoke key' }));
    await waitFor(() => expect(screen.queryByTestId('agent-key-row')).toBeNull());
  });

  describe('choosing the agent tool', () => {
    const TOOLS = [
      { id: 'claude-code', label: 'Claude Code', found: true },
      { id: 'codex', label: 'Codex CLI', found: false },
      { id: 'antigravity', label: 'Antigravity CLI', found: true },
    ];
    const connectedRecord: AgentKeySummary = { ...KEY_ONE, id: 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee', name: 'Auto', setUpIn: 'claude-code' };

    async function openDialog(post: (body: unknown) => Response) {
      const calls = stubFetch((url, init) => {
        if (url === '/api/agent-keys' && (init?.method ?? 'GET') === 'GET') return Response.json({ keys: [], tools: TOOLS });
        if (url === '/api/cloud-targets') return Response.json([PROJECT_A]);
        if (url === '/api/agent-keys' && init?.method === 'POST') return post(JSON.parse(String(init.body)));
        return new Response(null, { status: 404 });
      });
      render(<AgentSettings />);
      const connectButton = await screen.findByRole('button', { name: 'Connect an agent' }) as HTMLButtonElement;
      await waitFor(() => expect(connectButton.disabled).toBe(false));
      fireEvent.click(connectButton);
      const dialog = await screen.findByRole('dialog');
      fireEvent.change(within(dialog).getByLabelText(/Agent name/), { target: { value: 'Auto' } });
      return { calls, dialog, toolSelect: within(dialog).getByLabelText(/Agent tool/) as HTMLSelectElement };
    }

    test('the agent name starts as the chosen tool\'s name and follows the tool until the person types one', async () => {
      stubFetch((url, init) => {
        if (url === '/api/agent-keys' && (init?.method ?? 'GET') === 'GET') return Response.json({ keys: [], tools: TOOLS });
        if (url === '/api/cloud-targets') return Response.json([PROJECT_A]);
        return new Response(null, { status: 404 });
      });
      render(<AgentSettings />);
      const connectButton = await screen.findByRole('button', { name: 'Connect an agent' }) as HTMLButtonElement;
      await waitFor(() => expect(connectButton.disabled).toBe(false));
      fireEvent.click(connectButton);
      const dialog = await screen.findByRole('dialog');
      const nameInput = within(dialog).getByLabelText(/Agent name/) as HTMLInputElement;
      const toolSelect = within(dialog).getByLabelText(/Agent tool/) as HTMLSelectElement;
      expect(nameInput.value).toBe('Claude Code');
      // Nothing else to fill in: Create key is on straight away.
      expect((within(dialog).getByRole('button', { name: 'Create key' }) as HTMLButtonElement).disabled).toBe(false);
      fireEvent.change(toolSelect, { target: { value: 'antigravity' } });
      expect(nameInput.value).toBe('Antigravity CLI');
      fireEvent.change(nameInput, { target: { value: 'Laptop agent' } });
      fireEvent.change(toolSelect, { target: { value: 'manual' } });
      expect(nameInput.value).toBe('Laptop agent');
    });

    test('lists the tested tools and Another tool; tools not on this computer cannot be chosen; the first found is chosen', async () => {
      const { dialog, toolSelect } = await openDialog(() => new Response(null, { status: 500 }));
      expect(toolSelect.value).toBe('claude-code');
      const options = [...toolSelect.options].map(option => [option.value, option.textContent, option.disabled]);
      expect(options).toEqual([
        ['claude-code', 'Claude Code', false],
        ['codex', 'Codex CLI (not found on this computer)', true],
        ['antigravity', 'Antigravity CLI', false],
        ['manual', 'Another tool (I will set it up myself)', false],
      ]);
      expect(dialog.textContent).toMatch(/Each tool holds one Soldeck connection, so connecting again replaces the one there\./);
      expect(dialog.textContent).not.toMatch(/[—–]| - /);
    });

    test('with a tool chosen, Soldeck connects it and no key is ever shown', async () => {
      const { calls, dialog, toolSelect } = await openDialog(() => Response.json({ record: connectedRecord, setUpIn: 'claude-code' }, { status: 201 }));
      expect(toolSelect.value).toBe('claude-code');
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create key' }));
      expect(await screen.findByText('Agent connected')).toBeTruthy();
      expect(screen.getByTestId('agent-connected-check').textContent).toBe("Start a new Claude Code session; Soldeck's tools appear as soldeck.");
      expect(screen.queryByTestId('created-agent-key')).toBeNull();
      expect(screen.queryByTestId('claude-code-command')).toBeNull();
      expect(screen.queryByRole('button', { name: /Copy/ })).toBeNull();
      expect(calls.find(call => call.method === 'POST')?.body).toEqual({
        name: 'Auto', projectId: PROJECT_A.id, mayReadVariableValues: false, mayReadLogs: false, tool: 'claude-code',
      });
      fireEvent.click(screen.getByRole('button', { name: 'Done' }));
      const row = await screen.findByTestId('agent-key-row');
      expect(within(row).getByText('Set up in')).toBeTruthy();
      expect(within(row).getByText('Claude Code')).toBeTruthy();
    });

    test('Another tool keeps today\'s dialog: the key and commands once, and no tool in the request', async () => {
      const { calls, dialog, toolSelect } = await openDialog(() => Response.json({ key: SAMPLE_SECRET_KEY, record: KEY_ONE }, { status: 201 }));
      fireEvent.change(toolSelect, { target: { value: 'manual' } });
      expect(dialog.textContent).toMatch(/shows the key and the setup commands once/);
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create key' }));
      expect((await screen.findByTestId('created-agent-key')).textContent).toBe(SAMPLE_SECRET_KEY);
      expect(screen.getByTestId('claude-code-command')).toBeTruthy();
      expect(calls.find(call => call.method === 'POST')?.body).not.toHaveProperty('tool');
    });

    test('a failed setup shows Soldeck\'s plain sentence and no key', async () => {
      const message = 'Soldeck could not add the connection to Antigravity CLI, so it removed the new key again. You can choose "Another tool" to set it up by hand.';
      const { dialog, toolSelect } = await openDialog(() => Response.json({ error: message }, { status: 502 }));
      fireEvent.change(toolSelect, { target: { value: 'antigravity' } });
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create key' }));
      expect((await within(dialog).findByRole('alert')).textContent).toContain(message);
      expect(screen.queryByText('Agent connected')).toBeNull();
      expect(screen.queryByTestId('created-agent-key')).toBeNull();
    });

    test('revoking a key Soldeck set up says whether its connection left the tool', async () => {
      stubFetch((url, init) => {
        if (url === '/api/agent-keys' && (init?.method ?? 'GET') === 'GET') return Response.json({ keys: [connectedRecord], tools: TOOLS });
        if (url === '/api/cloud-targets') return Response.json([PROJECT_A]);
        if (init?.method === 'DELETE') return Response.json({ ok: true, setUpIn: 'claude-code', toolConnectionRemoved: false });
        return new Response(null, { status: 404 });
      });
      render(<AgentSettings />);
      fireEvent.click(within(await screen.findByTestId('agent-key-row')).getByRole('button', { name: 'Revoke' }));
      expect((await screen.findByText(/Soldeck also removes its connection from Claude Code\./))).toBeTruthy();
      fireEvent.click(await screen.findByRole('button', { name: 'Revoke key' }));
      expect(await screen.findByText('Revoked "Auto". Any waiting proposals from it were dismissed. Soldeck could not remove its connection '
        + 'from Claude Code, so Claude Code may still list a soldeck connection that no longer works.')).toBeTruthy();
    });
  });

  test('shows error with Try again when GET /api/agent-keys fails and handles unavailable clipboard cleanly', async () => {
    let failKeys = true;
    Object.defineProperty(navigator, 'clipboard', {
      configurable: true,
      value: { writeText: vi.fn().mockRejectedValue(new Error('denied')) },
    });

    stubFetch((url, init) => {
      if (url === '/api/agent-keys' && (init?.method ?? 'GET') === 'GET') {
        if (failKeys) return Response.json({ error: 'The agent keys file is damaged.' }, { status: 500 });
        return Response.json({ keys: [] });
      }
      if (url === '/api/cloud-targets') return Response.json([PROJECT_A]);
      if (url === '/api/agent-keys' && init?.method === 'POST') {
        return Response.json({
          key: SAMPLE_SECRET_KEY,
          record: KEY_ONE,
        }, { status: 201 });
      }
      return new Response(null, { status: 404 });
    });

    render(<AgentSettings />);
    expect((await screen.findByRole('alert')).textContent).toContain('The agent keys file is damaged.');

    failKeys = false;
    fireEvent.click(screen.getByRole('button', { name: 'Try again' }));
    expect(await screen.findByText('No AI agents connected')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'Connect an agent' }));
    const dialog = await screen.findByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText(/Agent name/), { target: { value: 'Claude Code' } });
    fireEvent.click(within(dialog).getByRole('button', { name: 'Create key' }));

    await screen.findByTestId('created-agent-key');
    fireEvent.click(screen.getByRole('button', { name: 'Copy agent key' }));
    expect(await screen.findByText('Could not copy automatically. Select the text and copy it.')).toBeTruthy();
  });
});
