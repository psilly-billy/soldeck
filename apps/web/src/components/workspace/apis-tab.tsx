'use client';

import { useCallback, useEffect, useMemo, useRef, useState, type FormEvent } from 'react';
import { Check, Copy, LoaderCircle, Plus, PowerOff, RefreshCw, Search, ShieldAlert } from 'lucide-react';
import {
  GCP_SERVICE_NAME_PATTERN,
  type ApiMutationResult,
  type ProjectApis,
} from '@soldeck/core';
import { useProjectAccess } from '@/components/project-access';
import { Sensitive } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { isAbortError } from '@/lib/api';
import { fetchWhenFree } from '@/lib/change-queue';
import type { ApiProposalCard } from '@/agent/proposals';
import { ApiMutationDialog } from './api-mutation-dialog';
import { ApiProposalCards, ApiProposalIntro, useApiProposals } from './api-proposals';
import { InlineAlert, Panel, StatusPill } from './primitives';

const QUICK_ENABLE_APIS = [
  { serviceName: 'cloudbilling.googleapis.com', label: 'Cloud Billing' },
  { serviceName: 'billingbudgets.googleapis.com', label: 'Billing Budgets' },
  { serviceName: 'run.googleapis.com', label: 'Cloud Run' },
  { serviceName: 'sqladmin.googleapis.com', label: 'Cloud SQL Admin' },
  { serviceName: 'secretmanager.googleapis.com', label: 'Secret Manager' },
  { serviceName: 'cloudscheduler.googleapis.com', label: 'Cloud Scheduler' },
] as const;

interface LoadErrorState {
  message: string;
  gcloudCommand?: string;
  recommendedRole?: string;
}

/**
 * The project's Google Cloud APIs, turned on and off as the signed-in Google account. A button is
 * disabled only when the account lacks `serviceusage.services.enable|disable`; an API something
 * still uses shows why, and the server asks "Are you sure?" before turning it off.
 */
