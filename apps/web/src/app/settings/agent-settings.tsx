'use client';

import { useCallback, useEffect, useId, useRef, useState, type FormEvent } from 'react';
import { Bot, Check, Copy, KeyRound, LoaderCircle, Plus, RefreshCw } from 'lucide-react';
import type { CloudTarget } from '@soldeck/core';
import type { AgentKeySummary } from '../../../../../packages/core/src/agent-keys';
import {
  AGENT_TOOL_LABELS, isAgentToolId, type AgentToolId, type AgentToolStatus,
} from '../../../../../packages/core/src/agent-tools';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { RelativeTime } from '@/components/relative-time';
import { Sensitive, useSensitivePreferences } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import {
  Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle,
} from '@/components/ui/dialog';
import { Input } from '@/components/ui/input';
import { NativeSelect, NativeSelectOption } from '@/components/ui/native-select';
import { EmptyState, Field, InlineAlert, Panel } from '@/components/workspace/primitives';
import { errorMessage, fetchJson, isAbortError, sendJson } from '@/lib/api';

/** Matches `AGENT_KEY_NAME_MAX` in `packages/core/src/agent-keys.ts` (Node-only module). */
export const AGENT_KEY_NAME_MAX = 40;

const CONTROL_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069]/;
const FALLBACK_ORIGIN = 'http://127.0.0.1:3000';

interface AgentKeysResponse {
  keys: AgentKeySummary[];
  /** Which agent tools Soldeck found on this computer. */
  tools?: AgentToolStatus[];
}

interface CreatedAgentKey {
  key: string;
  record: AgentKeySummary;
}

/** Soldeck registered the key in the tool itself: the key never reaches the browser. */
interface ConnectedAgentKey {
  record: AgentKeySummary;
  setUpIn: AgentToolId;
}

/** The dialog's tool choice: a tool Soldeck sets up itself, or "Another tool" (the key and commands shown once). */
type ToolChoice = AgentToolId | 'manual';

/** The agent name a new key starts with: the chosen tool's name, which the person can change. */
export function defaultAgentName(choice: ToolChoice): string {
  return choice === 'manual' ? 'AI agent' : AGENT_TOOL_LABELS[choice];
}

/** The tools "Another tool" shows a setup command for, one at a time. */
const COMMAND_TOOLS: readonly AgentToolId[] = ['claude-code', 'codex', 'antigravity'];

function isToolStatus(value: unknown): value is AgentToolStatus {
  const status = value as Partial<AgentToolStatus> | null;
  return typeof status === 'object' && status !== null && isAgentToolId(status.id) && typeof status.found === 'boolean';
}

/** The agent address of this Soldeck. */
function agentAddress(origin: string): string {
  return `${origin.replace(/\/+$/, '')}/api/agent/mcp`;
}

/** Codex CLI: it takes the key from an environment variable, not from the command. */
export function codexCommand(origin: string): string {
  return `codex mcp add soldeck --url ${agentAddress(origin)} --bearer-token-env-var AGENT_KEY_FOR_SOLDECK`;
}

/** Antigravity CLI (the successor of Gemini CLI). */
export function antigravityCommand(origin: string, key: string): string {
  return `agy mcp add --header "Authorization: Bearer ${key}" soldeck ${agentAddress(origin)}`;
}

/** Exact Claude Code command for adding this Soldeck instance with a newly created agent key. */
export function claudeCodeCommand(origin: string, key: string): string {
  const address = origin.trim().replace(/\/+$/, '') || FALLBACK_ORIGIN;
  return `claude mcp add --transport http --scope user soldeck ${address}/api/agent/mcp --header "Authorization: Bearer ${key}"`;
}

function currentSoldeckOrigin(override?: string): string {
  if (override && override.trim()) return override.trim().replace(/\/+$/, '');
  if (typeof window !== 'undefined' && window.location?.origin && window.location.origin !== 'null') {
    return window.location.origin.replace(/\/+$/, '');
  }
  return FALLBACK_ORIGIN;
}

/** Plain summary of what one agent key is allowed to read. */
export function agentKeyReadSummary(key: Pick<AgentKeySummary, 'mayReadVariableValues' | 'mayReadLogs'>): string {
  if (key.mayReadVariableValues && key.mayReadLogs) {
    return 'Environments, settings, variable values, and service logs';
  }
  if (key.mayReadVariableValues) {
    return 'Environments, settings, and variable values';
  }
  if (key.mayReadLogs) {
    return 'Environments, settings, and service logs';
  }
  return 'Environments and settings (no variable values or logs)';
}

