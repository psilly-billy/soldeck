'use client';

/**
 * The service form's "Domains" fields: the domains the environment's HTTPS load balancer serves for
 * this service, and the Cloud DNS zone their records go in (optional).
 *
 * Nothing here talks to Google. The domains are part of the service's settings, so they are created
 * by the usual change: previewed, approved and applied like any other setting. Once applied, the
 * service page shows the address to point each domain at and how far its certificate is
 * (load-balancer-domains.tsx).
 */
import type { ReactNode } from 'react';
import { cn } from 'cn';
import { Input } from '@/components/ui/input';
import { Textarea } from '@/components/ui/textarea';
import { Field } from '@/components/workspace/primitives';
import { MAX_SERVICE_DOMAINS } from '../../../../../packages/core/src/managed-resources';
import { LOAD_BALANCER_PERMISSION } from '../../../../../packages/core/src/gcp-permissions';
import { aboutUsd } from '../../../../../packages/core/src/cost-estimate';
import { GLOBAL_PRICES, HOURS_PER_MONTH } from '../../../../../packages/core/src/gcp-prices';

/** What the load balancer costs a month, in words: "about $18 a month". */
export const LOAD_BALANCER_MONTHLY = `${aboutUsd(GLOBAL_PRICES.loadBalancerFirstRulesHour * HOURS_PER_MONTH)} a month`;

/** Why the signed-in Google account cannot give a service a domain, or null. `gate` is `useProjectAccess().gate`. */
export function domainsGate(gate: (permission: string) => string | null): string | null {
  return gate(LOAD_BALANCER_PERMISSION);
}

export function ServiceDomainFields({ domains, domainsOnly, dnsZone, internal, hadDomains, hasInvokers, hasOwnAddress, deniedReason, disabled, onDomains, onDomainsOnly, onDnsZone }: {
  /** The domains as typed, one per line. */
  domains: string;
  /** Answer only through these domains; the run.app address stops answering from the internet. */
  domainsOnly: boolean;
  dnsZone: string;
  /** The service is Internal: the load balancer could not reach it. */
  internal: boolean;
  /** The service already has a domain: taking one away must stay possible without the permission to add one. */
  hadDomains: boolean;
  /** Other services are chosen under "Services that may call it", which rely on the run.app address. */
  hasInvokers: boolean;
  /** A Blueprint gave the service its own run.app address in a variable, which it hands to the outside world. */
  hasOwnAddress: boolean;
  /** Why the account may not create a load balancer (`domainsGate`), or null. */
  deniedReason: string | null;
  disabled?: boolean;
  onDomains: (value: string) => void;
  onDomainsOnly: (value: boolean) => void;
  onDnsZone: (value: string) => void;
}) {
  if (internal) {
    return (
      <p className="text-xs leading-relaxed text-muted-foreground sm:col-span-2" data-testid="domains-internal">
        An Internal service cannot have a domain: it accepts requests only from the project&apos;s network, so a load balancer could
        not reach it. Choose Authenticated or Public to give it a domain.
      </p>
    );
  }
  const hasDomains = domains.split(/[\s,]+/).some(part => part.trim() !== '');
  // Disable, never hide: without the permission the field shows the exact sentence. A service that
  // has domains keeps the field usable, so one can still be removed.
  const blocked = deniedReason !== null && !hadDomains;
  // Disable, never hide: explain why "Only answer on these domains" cannot be turned on. When it is
  // already ticked and the user picks a caller, keep it untickable so they can resolve the conflict.
  const domainsOnlyReason = hasOwnAddress
    ? 'This service cannot use this, because it gives out its own run.app address (its Blueprint set that up).'
    : hasInvokers
    ? 'A service that other services may call cannot use this, because those callers use its run.app address.'
    : !hasDomains
      ? 'Enter at least one domain above to turn this on.'
      : null;
  const domainsOnlyBlocked = !hasDomains || ((hasInvokers || hasOwnAddress) && !domainsOnly);
  let hint: ReactNode = <>
    One per line, at most {MAX_SERVICE_DOMAINS}, for example <span className="font-mono">www.example.com</span>. The first domain in
    an environment creates one HTTPS load balancer for it, which costs {LOAD_BALANCER_MONTHLY} for the whole project however many
    domains use it. Each domain gets a certificate from Google once its DNS points at the load balancer.
  </>;
  if (blocked) hint = <span data-testid="domains-denied">{deniedReason}</span>;
  return (
    <>
      <Field label="Domains" optional className="sm:col-span-2" hint={hint}>
        <Textarea
          rows={2} value={domains} spellCheck={false} autoCapitalize="none" autoCorrect="off"
          placeholder="www.example.com" className="font-mono text-[13px]"
          disabled={disabled || blocked} data-testid="service-domains"
          onChange={event => onDomains(event.target.value)}
        />
      </Field>
      <label className={cn(
        'flex items-start gap-2.5 rounded-md border border-border/80 bg-muted/20 px-3 py-2.5 text-sm transition-colors sm:col-span-2',
        disabled || domainsOnlyBlocked ? 'cursor-not-allowed opacity-60' : 'cursor-pointer hover:bg-muted/40',
      )}>
        <input
          type="checkbox"
          className="mt-0.5 size-4 shrink-0 accent-primary"
          checked={domainsOnly}
          disabled={disabled || domainsOnlyBlocked}
          data-testid="service-domains-only"
          onChange={event => onDomainsOnly(event.target.checked)}
        />
        <span className="grid gap-1">
          <span className="font-medium leading-snug text-foreground">Only answer on these domains</span>
          <span className="text-xs leading-relaxed text-muted-foreground">
            The service&apos;s <span className="font-mono">run.app</span> address then stops answering from the internet, and a
            service that other services may call cannot use this.
          </span>
          {domainsOnlyReason && (
            <span className="text-xs leading-relaxed text-muted-foreground" data-testid="domains-only-reason">
              {domainsOnlyReason}
            </span>
          )}
        </span>
      </label>
      {hasDomains && (
        <Field
          label="Cloud DNS zone for these domains" optional className="sm:col-span-2"
          hint={<>
            The name of a Cloud DNS zone in this project that holds these domains (the zone&apos;s name, not the domain). Soldeck then
            creates each domain&apos;s address record in it. Leave it empty when the DNS is hosted elsewhere: the service page shows
            the record to create there.
          </>}
        >
          <Input
            value={dnsZone} spellCheck={false} autoCapitalize="none" autoCorrect="off" placeholder="example-com"
            className="font-mono text-[13px]" disabled={disabled} data-testid="service-dns-zone"
            onChange={event => onDnsZone(event.target.value)}
          />
        </Field>
      )}
    </>
  );
}
