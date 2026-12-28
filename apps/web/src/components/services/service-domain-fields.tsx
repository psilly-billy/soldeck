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

export function ServiceDomainFields({ domains, dnsZone, internal, hadDomains, deniedReason, disabled, onDomains, onDnsZone }: {
  /** The domains as typed, one per line. */
  domains: string;
  dnsZone: string;
  /** The service is Internal: the load balancer could not reach it. */
  internal: boolean;
  /** The service already has a domain: taking one away must stay possible without the permission to add one. */
  hadDomains: boolean;
  /** Why the account may not create a load balancer (`domainsGate`), or null. */
  deniedReason: string | null;
  disabled?: boolean;
  onDomains: (value: string) => void;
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
  const filled = domains.trim() !== '';
  // Disable, never hide: without the permission the field shows the exact sentence. A service that
  // has domains keeps the field usable, so one can still be removed.
  const blocked = deniedReason !== null && !hadDomains;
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
      {filled && (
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
