'use client';

/**
 * "Soldeck system": resources Soldeck itself needs in a connected project (its state bucket, the
 * GitHub source bucket, its service accounts, anything labelled `soldeck-system`). The server marks
 * them (`system` on external resources, bucket detail, architecture nodes and the IAM view). Deleting,
 * emptying, adopting or revoking one is allowed after an "Are you sure?" from the server; these
 * components only show the "Part of Soldeck" information.
 *
 * They are listed in one group of their own, never as "Existing in GCP" and never among an
 * environment's resources.
 *
 * Resources another Soldeck install manages in the same project (`foreignInstall` on external
 * resources) are set aside the same way, in a read-only group of their own with no links; the
 * server refuses every change to them. Their one action is the "This is mine" claim of an orphan
 * (see claim-resource-sheet.tsx).
 */
import Link from 'next/link';
import { KeyRound, Lock, ShieldCheck } from 'lucide-react';
import {
  CLAIM_UNSUPPORTED_TYPE_REFUSAL, FOREIGN_INSTALL_EXPLANATION, REBUILD_LOCATION_TEXT, FOREIGN_INSTALL_LABEL, type ExternalResource, type ForeignInstallMarker, type SystemResource,
} from '@soldeck/core';
import { cn } from 'cn';
import { SensitiveServiceAccount, useSensitivePreferences } from '@/components/sensitive';
import { projectHref, resourceDetailHrefIfAny } from '@/lib/workspace-urls';
import { ClaimResourceButton, type ClaimOptions } from './claim-resource-sheet';
import { useOptionalIam } from './iam-context';
import { RESOURCE_KINDS, type WorkspaceResource } from './model';
import { InlineAlert, KindIcon, Panel, SectionHeader } from './primitives';

export const SYSTEM_GROUP_TITLE = 'Soldeck system';
export const SYSTEM_GROUP_DESCRIPTION =
  'Resources Soldeck itself needs in this project. Changing or deleting one can break Soldeck, so it asks you to confirm first.';

/** The server's marker on a workspace row, or null. */
export function systemOf(resource: Pick<WorkspaceResource, 'external'> | null | undefined): SystemResource | null {
  return resource?.external?.system ?? null;
}

/** Another Soldeck install's marker on a workspace row, or null. */
export function foreignInstallOf(resource: Pick<WorkspaceResource, 'external'> | null | undefined): ForeignInstallMarker | null {
  return resource?.external?.foreignInstall ?? null;
}

/**
 * Set aside from ordinary lists and the map: Soldeck's own resources and resources another Soldeck
 * install manages. Both are listed in their own read-only groups instead.
 */
export function isSystemResource(resource: Pick<WorkspaceResource, 'external'> | null | undefined): boolean {
  return systemOf(resource) !== null || foreignInstallOf(resource) !== null;
}

/** Splits rows into ordinary resources and the set-aside ones (Soldeck's own, another install's). */
export function splitSystemResources<T extends Pick<WorkspaceResource, 'external'>>(rows: readonly T[]) {
  const ordinary: T[] = [];
  const system: T[] = [];
  for (const row of rows) (isSystemResource(row) ? system : ordinary).push(row);
  return { ordinary, system };
}

/** How many discovered resources in a project another Soldeck install manages. */
export function foreignInstallCount(external: readonly Pick<ExternalResource, 'foreignInstall'>[] | null | undefined): number {
  return (external ?? []).filter(resource => resource.foreignInstall).length;
}

/** Calm project-level notice shown when another Soldeck install manages resources here. */
export function ForeignInstallNotice({ count, className }: { count: number; className?: string }) {
  if (count <= 0) return null;
  return (
    <InlineAlert tone="info" className={className}>
      <span data-foreign-install-notice="">
        Another Soldeck install also manages resources in this project ({count}). They are shown read-only here.
      </span>
    </InlineAlert>
  );
}

