'use client';

/**
 * Waiting AI agent proposals to turn on a Google Cloud API, on the project's APIs page.
 *
 * Like every proposal, one of these is inert: it turns nothing on. The APIs page lists them above
 * its own "Enable API" form (`GET /api/cloud-targets/{id}/agent-proposals`), and "Use this proposal"
 * opens the same "Enable Google Cloud API" dialog the form opens, naming the agent and showing its
 * note. Turning the API on is the person's own request, with every check and "Are you sure?" it
 * always has; the proposal is marked used only after Google accepted that request.
 *
 * A card never asks Google anything. Whether the API is on already comes from the list the APIs
 * page has loaded anyway: such a card says so and can only be dismissed.
 *
 * Other pages of the project only say that such proposals wait, and link here (`ApiProposalsNotice`).
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import Link from 'next/link';
import { Bot, LoaderCircle, TriangleAlert } from 'lucide-react';
import type { ApiProposalCard } from '@/agent/proposals';
import { RelativeTime } from '@/components/relative-time';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { ApiError, errorMessage, fetchJson, isAbortError, sendJson } from '@/lib/api';
import { projectHref } from '@/lib/workspace-urls';
import { AgentNote } from './agent-proposals';
import { InlineAlert, Panel, StatusPill } from './primitives';

function isApiProposalCard(value: unknown): value is ApiProposalCard {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<ApiProposalCard>;
  return record.kind === 'api' && typeof record.id === 'string' && typeof record.agentName === 'string'
    && typeof record.apiName === 'string' && typeof record.createdAt === 'string' && Array.isArray(record.rows)
    && typeof record.note === 'string';
}

async function readApiProposals(targetId: string, signal?: AbortSignal): Promise<ApiProposalCard[]> {
  const data = await fetchJson<{ proposals?: unknown } | null>(`/api/cloud-targets/${encodeURIComponent(targetId)}/agent-proposals`, { signal });
  return data && Array.isArray(data.proposals) ? data.proposals.filter(isApiProposalCard) : [];
}

export interface ApiProposalsState {
  proposals: readonly ApiProposalCard[];
  errors: Readonly<Record<string, string>>;
  dismissingId: string | null;
  dismiss: (proposal: ApiProposalCard) => Promise<void>;
  /** The person's own "Enable API" request (`correlationId`) turned on the API of this proposal. */
  markUsed: (proposalId: string, correlationId: string) => Promise<void>;
}

/** The waiting API proposals of a project, read again every 15 seconds. A failed read keeps the last answer. */
export function useApiProposals(targetId: string, disconnected = false): ApiProposalsState {
  const [proposals, setProposals] = useState<ApiProposalCard[]>([]);
  const [errors, setErrors] = useState<Record<string, string>>({});
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  // Proposals the person turned the API on from: they leave the page even if a list read meanwhile still holds them.
  const usedIds = useRef(new Set<string>());

  const load = useCallback(async (signal?: AbortSignal) => {
    try {
      const cards = await readApiProposals(targetId, signal);
      if (!signal?.aborted) setProposals(cards.filter(card => !usedIds.current.has(card.id)));
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) return;
    }
  }, [targetId]);

  useEffect(() => {
    if (disconnected) {
      setProposals([]);
      return undefined;
    }
    const controller = new AbortController();
    void load(controller.signal);
    const timer = setInterval(() => { if (!document.hidden) void load(controller.signal); }, 15_000);
    return () => { controller.abort(); clearInterval(timer); };
  }, [disconnected, load]);

  const remove = useCallback((id: string) => {
    setProposals(current => current.filter(item => item.id !== id));
    setErrors(({ [id]: _removed, ...rest }) => rest);
  }, []);

  const dismiss = useCallback(async (proposal: ApiProposalCard) => {
    setDismissingId(proposal.id);
    try {
      await fetchJson<{ ok: boolean }>(`/api/agent-proposals/${encodeURIComponent(proposal.id)}/dismiss`, { method: 'POST' });
      remove(proposal.id);
    } catch (error) {
      // No longer waiting (the agent withdrew or replaced it): gone either way.
      if (error instanceof ApiError && error.status === 409) remove(proposal.id);
      else setErrors(current => ({ ...current, [proposal.id]: errorMessage(error, 'Could not dismiss this proposal. Try again.') }));
    } finally {
      setDismissingId(current => (current === proposal.id ? null : current));
    }
  }, [remove]);

  const markUsed = useCallback(async (proposalId: string, correlationId: string) => {
    usedIds.current.add(proposalId);
    try {
      await sendJson<{ ok: boolean }>(`/api/agent-proposals/${encodeURIComponent(proposalId)}/used`, { correlationId });
      remove(proposalId);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        remove(proposalId);
        return;
      }
      const detail = errorMessage(error, 'Could not mark this proposal as used.');
      setErrors(current => ({ ...current, [proposalId]: `The API was turned on, but Soldeck could not mark this proposal as used: ${detail}` }));
    }
  }, [remove]);

  return { proposals, errors, dismissingId, dismiss, markUsed };
}