function projectOptionLabel(project: CloudTarget, hideProjectIds: boolean): string {
  if (hideProjectIds || !project.projectId || project.displayName === project.projectId) {
    return project.displayName || project.projectId;
  }
  return `${project.displayName} (${project.projectId})`;
}

function isAgentKeySummary(value: unknown): value is AgentKeySummary {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<AgentKeySummary>;
  return typeof record.id === 'string'
    && typeof record.name === 'string'
    && typeof record.projectId === 'string'
    && typeof record.mayReadVariableValues === 'boolean'
    && typeof record.mayReadLogs === 'boolean'
    && typeof record.createdAt === 'string';
}

function CopyableSecretBox({
  label,
  value,
  buttonLabel,
  copyAriaLabel,
  multiline = false,
  testId,
}: {
  label: string;
  value: string;
  buttonLabel: string;
  copyAriaLabel: string;
  multiline?: boolean;
  testId?: string;
}) {
  const [copied, setCopied] = useState(false);
  const [copyError, setCopyError] = useState('');
  const timer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  useEffect(() => () => clearTimeout(timer.current), []);

  async function copy() {
    setCopyError('');
    try {
      if (!navigator.clipboard?.writeText) {
        throw new Error('Clipboard unavailable');
      }
      await navigator.clipboard.writeText(value);
      setCopied(true);
      clearTimeout(timer.current);
      timer.current = setTimeout(() => setCopied(false), 2000);
    } catch {
      setCopied(false);
      setCopyError('Could not copy automatically. Select the text and copy it.');
    }
  }

  return (
    <div className="grid gap-1.5">
      <div className="flex flex-wrap items-center justify-between gap-2">
        <span className="text-xs font-medium text-foreground">{label}</span>
        <Button
          type="button"
          size="xs"
          variant="outline"
          aria-label={copied ? `${copyAriaLabel} copied` : copyAriaLabel}
          onClick={() => void copy()}
        >
          {copied ? <Check size={12} className="text-success" aria-hidden="true" /> : <Copy size={12} aria-hidden="true" />}
          {copied ? 'Copied' : buttonLabel}
        </Button>
      </div>
      {multiline ? (
        <pre
          tabIndex={0}
          data-testid={testId}
          className="m-0 overflow-x-auto whitespace-pre-wrap break-normal rounded-xl border border-border bg-muted/60 p-3 font-mono text-[11.5px] leading-relaxed text-foreground select-all"
        >
          {value}
        </pre>
      ) : (
        <div className="rounded-xl border border-border bg-muted/60 px-3 py-2.5">
          <code data-testid={testId} className="block break-all font-mono text-xs text-foreground select-all">
            {value}
          </code>
        </div>
      )}
      {copyError && <p role="status" className="text-xs text-muted-foreground">{copyError}</p>}
    </div>
  );
}

/**
 * Settings -> AI agents: manage agent keys for local MCP clients (such as Claude Code), create a
 * key for one project with explicit opt-in read permissions, show the key and setup command once,
 * and revoke keys with confirmation.
 */