export function ApisTab({
  targetId,
  projectId,
  disconnected = false,
  onMutated,
}: {
  targetId: string;
  projectId: string;
  disconnected?: boolean;
  onMutated?: () => void;
}) {
  const [data, setData] = useState<ProjectApis | null>(null);
  const [loading, setLoading] = useState(!disconnected);
  const [loadError, setLoadError] = useState<LoadErrorState | null>(null);
  const [query, setQuery] = useState('');
  const [newApiInput, setNewApiInput] = useState('');
  const [newApiError, setNewApiError] = useState('');
  const [notice, setNotice] = useState<{ tone: 'success' | 'warning'; text: string } | null>(null);
  const [copiedCmd, setCopiedCmd] = useState(false);

  const [dialog, setDialog] = useState<{
    action: 'enable' | 'disable';
    serviceName: string;
    /** The AI agent proposal this "Enable API" dialog was opened from, if any. */
    proposal?: ApiProposalCard;
  } | null>(null);
  const agentProposals = useApiProposals(targetId, disconnected);

  const controllerRef = useRef<AbortController | null>(null);
  const genRef = useRef(0);

  const { gate } = useProjectAccess();
  const disconnectedReason = disconnected ? 'Reconnect this GCP project from Projects to change its APIs.' : null;
  const enableReason = disconnectedReason ?? gate('serviceusage.services.enable');
  const disableReason = disconnectedReason ?? gate('serviceusage.services.disable');
  /** The list has loaded at least once: until then nothing can be called "not yet active". */
  const loaded = data !== null;

  const loadApis = useCallback(async () => {
    if (disconnected) {
      setLoading(false);
      setData(null);
      setLoadError(null);
      return;
    }
    const gen = ++genRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setLoadError(null);
    try {
      const response = await fetchWhenFree(`/api/cloud-targets/${encodeURIComponent(targetId)}/apis`, {
        headers: { Accept: 'application/json' },
        signal: controller.signal,
      });
      const payload = (await response.json().catch(() => null)) as
        | (ProjectApis & { error?: string; details?: { gcloudCommand?: string; recommendedRole?: string } })
        | null;
      if (controller.signal.aborted || gen !== genRef.current) return;
      if (!response.ok || !payload || !Array.isArray(payload.services)) {
        setData(null);
        setLoadError({
          message: payload?.error ?? `Could not load activated APIs (HTTP ${response.status}).`,
          gcloudCommand: payload?.details?.gcloudCommand,
          recommendedRole: payload?.details?.recommendedRole,
        });
        return;
      }
      setData(payload);
    } catch (err) {
      if (!controller.signal.aborted && !isAbortError(err) && gen === genRef.current) {
        setLoadError({ message: err instanceof Error ? err.message : 'Could not load activated APIs.' });
      }
    } finally {
      if (!controller.signal.aborted && gen === genRef.current) {
        setLoading(false);
      }
    }
  }, [disconnected, targetId]);

  useEffect(() => {
    setNotice(null);
    void loadApis();
    return () => {
      controllerRef.current?.abort();
    };
  }, [loadApis]);

  const enabledNames = useMemo(
    () => new Set((data?.services ?? []).map(svc => svc.serviceName)),
    [data],
  );

  const filteredServices = useMemo(() => {
    const services = data?.services ?? [];
    const term = query.trim().toLowerCase();
    if (!term) return services;
    return services.filter(
      svc => svc.serviceName.toLowerCase().includes(term) || svc.title.toLowerCase().includes(term),
    );
  }, [data, query]);

  const quickSuggestions = useMemo(
    () => QUICK_ENABLE_APIS.filter(item => !enabledNames.has(item.serviceName)),
    [enabledNames],
  );

  function handleOpenEnable(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const cleaned = newApiInput.trim().toLowerCase();
    if (!GCP_SERVICE_NAME_PATTERN.test(cleaned)) {
      setNewApiError('Enter a valid Google Cloud API name (for example, cloudbilling.googleapis.com).');
      return;
    }
    setNewApiError('');
    setDialog({ action: 'enable', serviceName: cleaned });
  }

  function handleMutationCompleted(result: ApiMutationResult) {
    if (result.status === 'succeeded') {
      setNotice({
        tone: 'success',
        text: `${dialog?.action === 'disable' ? 'Disabled' : 'Enabled'} ${result.serviceName} (correlation ${result.correlationId}).`,
      });
      setNewApiInput('');
    } else if (result.status === 'pending') {
      setNotice({
        tone: 'warning',
        text: `Google Cloud accepted the request for ${result.serviceName} and is still processing it (operation ${result.operationName ?? 'in progress'}). Refresh in a moment to verify.`,
      });
    } else {
      setNotice({
        tone: 'warning',
        text: `The request for ${result.serviceName} timed out before confirmation (correlation ${result.correlationId}). Refresh before retrying.`,
      });
    }
    // Google accepted the person's own request: the proposal it came from is used. Not after a
    // timeout: then nobody knows yet whether the API is on.
    if (dialog?.proposal && result.status !== 'unknown') void agentProposals.markUsed(dialog.proposal.id, result.correlationId);
    void loadApis();
    onMutated?.();
  }

  async function copyCommand(command: string) {
    try {
      await navigator.clipboard.writeText(command);
      setCopiedCmd(true);
      setTimeout(() => setCopiedCmd(false), 2000);
    } catch {
      setCopiedCmd(false);
    }
  }

  return (
    <div className="grid max-w-5xl gap-6">
      {/* The heading and intro come from the surrounding section (Access & setup, or the APIs tab). */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <p className="text-xs leading-relaxed text-muted-foreground">
          Turning an API off never turns off other APIs that depend on it.
        </p>
        <Button
          type="button"
          size="sm"
          variant="outline"
          disabled={disconnected || loading}
          onClick={() => void loadApis()}
        >
          {loading ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <RefreshCw className="size-3.5" aria-hidden="true" />}
          Refresh APIs
        </Button>
      </div>

      <ApiProposalCards
        state={agentProposals}
        enabledNames={enabledNames}
        enableReason={enableReason}
        onUse={proposal => setDialog({ action: 'enable', serviceName: proposal.apiName, proposal })}
      />

      {notice && <InlineAlert tone={notice.tone}>{notice.text}</InlineAlert>}

      {loadError && (
        <InlineAlert tone="warning" title="Could not list the enabled APIs">
          <div className="grid gap-2 text-xs">
            <p>{loadError.message}</p>
            {loadError.recommendedRole && (
              <p>
                Recommended role: <code className="font-mono">{loadError.recommendedRole}</code>
              </p>
            )}
            {loadError.gcloudCommand && (
              <div className="flex items-center justify-between gap-2 rounded-md border border-border bg-background/80 px-2.5 py-1.5 font-mono text-[11px]">
                <span className="break-all">
                  <Sensitive value={loadError.gcloudCommand} what="gcloud command" kind="project-id" />
                </span>
                <Button type="button" size="xs" variant="ghost" onClick={() => void copyCommand(loadError.gcloudCommand!)}>
                  {copiedCmd ? <Check className="size-3" /> : <Copy className="size-3" />}
                </Button>
              </div>
            )}
          </div>
        </InlineAlert>
      )}

      {data && !data.complete && (
        <InlineAlert tone="warning" title="Only part of the list">
          This project has more enabled APIs than Google returned in one read. Search for an API by name, or check the full list in the GCP Console.
        </InlineAlert>
      )}

      {/* Enable an API: shown to everyone, disabled with the reason when the Google account can't enable APIs. */}
      <Panel className="grid gap-3 p-5">
        <h3 className="text-sm font-semibold text-foreground">Enable an API</h3>
        <form onSubmit={handleOpenEnable} className="flex flex-wrap items-center gap-2">
          <Input
            aria-label="Google Cloud API service name"
            placeholder="e.g. cloudbilling.googleapis.com"
            value={newApiInput}
            disabled={Boolean(enableReason)}
            className="max-w-sm font-mono text-xs"
            onChange={event => {
              setNewApiInput(event.target.value);
              if (newApiError) setNewApiError('');
            }}
          />
          <GatedButton type="submit" size="sm" reason={enableReason} disabled={!newApiInput.trim()}>
            <Plus className="size-3.5" aria-hidden="true" />
            Enable API
          </GatedButton>
        </form>
        {newApiError && <p className="text-xs text-destructive">{newApiError}</p>}
        {/* Only once the list has loaded: before that every common API would look "not yet active". */}
        {!enableReason && loaded && !loading && quickSuggestions.length > 0 && (
          <div className="flex flex-wrap items-center gap-1.5 text-xs">
            <span className="text-muted-foreground">Common APIs not yet active:</span>
            {quickSuggestions.map(item => (
              <Button
                key={item.serviceName}
                type="button"
                size="xs"
                variant="outline"
                onClick={() => setDialog({ action: 'enable', serviceName: item.serviceName })}
              >
                + {item.label}
              </Button>
            ))}
          </div>
        )}
      </Panel>

      {/* Activated APIs list */}
      <Panel className="grid gap-4 p-5">
        <div className="flex flex-wrap items-center justify-between gap-3">
          <div className="flex items-center gap-2">
            <h3 className="text-sm font-semibold text-foreground">Enabled APIs</h3>
            {data && (
              <StatusPill tone="neutral">
                {data.services.length}{data.complete ? '' : '+'} enabled
              </StatusPill>
            )}
          </div>
          <div className="relative w-full max-w-xs">
            <Search className="pointer-events-none absolute left-2.5 top-2 size-3.5 text-muted-foreground" aria-hidden="true" />
            <Input
              aria-label="Filter enabled APIs"
              placeholder="Filter by name or title…"
              value={query}
              onChange={event => setQuery(event.target.value)}
              className="h-8 pl-8 text-xs"
            />
          </div>
        </div>

        {loading && !data ? (
          <p className="text-xs text-muted-foreground">Loading enabled APIs…</p>
        ) : filteredServices.length === 0 ? (
          <p className="text-xs text-muted-foreground">
            {data?.services.length ? 'No enabled APIs match that filter.' : loadError ? 'The list could not be loaded.' : 'No enabled APIs found.'}
          </p>
        ) : (
          <ul className="divide-y divide-border rounded-lg border border-border">
            {filteredServices.map(service => {
              // Information only: the server asks "Are you sure?" before turning off an API in use.
              const inUse = data?.locks?.[service.serviceName] ?? null;
              return (
                <li key={service.serviceName} className="flex flex-wrap items-center justify-between gap-3 px-4 py-3 text-xs">
                  <div className="grid min-w-0 gap-0.5">
                    <div className="flex flex-wrap items-center gap-2">
                      <span className="font-medium text-foreground">{service.title || service.serviceName}</span>
                      <StatusPill tone="success">Enabled</StatusPill>
                      {inUse && (
                        <StatusPill tone="warning">
                          <ShieldAlert className="size-3" aria-hidden="true" />
                          In use
                        </StatusPill>
                      )}
                    </div>
                    <code className="break-all font-mono text-[11px] text-muted-foreground">{service.serviceName}</code>
                  </div>
                  <div className="flex flex-wrap items-center gap-2">
                    {inUse && (
                      <span className="max-w-sm text-[11px] text-muted-foreground" data-testid="api-in-use">
                        {inUse}
                      </span>
                    )}
                    <GatedButton
                      type="button"
                      size="xs"
                      variant="outline"
                      reason={disableReason}
                      aria-label={`Disable ${service.serviceName}`}
                      onClick={() => setDialog({ action: 'disable', serviceName: service.serviceName })}
                    >
                      <PowerOff className="size-3" aria-hidden="true" />
                      Disable
                    </GatedButton>
                  </div>
                </li>
              );
            })}
          </ul>
        )}
      </Panel>

      {dialog && (
        <ApiMutationDialog
          open={true}
          onOpenChange={open => { if (!open) setDialog(null); }}
          action={dialog.action}
          targetId={targetId}
          projectId={projectId}
          serviceName={dialog.serviceName}
          caution={dialog.action === 'disable' ? data?.locks?.[dialog.serviceName] ?? null : null}
          intro={dialog.proposal ? <ApiProposalIntro proposal={dialog.proposal} /> : undefined}
          onCompleted={handleMutationCompleted}
        />
      )}
    </div>
  );
}
