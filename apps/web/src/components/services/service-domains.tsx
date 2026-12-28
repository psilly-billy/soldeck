'use client';

import { useCallback, useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight, Check, Copy, Globe2, LoaderCircle, Plus, RefreshCw, Trash2,
} from 'lucide-react';
import type {
  ServiceDomainMapping, ServiceDomainState, ServiceDomainsResponse,
} from '@soldeck/core';
import { RelativeTime } from '@/components/relative-time';
import { DetailErrorState } from '@/components/resource-detail/detail-states';
import { useDetailRefresh } from '@/components/resource-detail/resource-detail-layout';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { ConsoleLink, InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';
import type { Tone } from '@/components/workspace/model';
import { errorMessage, fetchJson, isAbortError, isOverrideCancelled, sendWithOverrides } from '@/lib/api';
import { useConsoleHref } from '@/components/google-account';

const PENDING_POLL_MS = 10_000;

const STATE_TONE: Record<ServiceDomainState, Tone> = {
  ready: 'success',
  pending: 'progress',
  deleting: 'warning',
  failed: 'danger',
  unknown: 'neutral',
};

const STATE_LABEL: Record<ServiceDomainState, string> = {
  ready: 'HTTPS ready',
  pending: 'Pending DNS / TLS',
  deleting: 'Removal requested',
  failed: 'Needs attention',
  unknown: 'Unknown',
};

function defaultConsoleUrls(projectId: string) {
  const encoded = encodeURIComponent(projectId);
  return {
    consoleUrl: `https://console.cloud.google.com/run/domains?project=${encoded}`,
    loadBalancerConsoleUrl: `https://console.cloud.google.com/net-services/loadbalancing/list/loadBalancers?project=${encoded}`,
  };
}

function isValidDomainsResponse(value: unknown): value is ServiceDomainsResponse {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  if (typeof candidate.observedAt !== 'string' || typeof candidate.complete !== 'boolean') return false;
  if (!candidate.capability || typeof candidate.capability !== 'object') return false;
  const capability = candidate.capability as Record<string, unknown>;
  if (typeof capability.supported !== 'boolean' || typeof capability.canMutate !== 'boolean') return false;
  if (!Array.isArray(candidate.mappings)) return false;
  return candidate.mappings.every(entry => {
    if (!entry || typeof entry !== 'object') return false;
    const item = entry as Record<string, unknown>;
    return (
      typeof item.domain === 'string' &&
      typeof item.serviceName === 'string' &&
      typeof item.state === 'string' &&
      Array.isArray(item.conditions) &&
      Array.isArray(item.records)
    );
  });
}

export function ServiceDomainsPanel({
  origin,
  resourceId,
  projectId,
  provisioned,
  disconnected,
}: {
  origin: 'managed' | 'external';
  resourceId: string;
  projectId: string;
  provisioned: boolean;
  disconnected: boolean;
}) {
  const consoleHref = useConsoleHref();
  const [data, setData] = useState<ServiceDomainsResponse | null>(null);
  // The server says whether mappings can be changed here (origin, support) and why not.
  const mutateReason = data && !data.capability.canMutate
    ? (data.capability.reason ?? 'You cannot change domain mappings for this service.')
    : null;
  const [loading, setLoading] = useState(provisioned && !disconnected);
  const [error, setError] = useState('');
  const [adding, setAdding] = useState(false);
  const [domainInput, setDomainInput] = useState('');
  const [createConfirmed, setCreateConfirmed] = useState(false);
  const [createEnvConfirm, setCreateEnvConfirm] = useState('');
  const [removingTarget, setRemovingTarget] = useState<{ domain: string; uid: string } | null>(null);
  const [deleteDomainConfirm, setDeleteDomainConfirm] = useState('');
  const [deleteEnvConfirm, setDeleteEnvConfirm] = useState('');
  const [submitting, setSubmitting] = useState(false);
  const [actionError, setActionError] = useState('');
  const [notice, setNotice] = useState('');
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const controllerRef = useRef<AbortController | null>(null);
  const generationRef = useRef(0);
  const copyTimerRef = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const endpoint = `/api/services/${encodeURIComponent(origin)}/${encodeURIComponent(resourceId)}/domains`;

  const load = useCallback(async () => {
    if (!provisioned || disconnected) {
      setLoading(false);
      return;
    }
    const generation = ++generationRef.current;
    controllerRef.current?.abort();
    const controller = new AbortController();
    controllerRef.current = controller;
    setLoading(true);
    setError('');
    try {
      const response = await fetchJson<unknown>(endpoint, { signal: controller.signal });
      if (controller.signal.aborted || generation !== generationRef.current) return;
      if (!isValidDomainsResponse(response)) {
        throw new Error('Unexpected response while loading custom domain mappings.');
      }
      setData(response);
      setRemovingTarget(current => {
        if (!current) return null;
        const latest = response.mappings.find(item => item.domain === current.domain);
        if (!latest || latest.uid !== current.uid) {
          setDeleteDomainConfirm('');
          setDeleteEnvConfirm('');
          setActionError('The reviewed domain mapping changed or was replaced during refresh. Review the latest mapping before confirming removal.');
          return null;
        }
        return current;
      });
    } catch (loadErr) {
      if (!controller.signal.aborted && !isAbortError(loadErr) && generation === generationRef.current) {
        setError(errorMessage(loadErr, 'Could not load custom domain mappings from GCP.'));
      }
    } finally {
      if (!controller.signal.aborted && generation === generationRef.current) {
        setLoading(false);
      }
    }
  }, [disconnected, endpoint, provisioned]);

  // On a detail page the header Refresh re-reads the mappings (its key changes); the panel has no
  // Refresh of its own there.
  const { refreshKey, inDetailPage } = useDetailRefresh();
  useEffect(() => {
    void load();
    return () => {
      controllerRef.current?.abort();
      clearTimeout(copyTimerRef.current);
    };
  }, [load, refreshKey]);

  const hasPending = Boolean(data?.mappings.some(item => item.state === 'pending' || item.state === 'deleting'));
  useEffect(() => {
    if (!hasPending || disconnected || !provisioned) return;
    const timer = setInterval(() => { void load(); }, PENDING_POLL_MS);
    return () => clearInterval(timer);
  }, [disconnected, hasPending, load, provisioned]);

  async function copyValue(key: string, value: string) {
    try {
      await navigator.clipboard.writeText(value);
      setCopiedKey(key);
      clearTimeout(copyTimerRef.current);
      copyTimerRef.current = setTimeout(() => setCopiedKey(null), 2000);
    } catch {
      setCopiedKey(null);
    }
  }

  const protectedEnv = data?.capability.protectedEnvironmentName ?? null;
  const fallbackUrls = defaultConsoleUrls(projectId);
  const domainsConsoleUrl = data?.consoleUrl ?? fallbackUrls.consoleUrl;
  const lbConsoleUrl = data?.loadBalancerConsoleUrl ?? fallbackUrls.loadBalancerConsoleUrl;

  async function submitCreate() {
    if (submitting || !createConfirmed || !domainInput.trim()) return;
    if (protectedEnv && createEnvConfirm !== protectedEnv) return;
    setSubmitting(true);
    setActionError('');
    setNotice('');
    try {
      const result = await sendWithOverrides<{ outcome: 'accepted'; mapping?: ServiceDomainMapping }>(endpoint, {
        domain: domainInput.trim(),
        confirmed: true,
        ...(protectedEnv ? { confirmationText: createEnvConfirm } : {}),
      });
      setAdding(false);
      setDomainInput('');
      setCreateConfirmed(false);
      setCreateEnvConfirm('');
      setNotice(
        result.mapping?.state === 'ready'
          ? `Domain mapping created and HTTPS is ready for ${result.mapping.domain}.`
          : `Domain mapping created for ${result.mapping?.domain ?? domainInput.trim()}. Add the DNS records below; TLS certificate provisioning continues in GCP.`,
      );
      await load();
    } catch (createErr) {
      if (isOverrideCancelled(createErr)) return;
      setActionError(errorMessage(createErr, 'Could not create domain mapping. Refresh before retrying.'));
    } finally {
      setSubmitting(false);
    }
  }

  async function submitDelete(target: { domain: string; uid: string }) {
    if (submitting || !target.uid || deleteDomainConfirm !== target.domain) return;
    if (protectedEnv && deleteEnvConfirm !== protectedEnv) return;
    setSubmitting(true);
    setActionError('');
    setNotice('');
    try {
      await sendWithOverrides(
        `${endpoint}/${encodeURIComponent(target.domain)}`,
        {
          expectedUid: target.uid,
          domainConfirmation: deleteDomainConfirm,
          ...(protectedEnv ? { confirmationText: deleteEnvConfirm } : {}),
        },
        { method: 'DELETE' },
      );
      setRemovingTarget(null);
      setDeleteDomainConfirm('');
      setDeleteEnvConfirm('');
      setNotice(`Removal requested for ${target.domain}. The Cloud Run service and any external DNS records remain untouched.`);
      await load();
    } catch (deleteErr) {
      if (isOverrideCancelled(deleteErr)) return;
      setActionError(errorMessage(deleteErr, 'Could not remove domain mapping. Refresh to verify current state.'));
    } finally {
      setSubmitting(false);
    }
  }

  return (
    <Panel className="grid gap-4 p-5">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid gap-1">
          <h2 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Globe2 className="size-4 text-muted-foreground" aria-hidden="true" />
            Custom domains &amp; HTTPS
          </h2>
          <p className="text-xs text-muted-foreground">
            Cloud Run direct domain mapping is a Google Cloud preview feature and is not recommended for multi-region production workloads.
            For a domain in any region, add it under Edit configuration: Soldeck then serves it through the environment's load balancer.
          </p>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {provisioned && !disconnected && !inDetailPage && (
            <Button type="button" size="sm" variant="outline" disabled={loading} onClick={() => void load()}>
              <RefreshCw className={loading ? 'size-3.5 animate-spin' : 'size-3.5'} aria-hidden="true" />
              Refresh
            </Button>
          )}
          {data?.capability.supported && !adding && (
            <GatedButton type="button" size="sm" reason={mutateReason} onClick={() => {
              setAdding(true);
              setActionError('');
              setNotice('');
            }}>
              <Plus className="size-3.5" aria-hidden="true" />
              Map domain
            </GatedButton>
          )}
          <ConsoleLink href={domainsConsoleUrl} label="Cloud Run Domains" className="h-8 border border-border bg-card px-2.5" />
          <a
            href={consoleHref(lbConsoleUrl)}
            target="_blank"
            rel="noreferrer"
            className="inline-flex h-8 items-center gap-1 rounded-lg border border-border bg-card px-2.5 text-xs font-medium text-muted-foreground hover:text-foreground"
          >
            Global Load Balancer
            <ArrowUpRight className="size-3.5" aria-hidden="true" />
          </a>
        </div>
      </div>

      {notice && <InlineAlert tone="success">{notice}</InlineAlert>}
      {actionError && <InlineAlert tone="danger" title="Domain action needs attention">{actionError}</InlineAlert>}
      {error && (
        <DetailErrorState title="Could not read domain mappings" cause={error} onRetry={() => void load()} retrying={loading} />
      )}

      {data && !data.capability.supported && (
        <InlineAlert tone="info" title="Direct domain mapping unavailable in this region">
          {data.capability.reason ?? 'Cloud Run direct domain mapping is not supported in this region. Add the domain under Edit configuration instead: Soldeck then serves it through the environment\'s load balancer.'}
        </InlineAlert>
      )}

      {data && data.capability.supported && !data.capability.canMutate && data.capability.reason && (
        <p className="text-xs text-muted-foreground">{data.capability.reason}</p>
      )}

      {data && data.capability.supported && !data.complete && (
        <InlineAlert tone="warning" title="Domain list may be incomplete">
          GCP returned partial or incomplete domain-mapping results. Refresh before making changes.
        </InlineAlert>
      )}

      {adding && data?.capability.supported && data.capability.canMutate && (
        <div className="grid gap-3 rounded-xl border border-border bg-muted/20 p-4 text-xs">
          <label className="grid gap-1.5 font-medium text-foreground">
            Domain name (ASCII / punycode)
            <Input
              aria-label="Domain name"
              placeholder="app.example.com"
              value={domainInput}
              disabled={submitting}
              onChange={event => setDomainInput(event.target.value)}
            />
          </label>
          <p className="text-muted-foreground">
            Your Google account must be a verified owner of this domain (Google Search Console) before Cloud Run will accept the mapping.
          </p>
          <label className="flex items-start gap-2 text-foreground">
            <input
              type="checkbox"
              checked={createConfirmed}
              disabled={submitting}
              onChange={event => setCreateConfirmed(event.target.checked)}
              className="mt-0.5"
            />
            <span>I confirm creating a Cloud Run domain mapping for this service (TLS provisioning completes after DNS records are configured).</span>
          </label>
          {protectedEnv && (
            <label className="grid gap-1.5 font-medium text-foreground">
              Type <code className="font-mono">{protectedEnv}</code> to confirm in this Protected Environment
              <Input
                aria-label={`Type ${protectedEnv} to confirm domain mapping`}
                value={createEnvConfirm}
                disabled={submitting}
                onChange={event => setCreateEnvConfirm(event.target.value)}
              />
            </label>
          )}
          <div className="flex flex-wrap justify-end gap-2">
            <Button type="button" size="sm" variant="outline" disabled={submitting} onClick={() => setAdding(false)}>Cancel</Button>
            <Button
              type="button"
              size="sm"
              disabled={submitting || !domainInput.trim() || !createConfirmed || (protectedEnv !== null && createEnvConfirm !== protectedEnv)}
              onClick={() => void submitCreate()}
            >
              {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
              Create domain mapping
            </Button>
          </div>
        </div>
      )}

      {loading && !data ? (
        <p className="flex items-center gap-2 text-xs text-muted-foreground" aria-busy="true">
          <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />
          Loading custom domains…
        </p>
      ) : data && data.mappings.length === 0 && data.capability.supported ? (
        <p className="text-xs text-muted-foreground">
          No Cloud Run custom domain mappings are configured for this service.
        </p>
      ) : data && data.mappings.length > 0 ? (
        <ul className="grid gap-3">
          {data.mappings.map(mapping => {
            const isRemoving =
              removingTarget !== null &&
              removingTarget.domain === mapping.domain &&
              removingTarget.uid === mapping.uid;
            return (
              <li key={mapping.domain} className="grid gap-3 rounded-xl border border-border bg-card p-4">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="font-mono text-sm font-semibold text-foreground">{mapping.domain}</span>
                    <StatusPill tone={STATE_TONE[mapping.state]}>{STATE_LABEL[mapping.state]}</StatusPill>
                  </div>
                  {mapping.uid && !isRemoving && (
                    <GatedButton
                      type="button"
                      size="sm"
                      variant="outline"
                      reason={mutateReason}
                      onClick={() => {
                        setRemovingTarget({ domain: mapping.domain, uid: mapping.uid! });
                        setDeleteDomainConfirm('');
                        setDeleteEnvConfirm('');
                        setActionError('');
                      }}
                    >
                      <Trash2 className="size-3.5" aria-hidden="true" />
                      Remove mapping
                    </GatedButton>
                  )}
                </div>

                {mapping.conditions.length > 0 && (
                  <ul className="grid gap-1 text-xs text-muted-foreground">
                    {mapping.conditions.map((cond, idx) => (
                      <li key={`${cond.type}-${idx}`}>
                        <span className="font-mono text-foreground">{cond.type}</span>: {cond.status}
                        {cond.reason && ` (${cond.reason})`}
                        {cond.message && `: ${cond.message}`}
                      </li>
                    ))}
                  </ul>
                )}

                {mapping.records.length > 0 && (
                  <div className="overflow-x-auto rounded-lg border border-border bg-muted/20">
                    <table className="w-full text-left text-xs">
                      <thead>
                        <tr className="border-b border-border text-muted-foreground">
                          <th className="px-3 py-1.5 font-medium">Type</th>
                          <th className="px-3 py-1.5 font-medium">Name</th>
                          <th className="px-3 py-1.5 font-medium">Target / rrdata</th>
                          <th className="px-3 py-1.5 text-right font-medium">Copy</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-border font-mono">
                        {mapping.records.map((record, idx) => {
                          const key = `${mapping.domain}:${record.type}:${idx}`;
                          return (
                            <tr key={key}>
                              <td className="px-3 py-1.5 text-foreground">{record.type}</td>
                              <td className="px-3 py-1.5 text-muted-foreground">
                                {record.name ? record.name : 'Not returned by GCP (apex / zone root)'}
                              </td>
                              <td className="break-all px-3 py-1.5 text-foreground">{record.rrdata}</td>
                              <td className="px-3 py-1.5 text-right">
                                <Button
                                  type="button"
                                  size="xs"
                                  variant="ghost"
                                  aria-label={`Copy ${record.type} record ${record.rrdata}`}
                                  onClick={() => void copyValue(key, record.rrdata)}
                                >
                                  {copiedKey === key ? <Check className="size-3 text-success" aria-hidden="true" /> : <Copy className="size-3" aria-hidden="true" />}
                                </Button>
                              </td>
                            </tr>
                          );
                        })}
                      </tbody>
                    </table>
                  </div>
                )}

                {isRemoving && removingTarget && (
                  <div className="grid gap-3 rounded-lg border border-destructive/30 bg-destructive/5 p-3 text-xs">
                    <p className="text-foreground">
                      This removes only the Cloud Run domain mapping. Your Cloud Run service and DNS records at your DNS provider remain untouched.
                      Soldeck verifies the reviewed mapping UID immediately before deletion, though GCP&apos;s delete API does not enforce a server-side UID precondition against concurrent external Console or CLI changes.
                    </p>
                    <label className="grid gap-1 font-medium text-foreground">
                      Type <code className="font-mono">{removingTarget.domain}</code> to confirm removal
                      <Input
                        aria-label={`Type ${removingTarget.domain} to confirm removal`}
                        value={deleteDomainConfirm}
                        disabled={submitting}
                        onChange={event => setDeleteDomainConfirm(event.target.value)}
                      />
                    </label>
                    {protectedEnv && (
                      <label className="grid gap-1 font-medium text-foreground">
                        Type <code className="font-mono">{protectedEnv}</code> to confirm in this Protected Environment
                        <Input
                          aria-label={`Type ${protectedEnv} to confirm domain removal`}
                          value={deleteEnvConfirm}
                          disabled={submitting}
                          onChange={event => setDeleteEnvConfirm(event.target.value)}
                        />
                      </label>
                    )}
                    <div className="flex flex-wrap justify-end gap-2">
                      <Button type="button" size="sm" variant="outline" disabled={submitting} onClick={() => setRemovingTarget(null)}>Cancel</Button>
                      <Button
                        type="button"
                        size="sm"
                        variant="destructive"
                        disabled={
                          submitting ||
                          deleteDomainConfirm !== removingTarget.domain ||
                          (protectedEnv !== null && deleteEnvConfirm !== protectedEnv)
                        }
                        onClick={() => void submitDelete(removingTarget)}
                      >
                        {submitting && <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" />}
                        Confirm remove mapping
                      </Button>
                    </div>
                  </div>
                )}
              </li>
            );
          })}
        </ul>
      ) : null}

      {data && (
        <p className="text-[11px] text-muted-foreground">
          Observed <RelativeTime value={data.observedAt} />
        </p>
      )}
    </Panel>
  );
}
