'use client';

/**
 * The service page's "Domains on the load balancer" panel: the domains a service Soldeck created has
 * on its environment's HTTPS load balancer, the address each one must point at, and how far each
 * certificate is.
 *
 * It only reads (`GET /api/services/managed/{id}/load-balancer`). Domains are added and removed in
 * the service's settings ("Edit configuration"), through the usual preview and approval. A service
 * Soldeck did not create has no such domains, and the panel is not shown for it.
 */
import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Globe2 } from 'lucide-react';
import type { DomainCertificateState, ServiceLoadBalancerResponse } from '@soldeck/core';
import { RelativeTime } from '@/components/relative-time';
import { useProjectAccess } from '@/components/project-access';
import { useDetailRefresh } from '@/components/resource-detail/resource-detail-layout';
import { ConsoleLink, InlineAlert, Panel, StatusPill } from '@/components/workspace/primitives';
import type { Tone } from '@/components/workspace/model';
import { ApiError, errorMessage, fetchJson, isAbortError } from '@/lib/api';
import { serviceFirewall } from '../../../../../packages/core/src/service-firewall';
import { sameFirewall } from './firewall-rules-model';
import { ServiceFirewallSummary } from './firewall-rules-summary';
import { CDN_CLEAR_DISCONNECTED, cdnClearGate, sameCdn, serviceCdn } from './cdn-model';
import { ServiceCdnSummary } from './cdn-summary';

const POLL_MS = 15_000;

const STATE_TONE: Record<DomainCertificateState, Tone> = {
  active: 'success', waiting_for_dns: 'warning', provisioning: 'progress', failed: 'danger', missing: 'warning', unknown: 'neutral',
};

const STATE_LABEL: Record<DomainCertificateState, string> = {
  active: 'HTTPS ready', waiting_for_dns: 'Waiting for DNS', provisioning: 'Certificate being issued',
  failed: 'Needs attention', missing: 'No certificate', unknown: 'Unknown',
};

function isResponse(value: unknown): value is ServiceLoadBalancerResponse {
  if (!value || typeof value !== 'object') return false;
  const candidate = value as Record<string, unknown>;
  return (candidate.address === null || typeof candidate.address === 'string') && Array.isArray(candidate.domains)
    && Array.isArray(candidate.waitingForChange) && typeof candidate.observedAt === 'string' && typeof candidate.consoleUrl === 'string'
    && (candidate.domainsOnly === undefined || typeof candidate.domainsOnly === 'boolean')
    && candidate.domains.every(item => item && typeof item === 'object' && typeof (item as { domain?: unknown }).domain === 'string'
      && typeof (item as { certificate?: unknown }).certificate === 'string');
}

