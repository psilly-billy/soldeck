/**
 * The agent tools Soldeck can connect itself to (Settings -> AI agents): it registers its agent
 * address in the tool's own settings for this computer's user, so the person never copies a key.
 * The browser sends only one of these ids; everything else (program, arguments, address) is the
 * server's own (apps/web/src/agent/agent-tool-setup.ts).
 */
export const AGENT_TOOL_IDS = ['claude-code', 'codex', 'antigravity'] as const;

export type AgentToolId = typeof AGENT_TOOL_IDS[number];

/** How each tool is named to the person. */
export const AGENT_TOOL_LABELS: Record<AgentToolId, string> = {
  'claude-code': 'Claude Code',
  codex: 'Codex CLI',
  antigravity: 'Antigravity CLI',
};

/** The name the connection has inside each tool: one Soldeck connection per tool. */
export const AGENT_TOOL_SERVER_NAME = 'soldeck';

export function isAgentToolId(value: unknown): value is AgentToolId {
  return typeof value === 'string' && (AGENT_TOOL_IDS as readonly string[]).includes(value);
}

/** Whether each tool was found on this computer, for the "Connect an agent" dialog. */
export interface AgentToolStatus {
  id: AgentToolId;
  label: string;
  found: boolean;
}