/** Under the title of the "Enable API" dialog opened from a proposal: whose proposal it is, and the agent's note. */
export function ApiProposalIntro({ proposal }: { proposal: ApiProposalCard }) {
  return (
    <div className="grid gap-3" data-testid="api-proposal-intro">
      <InlineAlert tone="warning" title={`Proposed by AI agent ${proposal.agentName}`}>
        <p>Turning this API on is your own decision. Nothing is turned on until you confirm below.</p>
      </InlineAlert>
      {proposal.note && <AgentNote note={proposal.note} />}
    </div>
  );
}

/** One card per waiting API proposal, above the APIs page's own "Enable API" form. */
export function ApiProposalCards({ state, enabledNames, enableReason, onUse }: {
  state: ApiProposalsState;
  /** The APIs that are on, as the page's own list says. Empty until that list has loaded. */
  enabledNames: ReadonlySet<string>;
  /** Why the person cannot turn an API on now (no permission, a disconnected project), or null. */
  enableReason: string | null;
  onUse: (proposal: ApiProposalCard) => void;
}) {
  const { proposals, errors, dismissingId, dismiss } = state;
  if (proposals.length === 0) return null;
  return (
    <section id="agent-api-proposals" aria-label="AI agent proposals" className="grid scroll-mt-4 gap-3" data-testid="api-proposals">
      {proposals.map(proposal => {
        const alreadyOn = enabledNames.has(proposal.apiName);
        const dismissing = dismissingId === proposal.id;
        const error = errors[proposal.id];
        const risk = proposal.rows.find(row => row.risk)?.risk ?? null;
        return (
          <Panel key={proposal.id} data-testid="api-proposal-card" data-proposal-id={proposal.id}
            className={`grid gap-4 p-4 sm:p-5 ${alreadyOn ? 'border-warning/40' : 'border-primary/30'}`}>
            <div className="flex flex-wrap items-start justify-between gap-3">
              <div className="flex min-w-0 items-start gap-2.5">
                <Bot size={16} className={`mt-0.5 shrink-0 ${alreadyOn ? 'text-warning' : 'text-primary'}`} aria-hidden="true" />
                <div className="min-w-0">
                  <h3 className="break-words text-sm font-semibold leading-snug text-foreground">
                    AI agent {proposal.agentName} proposes: turning on API{' '}
                    <span className="break-all font-mono">{proposal.apiName}</span>
                  </h3>
                  <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                    <span>For the whole project</span>
                    <span aria-hidden="true">·</span>
                    <RelativeTime value={proposal.createdAt} />
                  </p>
                </div>
              </div>
              {alreadyOn && <StatusPill tone="warning">Already on</StatusPill>}
            </div>

            {alreadyOn ? (
              <div data-testid="api-proposal-already-on">
                <InlineAlert tone="warning" title="This API is already on">
                  <p>There is nothing left to do. Dismiss this proposal.</p>
                </InlineAlert>
              </div>
            ) : risk && (
              <p data-testid="api-proposal-risk"
                className="inline-flex w-fit items-start gap-1.5 rounded-lg border border-warning/30 bg-warning/[0.08] px-2 py-1 text-xs leading-snug text-warning">
                <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
                <span className="text-foreground/90">{risk}</span>
              </p>
            )}

            {proposal.note && <AgentNote note={proposal.note} />}

            {error && <InlineAlert tone="danger">{error}</InlineAlert>}

            <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
              <Button type="button" variant="outline" size="sm" disabled={dismissing} onClick={() => void dismiss(proposal)}>
                {dismissing && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                {dismissing ? 'Dismissing…' : 'Dismiss'}
              </Button>
              {!alreadyOn && (
                <GatedButton type="button" size="sm" reason={enableReason} disabled={dismissing} onClick={() => onUse(proposal)}>
                  Use this proposal
                </GatedButton>
              )}
            </div>
          </Panel>
        );
      })}
    </section>
  );
}

/**
 * On the project's other pages and on its environment pages: says that API proposals wait, and
 * links to the APIs page, where they are. Nothing when none waits.
 */
export function ApiProposalsNotice({ targetId, environmentId, disconnected = false }: {
  targetId: string;
  /** The environment to come back to from the project page, if the notice is on an environment page. */
  environmentId?: string;
  disconnected?: boolean;
}) {
  const { proposals } = useApiProposals(targetId, disconnected);
  if (proposals.length === 0) return null;
  const only = proposals.length === 1 ? proposals[0]! : null;
  return (
    <div className="mt-4" data-testid="api-proposals-notice">
      <InlineAlert tone="warning" title={only
        ? `AI agent ${only.agentName} proposes turning on API ${only.apiName}`
        : `${proposals.length} AI agent proposals to turn on an API are waiting for you`}>
        <p>
          Waiting for you to use or dismiss. Nothing is turned on by itself.{' '}
          <Link href={projectHref(targetId, { tab: 'apis', env: environmentId })} className="font-medium text-primary underline">
            {only ? 'Review proposal' : 'Review proposals'}
          </Link>
        </p>
      </InlineAlert>
    </div>
  );
}