/** Badge for a resource another Soldeck install manages. The explanation is the hover text. */
export function ForeignInstallBadge({ className }: { className?: string }) {
  return (
    <span
      title={FOREIGN_INSTALL_EXPLANATION}
      data-foreign-install-badge=""
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-md border border-border bg-muted px-1.5',
        'text-[10px] font-semibold uppercase leading-none tracking-wide text-muted-foreground',
        className,
      )}
    >
      <Lock size={10} strokeWidth={2.2} aria-hidden="true" />
      {FOREIGN_INSTALL_LABEL}
    </span>
  );
}

/** Badge used in place of "Existing in GCP" for a system resource. The reason is the hover text. */
export function SystemBadge({ reason, label, className }: { reason?: string | null; label?: string | null; className?: string }) {
  return (
    <span
      title={reason ?? SYSTEM_GROUP_DESCRIPTION}
      data-system-badge=""
      className={cn(
        'inline-flex h-5 shrink-0 items-center gap-1 rounded-md border border-primary/30 bg-primary/10 px-1.5',
        'text-[10px] font-semibold uppercase leading-none tracking-wide text-primary',
        className,
      )}
    >
      <ShieldCheck size={10} strokeWidth={2.2} aria-hidden="true" />
      {label || SYSTEM_GROUP_TITLE}
    </span>
  );
}

/** Group intro when "This is mine" is offered: consistent with being able to take a service over. */
export const FOREIGN_INSTALL_GROUP_CLAIM_DESCRIPTION =
  'Another Soldeck install made these resources in this project, so Soldeck leaves them alone. If that install is gone for good ' +
  '(for example, its database was lost), rebuild their environments from the records bucket under Records from another install in ' +
  'Settings → Connection: every kind of resource is then managed here again. A Cloud Run service whose environment has no records copy ' +
  'can be taken over alone with "This is mine".';
/** Row text next to "This is mine". */
export const FOREIGN_INSTALL_ROW_CLAIM_EXPLANATION =
  'Soldeck leaves it alone. If the install that made it is gone for good, rebuild its whole environment with ' +
  `${REBUILD_LOCATION_TEXT} when the records bucket has a copy of it; otherwise take this service over with "This is mine".`;

/**
 * Read-only group of resources another Soldeck install manages: no links. With `claim`, each row
 * offers the one action, "This is mine" (disabled with the reason when it cannot be used).
 */
function ForeignInstallGroup({ resources, claim }: { resources: readonly WorkspaceResource[]; claim?: ClaimOptions }) {
  if (!resources.length) return null;
  return (
    <section className="grid gap-2.5" aria-label={FOREIGN_INSTALL_LABEL} data-foreign-install-group="">
      <SectionHeader
        title={FOREIGN_INSTALL_LABEL}
        count={resources.length}
        icon={<Lock size={15} className="text-muted-foreground" aria-hidden="true" />}
        description={claim
          ? FOREIGN_INSTALL_GROUP_CLAIM_DESCRIPTION
          : 'Another Soldeck install manages these resources in this project. They are shown read-only; change them from that install.'}
      />
      <Panel className="overflow-hidden">
        <ul className="divide-y divide-border">
          {resources.map(resource => (
            <li key={resource.key} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 sm:px-5" data-foreign-install-row="">
              <KindIcon kind={resource.kind} className="shrink-0 text-muted-foreground" />
              <span className="min-w-0 truncate font-mono text-[13px] font-medium text-foreground">{resource.name}</span>
              <span className="text-xs text-muted-foreground">{RESOURCE_KINDS[resource.kind].label}</span>
              <ForeignInstallBadge />
              {claim && resource.kind === 'service' && <ClaimResourceButton resource={resource} options={claim} />}
              <p className="basis-full text-xs leading-relaxed text-muted-foreground">
                {!claim ? FOREIGN_INSTALL_EXPLANATION
                  : resource.kind === 'service' ? FOREIGN_INSTALL_ROW_CLAIM_EXPLANATION : CLAIM_UNSUPPORTED_TYPE_REFUSAL}
              </p>
            </li>
          ))}
        </ul>
      </Panel>
    </section>
  );
}

