'use client';

/**
 * Waiting AI agent proposals on an environment page.
 *
 * A proposal is inert: it changes nothing and takes no lock. This section fetches the waiting
 * proposals for the current environment (`GET /api/environments/{id}/agent-proposals`), shows one
 * card per proposal with every current and proposed setting (including full variable values and
 * any risk warnings) and the agent's plain-text note, and lets the person either dismiss it or
 * open the existing service form filled in with the proposal. Nothing is applied by clicking
 * "Use this proposal"; the proposal is marked used only after the person's own save succeeds.
 */
import { useCallback, useEffect, useMemo, useState } from 'react';
import { Bot, LoaderCircle, TriangleAlert } from 'lucide-react';
import { cn } from 'cn';
import type { ProposalCard, ProposalFormSettings } from '@/agent/proposals';
import type { ProposalRow } from '@/agent/proposal-settings';
import { RelativeTime } from '@/components/relative-time';
import { ContainerImageDeploy } from '@/components/services/container-image-deploy';
import type { ServiceSizing } from '@/components/services/container-image-deploy-model';
import { DEFAULT_EXPOSURE, exposureFromSpec, exposureSpec, type ServiceExposure } from '@/components/services/service-exposure';
import { Button } from '@/components/ui/button';
import { Sheet, SheetContent } from '@/components/ui/sheet';
import { ApiError, errorMessage, fetchJson, isAbortError, sendJson } from '@/lib/api';
import type { KeyValueRow } from './job-bucket-fields';
import { cpuPresets, memoryPresets, type WorkspaceResource } from './model';
import { InlineAlert, Panel, StatusPill } from './primitives';
import { pick } from './resource-form-model';
import { specNumber } from './resource-list';
import { NEW_SERVICE_DEFAULTS } from './service-defaults';
import { SheetHeading } from './sheet-heading';
import { useWorkspace } from './workspace-context';

interface ProposalsResponse {
  proposals: ProposalCard[];
}

function isProposalCard(value: unknown): value is ProposalCard {
  if (!value || typeof value !== 'object') return false;
  const record = value as Partial<ProposalCard>;
  return typeof record.id === 'string'
    && typeof record.agentName === 'string'
    && typeof record.serviceName === 'string'
    && typeof record.createdAt === 'string'
    && typeof record.isNewService === 'boolean'
    && typeof record.stale === 'boolean'
    && Array.isArray(record.rows)
    && typeof record.note === 'string'
    && Boolean(record.formSettings && typeof record.formSettings === 'object');
}

function formatCellValue(value: string | null): string {
  if (value === null) return 'Not set';
  if (value === '') return '(empty)';
  return value;
}

function staleExplanation(proposal: ProposalCard): string {
  if (proposal.isNewService) {
    return 'This environment changed after the agent looked (for example, this name is in use now, or the environment is Protected), so this proposal cannot be used. Dismiss it and ask the agent to look again if you still want a change.';
  }
  if (proposal.rows.length === 0) {
    return 'This service is no longer in this environment. Dismiss this proposal.';
  }
  return 'This service or its environment changed after the agent looked, so this proposal cannot be used as written. Dismiss it and ask the agent to look again if you still want this change.';
}