export function AgentSettings({ soldeckOrigin }: {
  /** Optional override for the address Soldeck is open at (defaults to `window.location.origin`). */
  soldeckOrigin?: string;
} = {}) {
  const { hideProjectIds } = useSensitivePreferences();
  const nameInputId = useId();
  const projectSelectId = useId();

  const [keys, setKeys] = useState<AgentKeySummary[]>([]);
  const [projects, setProjects] = useState<CloudTarget[]>([]);
  const [loading, setLoading] = useState(true);
  const [keysError, setKeysError] = useState('');
  const [projectsError, setProjectsError] = useState('');
  const [notice, setNotice] = useState('');

  const [dialogOpen, setDialogOpen] = useState(false);
  const [name, setName] = useState('');
  const [projectId, setProjectId] = useState('');
  const [mayReadVariableValues, setMayReadVariableValues] = useState(false);
  const [mayReadLogs, setMayReadLogs] = useState(false);
  const [creating, setCreating] = useState(false);
  const [createError, setCreateError] = useState('');
  const [created, setCreated] = useState<CreatedAgentKey | null>(null);
  const [tools, setTools] = useState<AgentToolStatus[]>([]);
  const [toolChoice, setToolChoice] = useState<ToolChoice>('manual');
  // The name follows the tool choice until the person types their own.
  const [nameTouched, setNameTouched] = useState(false);
  const [commandTool, setCommandTool] = useState<AgentToolId>('claude-code');
  const [connected, setConnected] = useState<ConnectedAgentKey | null>(null);
  const toolSelectId = useId();

  const [revoking, setRevoking] = useState<AgentKeySummary | null>(null);

  const load = useCallback(async (signal?: AbortSignal) => {
    setLoading(true);
    const [keysResult, projectsResult] = await Promise.allSettled([
      fetchJson<AgentKeysResponse>('/api/agent-keys', { signal }),
      fetchJson<CloudTarget[]>('/api/cloud-targets', { signal }),
    ]);
    if (signal?.aborted) return;

    if (keysResult.status === 'fulfilled') {
      if (keysResult.value && Array.isArray(keysResult.value.keys)) {
        setKeys(keysResult.value.keys.filter(isAgentKeySummary));
        setTools(Array.isArray(keysResult.value.tools) ? keysResult.value.tools.filter(isToolStatus) : []);
        setKeysError('');
      } else {
        setKeysError('Could not read the list of agent keys. Try again.');
      }
    } else if (!isAbortError(keysResult.reason)) {
      setKeysError(errorMessage(keysResult.reason, 'Could not load agent keys. Try again.'));
    }

    if (projectsResult.status === 'fulfilled') {
      if (Array.isArray(projectsResult.value)) {
        setProjects(projectsResult.value);
        setProjectsError('');
      } else {
        setProjectsError('Could not read your projects. Try again.');
      }
    } else if (!isAbortError(projectsResult.reason)) {
      setProjectsError(errorMessage(projectsResult.reason, 'Could not load your projects. Try again.'));
    }

    setLoading(false);
  }, []);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load]);

  // Drop any shown-once key from memory if the component unmounts.
  useEffect(() => () => setCreated(null), []);

  const projectsById = new Map(projects.map(project => [project.id, project]));

  function resetDialogForm() {
    const choice = tools.find(tool => tool.found)?.id ?? 'manual';
    setName(defaultAgentName(choice));
    setNameTouched(false);
    setProjectId(projects.length === 1 ? projects[0]!.id : '');
    setMayReadVariableValues(false);
    setMayReadLogs(false);
    setCreateError('');
    setCreated(null);
    setConnected(null);
    setToolChoice(choice);
    setCommandTool('claude-code');
  }

  function openConnectDialog() {
    resetDialogForm();
    setNotice('');
    setDialogOpen(true);
  }

  function closeConnectDialog() {
    if (creating) return;
    setDialogOpen(false);
    setCreated(null);
    setConnected(null);
    setCreateError('');
  }

  const trimmedName = name.trim();
  const nameHasInvalidChars = CONTROL_CHARS.test(trimmedName);
  const nameValid = trimmedName.length >= 1 && trimmedName.length <= AGENT_KEY_NAME_MAX && !nameHasInvalidChars;
  const projectValid = projects.some(project => project.id === projectId);
  const toolValid = toolChoice === 'manual' || tools.some(tool => tool.id === toolChoice && tool.found);
  const canCreate = !creating && nameValid && projectValid && toolValid;

  async function submitCreate(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (creating) return;
    if (!nameValid) {
      setCreateError(`Give the agent a name of 1 to ${AGENT_KEY_NAME_MAX} plain characters.`);
      return;
    }
    if (!projectValid) {
      setCreateError('Choose one project for this agent.');
      return;
    }
    if (!toolValid) {
      setCreateError('Choose an agent tool that is on this computer, or Another tool.');
      return;
    }
    setCreating(true);
    setCreateError('');
    try {
      const body = { name: trimmedName, projectId, mayReadVariableValues, mayReadLogs };
      if (toolChoice !== 'manual') {
        // Soldeck adds the connection to the tool itself; the answer holds no key.
        const response = await sendJson<ConnectedAgentKey>('/api/agent-keys', { ...body, tool: toolChoice });
        if (!response || response.setUpIn !== toolChoice || !isAgentKeySummary(response.record)) {
          throw new Error('Soldeck set up the agent, but returned an unexpected response. Reload the page to see it.');
        }
        setKeys(current => [...current, response.record]);
        setConnected(response);
        return;
      }
      const response = await sendJson<CreatedAgentKey>('/api/agent-keys', body);
      if (!response || typeof response.key !== 'string' || !response.key || !isAgentKeySummary(response.record)) {
        throw new Error('Soldeck created the key, but returned an unexpected response.');
      }
      setKeys(current => [...current, response.record]);
      setCreated(response);
    } catch (err) {
      setCreateError(errorMessage(err, 'Could not create the agent key. Try again.'));
    } finally {
      setCreating(false);
    }
  }

  async function confirmRevoke() {
    if (!revoking) return;
    const target = revoking;
    let answer: { ok: boolean; setUpIn?: unknown; toolConnectionRemoved?: unknown } | null;
    try {
      answer = await fetchJson<{ ok: boolean; setUpIn?: unknown; toolConnectionRemoved?: unknown }>(
        `/api/agent-keys/${encodeURIComponent(target.id)}`, { method: 'DELETE' });
    } catch (err) {
      throw new Error(errorMessage(err, 'Could not revoke this agent key. Try again.'), { cause: err });
    }
    setKeys(current => current.filter(item => item.id !== target.id));
    setCreated(current => (current?.record.id === target.id ? null : current));
    setRevoking(null);
    const tool = isAgentToolId(answer?.setUpIn) ? AGENT_TOOL_LABELS[answer.setUpIn] : null;
    setNotice(`Revoked "${target.name}". Any waiting proposals from it were dismissed.${
      !tool ? ''
        : answer?.toolConnectionRemoved === true ? ` Soldeck also removed its connection from ${tool}.`
          : ` Soldeck could not remove its connection from ${tool}, so ${tool} may still list a soldeck connection that no longer works.`}`);
  }

  const origin = currentSoldeckOrigin(soldeckOrigin);
  const commands: Record<AgentToolId, string> = created ? {
    'claude-code': claudeCodeCommand(origin, created.key),
    codex: codexCommand(origin),
    antigravity: antigravityCommand(origin, created.key),
  } : { 'claude-code': '', codex: '', antigravity: '' };
  const connectDisabled = loading || Boolean(projectsError) || projects.length === 0;

  return (
    <Panel className="grid gap-4 p-4 sm:p-5" data-testid="agent-settings">
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="flex items-center gap-2">
          <p className="text-sm font-medium text-foreground">Agent keys</p>
          {!loading && !keysError && (
            <span className="rounded-md bg-muted px-1.5 py-0.5 font-mono text-[11px] font-medium tabular-nums text-muted-foreground">
              {keys.length}
            </span>
          )}
        </div>
        <Button
          type="button"
          size="sm"
          disabled={connectDisabled}
          onClick={openConnectDialog}
        >
          <Plus size={14} aria-hidden="true" />
          Connect an agent
        </Button>
      </div>

      {loading && (
        <p className="text-xs text-muted-foreground" role="status">Loading agent keys…</p>
      )}

      {keysError && (
        <InlineAlert tone="danger">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{keysError}</span>
            <Button type="button" size="xs" variant="outline" onClick={() => void load()}>
              <RefreshCw size={12} aria-hidden="true" />
              Try again
            </Button>
          </div>
        </InlineAlert>
      )}

      {projectsError && (
        <InlineAlert tone="warning">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <span>{projectsError}</span>
            <Button type="button" size="xs" variant="outline" onClick={() => void load()}>
              <RefreshCw size={12} aria-hidden="true" />
              Try again
            </Button>
          </div>
        </InlineAlert>
      )}

      {notice && <InlineAlert tone="success">{notice}</InlineAlert>}

      {!loading && !projectsError && projects.length === 0 && (
        <InlineAlert tone="info">
          Add a project to Soldeck before connecting an agent.
        </InlineAlert>
      )}

      {!loading && !keysError && (
        keys.length === 0 ? (
          <EmptyState
            icon={<Bot size={18} aria-hidden="true" />}
            title="No AI agents connected"
            description="Create a key to let an AI agent on this computer read one project and leave service change proposals for you to review."
            className="py-7"
          />
        ) : (
          <ul
            className="grid divide-y divide-border rounded-xl border border-border bg-background/40"
            data-testid="agent-key-list"
          >
            {keys.map(item => {
              const project = projectsById.get(item.projectId);
              return (
                <li
                  key={item.id}
                  data-testid="agent-key-row"
                  className="flex flex-wrap items-start justify-between gap-3 px-3.5 py-3"
                >
                  <div className="grid min-w-0 flex-1 gap-1">
                    <div className="flex flex-wrap items-center gap-2">
                      <KeyRound size={13} className="shrink-0 text-muted-foreground" aria-hidden="true" />
                      <span className="break-words text-sm font-medium text-foreground">{item.name}</span>
                    </div>
                    <dl className="grid gap-1 text-xs text-muted-foreground sm:grid-cols-[auto_1fr] sm:gap-x-3 sm:gap-y-0.5">
                      <dt className="font-medium text-foreground/80">Project</dt>
                      <dd className="min-w-0 break-words">
                        {project ? (
                          project.displayName && project.displayName !== project.projectId ? (
                            <>
                              {project.displayName}{' '}
                              <span className="font-mono text-[11px]">
                                (<Sensitive value={project.projectId} what="project ID" kind="project-id" />)
                              </span>
                            </>
                          ) : (
                            <span className="font-mono text-[11px]">
                              <Sensitive value={project.projectId} what="project ID" kind="project-id" />
                            </span>
                          )
                        ) : (
                          'Project unavailable'
                        )}
                      </dd>
                      <dt className="font-medium text-foreground/80">May read</dt>
                      <dd className="min-w-0">{agentKeyReadSummary(item)}</dd>
                      <dt className="font-medium text-foreground/80">Created</dt>
                      <dd><RelativeTime value={item.createdAt} /></dd>
                      {item.setUpIn && isAgentToolId(item.setUpIn) && (
                        <>
                          <dt className="font-medium text-foreground/80">Set up in</dt>
                          <dd>{AGENT_TOOL_LABELS[item.setUpIn]}</dd>
                        </>
                      )}
                    </dl>
                  </div>
                  <Button
                    type="button"
                    variant="outline"
                    size="xs"
                    className="text-destructive"
                    onClick={() => {
                      setNotice('');
                      setRevoking(item);
                    }}
                  >
                    Revoke
                  </Button>
                </li>
              );
            })}
          </ul>
        )
      )}

      <div className="grid gap-2 border-t border-border pt-3 text-xs leading-relaxed text-muted-foreground">
        <p data-testid="agent-security-note">
          An agent key only lets an agent read one project and leave proposals for Cloud Run service changes. It cannot
          start, approve, or block any change, and you review every proposal before anything happens. This does not hold
          back an agent that can run commands on this computer as your user, because it could still read your Google
          Cloud sign in, read Soldeck&apos;s access key, or run <code className="font-mono">gcloud</code> itself. For
          that kind of agent, Soldeck is a reviewable path rather than a wall. An agent that can push to a GitHub branch
          Soldeck deploys from can also trigger a deploy without approval. Anything the agent reads may be sent to its
          AI provider.
        </p>
        <p data-testid="agent-reset-note">
          Resetting Soldeck&apos;s access key removes all agent keys right away.
        </p>
      </div>

      <Dialog open={dialogOpen} onOpenChange={open => { if (!open) closeConnectDialog(); }}>
        <DialogContent className={created ? 'max-w-xl' : 'max-w-lg'}>
          {connected ? (
            <>
              <DialogHeader>
                <DialogTitle>Agent connected</DialogTitle>
                <DialogDescription>
                  Soldeck added this agent to {AGENT_TOOL_LABELS[connected.setUpIn]} on this computer for you.
                </DialogDescription>
              </DialogHeader>
              <InlineAlert tone="success" title={`Connected to ${AGENT_TOOL_LABELS[connected.setUpIn]}`}>
                <p data-testid="agent-connected-check">
                  Start a new {AGENT_TOOL_LABELS[connected.setUpIn]} session; Soldeck&apos;s tools appear as soldeck.
                </p>
                <p>
                  The key is kept in {AGENT_TOOL_LABELS[connected.setUpIn]}&apos;s own settings for your user, never in a
                  project folder. Revoking it here also removes the connection there.
                </p>
              </InlineAlert>
              <DialogFooter>
                <Button type="button" onClick={closeConnectDialog}>Done</Button>
              </DialogFooter>
            </>
          ) : created ? (
            <>
              <DialogHeader>
                <DialogTitle>Agent key created</DialogTitle>
                <DialogDescription>
                  Copy this key now. Soldeck shows it once and cannot display it again.
                </DialogDescription>
              </DialogHeader>

              <div className="grid gap-4">
                <CopyableSecretBox
                  label="Agent key"
                  value={created.key}
                  buttonLabel="Copy key"
                  copyAriaLabel="Copy agent key"
                  testId="created-agent-key"
                />

                <div className="grid gap-2">
                  <div role="group" aria-label="Command for" className="flex flex-wrap gap-1.5">
                    {COMMAND_TOOLS.map(tool => (
                      <Button key={tool} type="button" size="xs" variant={commandTool === tool ? 'default' : 'outline'}
                        aria-pressed={commandTool === tool} onClick={() => setCommandTool(tool)}>
                        {AGENT_TOOL_LABELS[tool]}
                      </Button>
                    ))}
                  </div>
                  {/* Every tool's command sits in the same grid cell and only the chosen one shows, so the
                      dialog keeps the height of the tallest one when switching. */}
                  <div className="grid [&>*]:col-start-1 [&>*]:row-start-1">
                    {COMMAND_TOOLS.map(tool => {
                      const shown = tool === commandTool;
                      return (
                        <div key={tool} className={shown ? 'grid gap-2' : 'invisible grid gap-2'}
                          aria-hidden={shown ? undefined : true} inert={!shown}>
                          <CopyableSecretBox
                            label={`${AGENT_TOOL_LABELS[tool]} command`}
                            value={commands[tool]}
                            buttonLabel="Copy command"
                            copyAriaLabel={`Copy ${AGENT_TOOL_LABELS[tool]} command`}
                            multiline
                            testId={shown ? `${tool}-command` : undefined}
                          />
                          {tool === 'codex' && (
                            <p className="text-xs text-muted-foreground" data-testid={shown ? 'codex-key-note' : undefined}>
                              Codex reads the key from a setting named AGENT_KEY_FOR_SOLDECK. Set it before you start Codex: on Windows
                              run <code className="font-mono">setx AGENT_KEY_FOR_SOLDECK "the key"</code> and open a new terminal; on
                              macOS or Linux add <code className="font-mono">export AGENT_KEY_FOR_SOLDECK="the key"</code> to your shell profile.
                            </p>
                          )}
                        </div>
                      );
                    })}
                  </div>
                </div>

                <InlineAlert tone="warning" title="Keep this key out of git">
                  <p data-testid="command-history-note">
                    Never put it in a project&apos;s <code className="font-mono">.mcp.json</code>, which is saved to git. Your
                    terminal history keeps it too. Revoking the key here makes every copy useless.
                  </p>
                </InlineAlert>
              </div>

              <DialogFooter>
                <Button type="button" onClick={closeConnectDialog}>Done</Button>
              </DialogFooter>
            </>
          ) : (
            <form onSubmit={submitCreate} className="grid gap-4">
              <DialogHeader>
                <DialogTitle>Connect an agent</DialogTitle>
                <DialogDescription>
                  Connect an AI agent on this computer. Its key can only read one project and leave service change
                  proposals for you to review.
                </DialogDescription>
              </DialogHeader>

              <div className="grid gap-3">
                <Field
                  label="Agent name"
                  hint={`1 to ${AGENT_KEY_NAME_MAX} plain characters, shown on proposals this agent leaves.`}
                >
                  <Input
                    id={nameInputId}
                    value={name}
                    maxLength={AGENT_KEY_NAME_MAX}
                    autoComplete="off"
                    disabled={creating}
                    aria-invalid={name.length > 0 && !nameValid}
                    onChange={event => {
                      setName(event.target.value);
                      setNameTouched(true);
                      if (createError) setCreateError('');
                    }}
                  />
                </Field>

                <Field label="Project" hint="This key can only see this one project.">
                  <NativeSelect
                    id={projectSelectId}
                    value={projectId}
                    disabled={creating}
                    onChange={event => {
                      setProjectId(event.target.value);
                      if (createError) setCreateError('');
                    }}
                  >
                    {projects.length > 1 && (
                      <NativeSelectOption value="">Choose a project</NativeSelectOption>
                    )}
                    {projects.map(project => (
                      <NativeSelectOption key={project.id} value={project.id}>
                        {projectOptionLabel(project, hideProjectIds)}
                      </NativeSelectOption>
                    ))}
                  </NativeSelect>
                </Field>

                <Field
                  label="Agent tool"
                  hint={toolChoice === 'manual'
                    ? 'Soldeck shows the key and the setup commands once, for you to set it up yourself.'
                    : 'Soldeck adds the connection to this tool for you, so you never copy the key. Each tool holds one Soldeck connection, so connecting again replaces the one there.'}
                >
                  <NativeSelect
                    id={toolSelectId}
                    value={toolChoice}
                    disabled={creating}
                    onChange={event => {
                      const value = event.target.value;
                      const choice = isAgentToolId(value) ? value : 'manual';
                      setToolChoice(choice);
                      if (!nameTouched) setName(defaultAgentName(choice));
                      if (createError) setCreateError('');
                    }}
                  >
                    {tools.map(tool => (
                      <NativeSelectOption key={tool.id} value={tool.id} disabled={!tool.found}>
                        {tool.found ? tool.label : `${tool.label} (not found on this computer)`}
                      </NativeSelectOption>
                    ))}
                    <NativeSelectOption value="manual">Another tool (I will set it up myself)</NativeSelectOption>
                  </NativeSelect>
                </Field>

                <fieldset className="grid gap-2">
                  <legend className="mb-1 text-[13px] font-medium text-foreground">Optional read access</legend>
                  <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border/80 bg-muted/20 px-3 py-2.5 text-sm transition-colors hover:bg-muted/40">
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 shrink-0 accent-primary"
                      checked={mayReadVariableValues}
                      disabled={creating}
                      onChange={event => setMayReadVariableValues(event.target.checked)}
                    />
                    <span className="grid gap-0.5">
                      <span className="font-medium leading-snug text-foreground">May read variable values</span>
                      <span className="text-xs leading-relaxed text-muted-foreground">
                        Plain environment variable values on services and jobs are sent to the AI provider the agent
                        uses. Secret values are never shared.
                      </span>
                    </span>
                  </label>
                  <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-border/80 bg-muted/20 px-3 py-2.5 text-sm transition-colors hover:bg-muted/40">
                    <input
                      type="checkbox"
                      className="mt-0.5 size-4 shrink-0 accent-primary"
                      checked={mayReadLogs}
                      disabled={creating}
                      onChange={event => setMayReadLogs(event.target.checked)}
                    />
                    <span className="grid gap-0.5">
                      <span className="font-medium leading-snug text-foreground">May read logs</span>
                      <span className="text-xs leading-relaxed text-muted-foreground">
                        Recent service log lines are sent to the AI provider the agent uses, and log lines can include
                        text from people who called your service.
                      </span>
                    </span>
                  </label>
                </fieldset>
              </div>

              {createError && <InlineAlert tone="danger">{createError}</InlineAlert>}

              <DialogFooter>
                <Button type="button" variant="outline" disabled={creating} onClick={closeConnectDialog}>
                  Cancel
                </Button>
                <Button type="submit" disabled={!canCreate}>
                  {creating && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                  {creating ? 'Creating…' : 'Create key'}
                </Button>
              </DialogFooter>
            </form>
          )}
        </DialogContent>
      </Dialog>

      <ConfirmDialog
        open={revoking !== null}
        onOpenChange={open => { if (!open) setRevoking(null); }}
        title={revoking ? `Revoke "${revoking.name}"?` : 'Revoke agent key?'}
        description={`This agent stops working right away, and any waiting proposals it left are dismissed.${
          revoking?.setUpIn && isAgentToolId(revoking.setUpIn) ? ` Soldeck also removes its connection from ${AGENT_TOOL_LABELS[revoking.setUpIn]}.` : ''
        } You can connect a new key later.`}
        confirmLabel="Revoke key"
        pendingLabel="Revoking…"
        destructive
        onConfirm={confirmRevoke}
      />
    </Panel>
  );
}