/**
 * Quiet groups for set-aside rows: Soldeck's own resources (with no actions) and, separately,
 * resources another Soldeck install manages (read-only, no links).
 */
export function SystemResourcesGroup({ resources: setAside, environmentId, className, claim }: {
  resources: readonly WorkspaceResource[];
  environmentId?: string | null;
  className?: string;
  /** Offers "This is mine" on another install's rows. Omitted: the group has no actions. */
  claim?: ClaimOptions;
}) {
  // Soldeck's own service accounts come from the access view, when one is loaded on this page.
  const iam = useOptionalIam()?.iam ?? null;
  const { hideSensitive } = useSensitivePreferences();
  const accounts = iam?.systemServiceAccounts ?? [];
  const foreign = setAside.filter(resource => foreignInstallOf(resource) && !systemOf(resource));
  const resources = setAside.filter(resource => !foreign.includes(resource));
  if (!resources.length && !accounts.length) {
    return foreign.length ? <div className={className}><ForeignInstallGroup resources={foreign} claim={claim} /></div> : null;
  }
  const systemGroup = (
    <section className={cn('grid gap-2.5', !foreign.length && className)} aria-label={SYSTEM_GROUP_TITLE} data-system-group="">
      <SectionHeader
        title={SYSTEM_GROUP_TITLE}
        count={resources.length + accounts.length}
        icon={<ShieldCheck size={15} className="text-muted-foreground" aria-hidden="true" />}
        description={SYSTEM_GROUP_DESCRIPTION}
      />
      <Panel className="overflow-hidden">
        <ul className="divide-y divide-border">
          {resources.map(resource => {
            const system = systemOf(resource);
            const href = resourceDetailHrefIfAny(resource, { environmentId: environmentId ?? undefined });
            return (
              <li key={resource.key} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 sm:px-5">
                <KindIcon kind={resource.kind} className="shrink-0 text-muted-foreground" />
                {href ? (
                  <Link href={href} className="min-w-0 truncate font-mono text-[13px] font-medium text-foreground hover:underline">
                    {resource.name}
                  </Link>
                ) : (
                  <span className="min-w-0 truncate font-mono text-[13px] font-medium text-foreground">{resource.name}</span>
                )}
                <span className="text-xs text-muted-foreground">{RESOURCE_KINDS[resource.kind].label}</span>
                <SystemBadge reason={system?.reason} label={system?.label} />
                {system?.reason && <p className="basis-full text-xs leading-relaxed text-muted-foreground">{system.reason}</p>}
              </li>
            );
          })}
          {iam && accounts.map(account => (
            <li key={account.email} className="flex min-w-0 flex-wrap items-center gap-x-3 gap-y-1 px-4 py-3 sm:px-5" data-system-account="">
              <KeyRound size={15} className="shrink-0 text-muted-foreground" aria-hidden="true" />
              <Link
                href={projectHref(iam.cloudTargetId, { tab: 'access', env: environmentId ?? undefined })}
                aria-label={hideSensitive ? 'Open service account in Access & setup' : undefined}
                className="min-w-0 break-all font-mono text-[13px] font-medium text-foreground hover:underline"
              >
                <SensitiveServiceAccount email={account.email} interactive={false} />
              </Link>
              <span className="text-xs text-muted-foreground">Service account</span>
              <SystemBadge reason={account.reason} />
              <p className="basis-full text-xs leading-relaxed text-muted-foreground">{account.reason}</p>
            </li>
          ))}
        </ul>
      </Panel>
    </section>
  );
  if (!foreign.length) return systemGroup;
  return (
    <div className={cn('grid gap-6', className)}>
      {systemGroup}
      <ForeignInstallGroup resources={foreign} claim={claim} />
    </div>
  );
}