/** Maps a new-service proposal with an image to the initial-value props of `ContainerImageDeploy`. */
export function imageDeployInitialProps(formSettings: ProposalFormSettings): {
  image: string;
  name: string;
  sizing: ServiceSizing;
  exposure: ServiceExposure;
  env: KeyValueRow[];
} {
  const spec = formSettings.spec ?? {};
  const exposure = exposureFromSpec(spec) ?? DEFAULT_EXPOSURE;
  const cpuPreset = pick(spec.cpuPreset, cpuPresets, NEW_SERVICE_DEFAULTS.cpuPreset);
  const rawMemory = pick(spec.memoryPreset, memoryPresets, NEW_SERVICE_DEFAULTS.memoryPreset);
  const memoryPreset = cpuPreset === '1' && rawMemory === '4Gi' ? '2Gi' : rawMemory;
  const sizing: ServiceSizing = {
    port: String(specNumber(spec.port) ?? NEW_SERVICE_DEFAULTS.port),
    ingress: exposureSpec(exposure).ingress,
    cpuPreset,
    memoryPreset,
    maxConcurrency: specNumber(spec.maxConcurrency)?.toString() ?? '',
    requestTimeoutSeconds: specNumber(spec.requestTimeoutSeconds)?.toString() ?? '',
    minInstances: String(specNumber(spec.minInstances) ?? NEW_SERVICE_DEFAULTS.minInstances),
    maxInstances: String(specNumber(spec.maxInstances) ?? NEW_SERVICE_DEFAULTS.maxInstances),
  };
  const env: KeyValueRow[] = Array.isArray(spec.env)
    ? spec.env.flatMap(item => item && typeof item === 'object' && typeof (item as { name?: unknown }).name === 'string'
      ? [{ key: (item as { name: string }).name, value: String((item as { value?: unknown }).value ?? '') }] : [])
    : [];
  return {
    image: formSettings.image ?? '',
    name: formSettings.serviceName,
    sizing,
    exposure,
    env,
  };
}

function ProposalRowLine({ row }: { row: ProposalRow }) {
  return (
    <tr
      data-testid="proposal-row"
      data-changed={row.changed ? 'true' : 'false'}
      className={cn(
        'border-t border-border first:border-t-0',
        row.risk ? 'bg-warning/[0.06]' : row.changed && 'bg-primary/[0.04]',
      )}
    >
      <th scope="row" className={cn('px-3 py-2 align-top', row.changed ? 'font-medium text-foreground' : 'font-normal text-muted-foreground')}>
        <span>{row.label}</span>
        {row.changed && (
          <span className="ml-2 inline-block rounded bg-primary/10 px-1.5 py-0.5 text-[10px] font-medium text-primary">
            Changed
          </span>
        )}
      </th>
      <td className={cn('px-3 py-2 align-top font-mono whitespace-pre-wrap break-all text-muted-foreground', !row.changed && 'opacity-70')}>
        <div className="max-h-40 overflow-y-auto">{formatCellValue(row.current)}</div>
      </td>
      <td className={cn('px-3 py-2 align-top', row.changed ? 'font-medium text-foreground' : 'text-muted-foreground opacity-70')}>
        <div className="grid gap-1.5">
          {row.removed ? (
            <span data-testid="proposal-row-removed" className="w-fit rounded bg-destructive/10 px-1.5 py-0.5 font-sans text-xs font-medium text-destructive">
              Variable removed
            </span>
          ) : (
            <span className="max-h-40 overflow-y-auto font-mono whitespace-pre-wrap break-all">{formatCellValue(row.proposed)}</span>
          )}
          {row.risk && (
            <p
              data-testid="proposal-row-risk"
              className="inline-flex w-fit items-start gap-1.5 rounded-lg border border-warning/30 bg-warning/[0.08] px-2 py-1 font-sans text-xs font-normal leading-snug text-warning"
            >
              <TriangleAlert size={13} className="mt-0.5 shrink-0" aria-hidden="true" />
              <span className="text-foreground/90">{row.risk}</span>
            </p>
          )}
        </div>
      </td>
    </tr>
  );
}