export function LoadBalancerDomainsPanel({
  resourceId,
  disconnected,
  managedSpec,
  appliedSpec,
  clearCacheDeniedReason,
}: {
  resourceId: string;
  disconnected: boolean;
  managedSpec?: Record<string, unknown> | null;
  appliedSpec?: Record<string, unknown> | null;
  /** Why the account may not clear the cache (`cdnClearGate`), or null. Falls back to `useProjectAccess`. */
  clearCacheDeniedReason?: string | null;
}) {
  const { refreshKey } = useDetailRefresh();
  const { gate } = useProjectAccess();
  const [data, setData] = useState<ServiceLoadBalancerResponse | null>(null);
  const [error, setError] = useState('');
  // A service Soldeck did not create has no domains here: the panel is left out.
  const [absent, setAbsent] = useState(false);
  const [copied, setCopied] = useState(false);
  const copyTimer = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);

  const load = useCallback(async (signal: AbortSignal) => {
    try {
      const response = await fetchJson<unknown>(`/api/services/managed/${encodeURIComponent(resourceId)}/load-balancer`, { signal });
      if (signal.aborted) return;
      if (!isResponse(response)) throw new Error('Unexpected answer while reading the load balancer.');
      setData(response);
      setError('');
    } catch (failure) {
      if (isAbortError(failure) || signal.aborted) return;
      if (failure instanceof ApiError && failure.status === 404) setAbsent(true);
      else setError(errorMessage(failure, 'Could not read the load balancer.'));
    }
  }, [resourceId]);

  useEffect(() => {
    const controller = new AbortController();
    void load(controller.signal);
    return () => controller.abort();
  }, [load, refreshKey]);

  // While a certificate is not ready, or a change has yet to create a domain, look again by itself.
  const settled = !data || (data.waitingForChange.length === 0 && data.domains.every(item => item.certificate === 'active'));
  useEffect(() => {
    if (settled || disconnected) return;
    const controller = new AbortController();
    const timer = setInterval(() => void load(controller.signal), POLL_MS);
    return () => { clearInterval(timer); controller.abort(); };
  }, [settled, disconnected, load]);

  useEffect(() => () => clearTimeout(copyTimer.current), []);

  if (absent) return null;

  async function copyAddress(address: string) {
    try {
      await navigator.clipboard.writeText(address);
      setCopied(true);
      clearTimeout(copyTimer.current);
      copyTimer.current = setTimeout(() => setCopied(false), 2000);
    } catch { /* The address stays on screen to copy by hand. */ }
  }

  const none = data !== null && data.domains.length === 0 && data.waitingForChange.length === 0;
  const savedFirewall = serviceFirewall(managedSpec);
  const liveFirewall = serviceFirewall(appliedSpec);
  const apiFirewall = serviceFirewall(data);
  const shownFirewall = appliedSpec !== undefined
    ? (liveFirewall ?? savedFirewall)
    : (savedFirewall ?? apiFirewall);
  const firewallPendingNote = appliedSpec !== undefined && !sameFirewall(liveFirewall, savedFirewall)
    ? !liveFirewall && savedFirewall
      ? 'Saved on this service and not applied yet. Approve and apply the change in the environment to put these rules in place.'
      : liveFirewall && !savedFirewall
        ? 'Removal is saved on this service and waiting for the change to be applied.'
        : 'Updated firewall rules are saved on this service and waiting for the change to be applied.'
    : null;
  const domainsOnly = data?.domainsOnly ?? ((appliedSpec ?? managedSpec)?.domainsOnly === true);
  const savedCdn = serviceCdn(managedSpec);
  const liveCdn = serviceCdn(appliedSpec);
  const apiCdn = serviceCdn(data);
  const shownCdn = appliedSpec !== undefined
    ? (liveCdn ?? savedCdn)
    : (savedCdn ?? apiCdn);
  const appliedHasCdn = appliedSpec !== undefined ? liveCdn !== null : apiCdn !== null;
  const cdnPendingNote = appliedSpec !== undefined && !sameCdn(liveCdn, savedCdn)
    ? !liveCdn && savedCdn
      ? 'Saved on this service and not applied yet. Approve and apply the change in the environment to turn caching on.'
      : liveCdn && !savedCdn
        ? 'Turning caching off is saved on this service and waiting for the change to be applied.'
        : 'Updated caching settings are saved on this service and waiting for the change to be applied.'
    : null;
  const clearDisabledReason = disconnected
    ? CDN_CLEAR_DISCONNECTED
    : clearCacheDeniedReason !== undefined
      ? clearCacheDeniedReason
      : cdnClearGate(gate);
  return (
    <Panel className="grid gap-4 p-5" data-testid="load-balancer-domains">
      <div className="flex flex-wrap items-start justify-between gap-3">
        <div className="grid gap-1">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Globe2 className="size-4 text-muted-foreground" aria-hidden="true" />
            Domains on the load balancer
          </h3>
          <p className="text-xs leading-relaxed text-muted-foreground">
            Your own domains for this service, served over HTTPS by the environment&apos;s load balancer. Add or remove them
            under <span className="font-medium text-foreground">Edit configuration</span>.
          </p>
        </div>
        {data && <ConsoleLink href={data.consoleUrl} label="Load balancers" className="h-8 border border-border bg-card px-2.5" />}
      </div>

      {error && <InlineAlert tone="danger" title="Could not read the load balancer">{error}</InlineAlert>}
      {disconnected && (
        <p className="text-xs text-muted-foreground" data-testid="load-balancer-disconnected">
          This project is disconnected from Soldeck, so the load balancer is not read. Reconnect the project to see it.
        </p>
      )}
      {none && !disconnected && <p className="text-xs text-muted-foreground" data-testid="load-balancer-none">This service has no domain.</p>}

      {data && data.waitingForChange.length > 0 && (
        <InlineAlert tone="info" title="Waiting for a change">
          <span data-testid="load-balancer-waiting">
            {data.waitingForChange.join(', ')} {data.waitingForChange.length === 1 ? 'is' : 'are'} saved on this service and not
            created yet. Approve and apply the change in the environment to create {data.waitingForChange.length === 1 ? 'it' : 'them'}.
          </span>
        </InlineAlert>
      )}

      {data?.domainsOnly && (
        <p className="text-xs leading-relaxed text-muted-foreground" data-testid="load-balancer-domains-only">
          This service answers only on these domains. Its <span className="font-mono">run.app</span> address does not answer from the internet.
        </p>
      )}

      {data && data.domains.length > 0 && (
        <>
          <div className="grid gap-1 rounded-xl border border-border bg-muted/40 px-3 py-2.5 text-[13px]" data-testid="load-balancer-dns">
            {data.address ? (
              <>
                <span className="text-muted-foreground">
                  {data.dnsZone
                    ? <>Soldeck keeps the DNS records of these domains in the Cloud DNS zone <span className="font-mono text-foreground">{data.dnsZone}</span>. Each one points at:</>
                    : <>Where the DNS of each domain is hosted, create an <span className="font-medium text-foreground">A</span> record for the domain that points at:</>}
                </span>
                <span className="flex items-center gap-2">
                  <span className="font-mono text-sm text-foreground" data-testid="load-balancer-address">{data.address}</span>
                  <button
                    type="button" onClick={() => void copyAddress(data.address!)}
                    className="inline-flex h-7 items-center gap-1 rounded-lg px-2 text-xs font-medium text-muted-foreground hover:bg-muted hover:text-foreground"
                  >
                    {copied ? <Check className="size-3.5" aria-hidden="true" /> : <Copy className="size-3.5" aria-hidden="true" />}
                    {copied ? 'Copied' : 'Copy address'}
                  </button>
                </span>
              </>
            ) : (
              <span className="text-muted-foreground" data-testid="load-balancer-no-address">
                Google Cloud has no address for this environment&apos;s load balancer. Save the service again to create it.
              </span>
            )}
          </div>
          <ul className="grid gap-2">
            {data.domains.map(item => (
              <li key={item.domain} className="grid gap-1 rounded-xl border border-border px-3 py-2.5" data-testid="load-balancer-domain">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="break-all font-mono text-[13px] text-foreground">{item.domain}</span>
                  <StatusPill tone={STATE_TONE[item.certificate] ?? 'neutral'} data-status-state={item.certificate}>
                    {STATE_LABEL[item.certificate] ?? 'Unknown'}
                  </StatusPill>
                </div>
                {item.detail && <p className="text-xs leading-relaxed text-muted-foreground">{item.detail}</p>}
              </li>
            ))}
          </ul>
          <p className="text-[11px] text-muted-foreground">Read from Google Cloud <RelativeTime value={data.observedAt} />.</p>
        </>
      )}

      {shownFirewall && (
        <ServiceFirewallSummary
          firewall={shownFirewall}
          domainsOnly={domainsOnly}
          pendingNote={firewallPendingNote}
        />
      )}

      {shownCdn && (
        <ServiceCdnSummary
          resourceId={resourceId}
          cdn={shownCdn}
          applied={appliedHasCdn}
          pendingNote={cdnPendingNote}
          clearDisabledReason={clearDisabledReason}
        />
      )}
    </Panel>
  );
}