/** Shows waiting AI agent proposals for the current environment above the workspace tabs. */
export function AgentProposalsSection({
  disconnected = false,
  pollIntervalMs,
  imageDebounceMs,
}: {
  disconnected?: boolean;
  /** Optional override passed to `ContainerImageDeploy` (for tests). */
  pollIntervalMs?: number;
  /** Optional override passed to `ContainerImageDeploy` (for tests). */
  imageDebounceMs?: number;
} = {}) {
  const {
    target, environment, protectedEnvironment, resources, managed, openForm, refresh,
  } = useWorkspace();

  const [proposals, setProposals] = useState<ProposalCard[]>([]);
  const [dismissingId, setDismissingId] = useState<string | null>(null);
  const [cardErrors, setCardErrors] = useState<Record<string, string>>({});
  const [imageProposal, setImageProposal] = useState<ProposalCard | null>(null);

  // Re-check proposals when managed services change so stale proposals update without reloading the page.
  const managedServicesKey = useMemo(
    () => (managed ?? [])
      .filter(item => item.resourceType === 'service')
      .map(item => `${item.id}:${item.name}:${item.updatedAt}`)
      .join('|'),
    [managed],
  );

  const loadProposals = useCallback(async (signal?: AbortSignal) => {
    try {
      const data = await fetchJson<ProposalsResponse>(
        `/api/environments/${encodeURIComponent(environment.id)}/agent-proposals`,
        { signal },
      );
      if (signal?.aborted) return;
      if (data && Array.isArray(data.proposals)) {
        setProposals(data.proposals.filter(isProposalCard));
      }
    } catch (error) {
      if (signal?.aborted || isAbortError(error)) return;
    }
  }, [environment.id]);

  useEffect(() => {
    const controller = new AbortController();
    void loadProposals(controller.signal);
    return () => controller.abort();
  }, [loadProposals, managedServicesKey]);

  // A proposal an agent leaves while this page is open shows up without a reload.
  useEffect(() => {
    const timer = setInterval(() => {
      if (!document.hidden) void loadProposals();
    }, 15_000);
    return () => clearInterval(timer);
  }, [loadProposals]);

  const removeProposal = useCallback((id: string) => {
    setProposals(current => current.filter(item => item.id !== id));
    setCardErrors(current => {
      if (!Object.hasOwn(current, id)) return current;
      const { [id]: _removed, ...rest } = current;
      return rest;
    });
  }, []);

  const markUsed = useCallback(async (proposalId: string, changeId: string) => {
    try {
      await sendJson<{ ok: boolean }>(
        `/api/agent-proposals/${encodeURIComponent(proposalId)}/used`,
        { changeId },
      );
      removeProposal(proposalId);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        removeProposal(proposalId);
        return;
      }
      const detail = errorMessage(error, 'Could not mark this proposal as used.');
      setCardErrors(current => ({
        ...current,
        [proposalId]: `Your service change was saved, but Soldeck could not mark this proposal as used: ${detail}`,
      }));
    }
  }, [removeProposal]);

  async function handleDismiss(proposal: ProposalCard) {
    if (dismissingId) return;
    setDismissingId(proposal.id);
    setCardErrors(current => {
      if (!Object.hasOwn(current, proposal.id)) return current;
      const { [proposal.id]: _removed, ...rest } = current;
      return rest;
    });
    try {
      await fetchJson<{ ok: boolean }>(
        `/api/agent-proposals/${encodeURIComponent(proposal.id)}/dismiss`,
        { method: 'POST' },
      );
      removeProposal(proposal.id);
    } catch (error) {
      if (error instanceof ApiError && error.status === 409) {
        removeProposal(proposal.id);
        return;
      }
      setCardErrors(current => ({
        ...current,
        [proposal.id]: errorMessage(error, 'Could not dismiss this proposal. Try again.'),
      }));
    } finally {
      setDismissingId(current => (current === proposal.id ? null : current));
    }
  }

  async function handleUse(shown: ProposalCard) {
    if (shown.stale || !shown.formSettings.spec) return;
    // Look again at the click: the card may be up to one poll old.
    let cards: ProposalCard[];
    try {
      const data = await fetchJson<ProposalsResponse>(`/api/environments/${encodeURIComponent(environment.id)}/agent-proposals`);
      cards = Array.isArray(data?.proposals) ? data.proposals.filter(isProposalCard) : [];
    } catch (error) {
      setCardErrors(current => ({ ...current, [shown.id]: errorMessage(error, 'Could not check this proposal again. Try again.') }));
      return;
    }
    const proposal = cards.find(item => item.id === shown.id);
    // Gone since: keep it on screen as out of date, so the person sees why nothing opened.
    setProposals(proposal ? cards : [...cards, { ...shown, stale: true }].sort((a, b) => b.createdAt.localeCompare(a.createdAt)));
    if (!proposal || proposal.stale) return;
    const { formSettings } = proposal;
    const { spec } = formSettings;
    if (!spec) return;

    // New service with an image: open the existing ContainerImageDeploy form filled in.
    if (formSettings.isNewService && formSettings.image) {
      setImageProposal(proposal);
      return;
    }

    // New service without an image: open the existing ResourceForm in create mode with initial settings.
    if (formSettings.isNewService) {
      openForm('service', undefined, {
        initialSpec: spec,
        onSaved: async changeId => {
          await markUsed(proposal.id, changeId);
        },
      });
      return;
    }

    // Edit an existing service: open the existing ResourceForm with the service's spec replaced by formSettings.spec.
    const existing = (resources ?? []).find(
      item => item.origin === 'managed' && item.kind === 'service'
        && (formSettings.resourceId ? item.id === formSettings.resourceId : item.name === formSettings.serviceName),
    );
    if (!existing || !existing.managed) {
      setCardErrors(current => ({
        ...current,
        [proposal.id]: 'Could not find this service in this environment. Refresh the page and check this proposal again.',
      }));
      void loadProposals();
      return;
    }

    const prefilled: WorkspaceResource = {
      ...existing,
      managed: {
        ...existing.managed,
        spec,
      },
    };
    openForm('service', prefilled, {
      onSaved: async changeId => {
        await markUsed(proposal.id, changeId);
      },
    });
  }

  const imageInitial = imageProposal ? imageDeployInitialProps(imageProposal.formSettings) : null;

  if (proposals.length === 0 && !imageProposal) return null;

  return (
    <>
      {proposals.length > 0 && (
        <section aria-label="AI agent proposals" className="mt-4 grid gap-3" data-testid="agent-proposals">
          {proposals.map(proposal => {
            const isDismissing = dismissingId === proposal.id;
            const cardError = cardErrors[proposal.id];
            return (
              <Panel
                key={proposal.id}
                data-testid="agent-proposal-card"
                data-proposal-id={proposal.id}
                className={cn(
                  'grid gap-4 p-4 sm:p-5',
                  proposal.stale ? 'border-warning/40' : 'border-primary/30',
                )}
              >
                <div className="flex flex-wrap items-start justify-between gap-3">
                  <div className="flex min-w-0 items-start gap-2.5">
                    <Bot
                      size={16}
                      className={cn('mt-0.5 shrink-0', proposal.stale ? 'text-warning' : 'text-primary')}
                      aria-hidden="true"
                    />
                    <div className="min-w-0">
                      <h2 className="break-words text-sm font-semibold leading-snug text-foreground">
                        AI agent {proposal.agentName} proposes: service{' '}
                        <span className="font-mono">{proposal.serviceName}</span>
                      </h2>
                      <p className="mt-0.5 flex flex-wrap items-center gap-x-2 gap-y-0.5 text-xs text-muted-foreground">
                        <span>{proposal.isNewService ? 'New service' : 'Change to an existing service'}</span>
                        <span aria-hidden="true">·</span>
                        <RelativeTime value={proposal.createdAt} />
                      </p>
                    </div>
                  </div>
                  {proposal.stale && <StatusPill tone="warning">Out of date</StatusPill>}
                </div>

                {proposal.stale && (
                  <div data-testid="proposal-stale-notice">
                    <InlineAlert tone="warning" title="Something changed since the agent looked">
                      <p>{staleExplanation(proposal)}</p>
                    </InlineAlert>
                  </div>
                )}

                {proposal.rows.length > 0 && (
                  <div className="overflow-x-auto rounded-xl border border-border">
                    <table className="w-full border-collapse text-left text-xs">
                      <thead>
                        <tr className="border-b border-border bg-muted/50 text-[11px] font-medium text-muted-foreground">
                          <th scope="col" className="px-3 py-2">Setting</th>
                          <th scope="col" className="px-3 py-2">Current value</th>
                          <th scope="col" className="px-3 py-2">Proposed value</th>
                        </tr>
                      </thead>
                      <tbody>
                        {proposal.rows.map(row => (
                          <ProposalRowLine key={row.label} row={row} />
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {proposal.note && (
                  <div className="grid gap-1 rounded-xl border border-border bg-muted/40 px-3.5 py-2.5" data-testid="proposal-note">
                    <p className="text-xs font-medium text-muted-foreground">
                      The agent&apos;s own words (not checked by Soldeck)
                    </p>
                    <p className="whitespace-pre-wrap break-words text-xs leading-relaxed text-foreground">
                      {proposal.note}
                    </p>
                  </div>
                )}

                {cardError && <InlineAlert tone="danger">{cardError}</InlineAlert>}

                <div className="flex flex-wrap items-center justify-end gap-2 border-t border-border pt-3">
                  <Button
                    type="button"
                    variant="outline"
                    size="sm"
                    disabled={isDismissing}
                    onClick={() => void handleDismiss(proposal)}
                  >
                    {isDismissing && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                    {isDismissing ? 'Dismissing…' : 'Dismiss'}
                  </Button>
                  {!proposal.stale && proposal.formSettings.spec !== null && (
                    <Button
                      type="button"
                      size="sm"
                      disabled={isDismissing || disconnected}
                      title={disconnected ? 'Reconnect this project before using a proposal.' : undefined}
                      onClick={() => void handleUse(proposal)}
                    >
                      Use this proposal
                    </Button>
                  )}
                </div>
              </Panel>
            );
          })}
        </section>
      )}

      <Sheet open={imageProposal !== null} onOpenChange={open => { if (!open) setImageProposal(null); }}>
        <SheetContent className="gap-0 p-0 data-[side=right]:w-full data-[side=right]:sm:max-w-2xl">
          {imageProposal && imageInitial && (
            <div className="flex min-h-0 flex-1 flex-col">
              <SheetHeading
                className="border-b border-border px-6 py-5 pr-16"
                icon={<Bot size={17} />}
                title={<>Review proposed service <span className="font-mono">{imageProposal.serviceName}</span></>}
                description={`Filled in from a proposal by AI agent ${imageProposal.agentName}. Nothing happens until you click Deploy below.`}
              />
              <div className="min-h-0 flex-1 overflow-y-auto px-6 py-5">
                <ContainerImageDeploy
                  key={imageProposal.id}
                  environmentId={environment.id}
                  cloudTargetId={target.id}
                  region={target.defaultRegion}
                  protectedName={protectedEnvironment ? environment.name : undefined}
                  reviewChanges={environment.reviewChanges === true}
                  pollIntervalMs={pollIntervalMs}
                  imageDebounceMs={imageDebounceMs}
                  initialImage={imageInitial.image}
                  initialName={imageInitial.name}
                  initialSizing={imageInitial.sizing}
                  initialExposure={imageInitial.exposure}
                  initialEnv={imageInitial.env}
                  proposedByAgent={imageProposal.agentName}
                  onServiceCreated={async ({ changeId }) => {
                    await markUsed(imageProposal.id, changeId);
                    // Like the service form: once the change exists, the sheet closes so the person previews
                    // and approves it in the workspace (Soldeck deploys the image itself once the service is set up).
                    setImageProposal(null);
                    void refresh();
                  }}
                />
              </div>
            </div>
          )}
        </SheetContent>
      </Sheet>
    </>
  );
}
