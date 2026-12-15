'use client';

/**
 * Workspace data for a resource detail page that is not part of the workspace itself (Database,
 * Secret). The page mounts the same `WorkspaceProvider` the workspace uses, in standalone mode, so
 * every operation, confirmation, lock, role check, and toast works exactly as it does there.
 */
import { useEffect, useMemo, useState, type ReactNode } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { ArrowRight, X } from 'lucide-react';
import type {
  AuditLogEntry, CloudTarget, Environment, ExternalResource, ManagedResource, ProjectEnvironment,
} from '@soldeck/core';
import { Button } from '@/components/ui/button';
import { activityFocusItemId, LiveItemCard } from '@/components/workspace/live-activity';
import { unifyResources, type ResourceOrigin, type WorkspaceResource } from '@/components/workspace/model';
import { useWorkspace, WorkspaceProvider } from '@/components/workspace/workspace-context';
import { useReportShownInFull } from '@/components/workspace/shown-in-full';

export interface ResourceWorkspaceProps {
  target: CloudTarget;
  /** The environment whose workspace data backs the page. */
  environment: Environment;
  environments: ProjectEnvironment[];
  initialExternalResources: ExternalResource[];
  initialAuditEntries: AuditLogEntry[];
  /** Where to send the visitor once the resource's removal is accepted. */
  removedHref: string;
  children: ReactNode;
}

/** Mounts `WorkspaceProvider` for a detail page. After a removal it returns to `removedHref`. */
export function ResourceWorkspace({
  target, environment, environments, initialExternalResources, initialAuditEntries, removedHref, children,
}: ResourceWorkspaceProps) {
  const router = useRouter();
  return (
    <WorkspaceProvider
      key={`${environment.id}:${target.id}`}
      target={target}
      environment={environment}
      environments={environments}
      initialExternalResources={initialExternalResources}
      initialAuditEntries={initialAuditEntries}
      standalone
      onResourceRemoved={() => router.push(removedHref)}
    >
      {children}
    </WorkspaceProvider>
  );
}

/** What the server loaded for the resource, used until (or instead of) the provider's own poll. */
export interface DetailResourceSeed {
  origin: ResourceOrigin;
  id: string;
  managed?: ManagedResource | null;
  external?: ExternalResource | null;
}

/**
 * The resource the page shows, kept live by the provider's poll. Until the first poll lands it is
 * built from what the server loaded. Returns `null` once a Managed Resource is gone (removed).
 */
export function useDetailResource(seed: DetailResourceSeed): WorkspaceResource | null {
  const { resources, unassignedResources, managed, external, ready, changes, ownershipChanges, target } = useWorkspace();
  const live = resources.find(item => item.origin === seed.origin && item.id === seed.id)
    ?? unassignedResources?.find(item => item.origin === seed.origin && item.id === seed.id);
  const seeded = useMemo(() => {
    const managedRows = seed.origin === 'managed'
      ? [managed.find(item => item.id === seed.id) ?? (ready ? null : seed.managed)].filter((row): row is ManagedResource => Boolean(row))
      : [];
    // An External Resource can drop out of the merged list (for example while the project is
    // disconnected); the page still shows it from what the server loaded.
    const externalRows = seed.origin === 'external'
      ? [external.find(item => item.id === seed.id) ?? seed.external].filter((row): row is ExternalResource => Boolean(row))
      : [];
    return unifyResources(managedRows, externalRows, changes, target.defaultRegion, ownershipChanges)[0] ?? null;
  }, [changes, external, managed, ownershipChanges, ready, seed.external, seed.id, seed.managed, seed.origin, target.defaultRegion]);
  return live ?? seeded;
}

/**
 * The live activity item an action on this page asked to show (`openActivity({ itemId })`), for
 * example an Operation waiting for typed confirmation. It renders the same `LiveItemCard` (and so
 * the same `ConfirmationForm`) as the workspace Activity tab. `openActivity()` with no item opens
 * the workspace Activity tab. While it shows the item the live bar shows that item as a summary.
 */
export function ResourceActivityFocus({ activityHref }: { activityHref: string }) {
  const { activityFocus, liveItems } = useWorkspace();
  const router = useRouter();
  const [closed, setClosed] = useState<number | null>(null);
  const [collapsed, setCollapsed] = useState<number | null>(null);
  const focusId = activityFocusItemId(activityFocus);
  const nonce = activityFocus?.nonce ?? null;

  useEffect(() => {
    if (nonce !== null && !focusId) router.push(activityHref);
    // Only a new request navigates; `router` and `activityHref` changing must not.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [nonce]);

  const open = nonce !== null && focusId !== null && closed !== nonce;
  const item = open ? liveItems.find(entry => entry.id === focusId) : undefined;
  // While the panel shows the item, the live bar shows it as a summary; once the panel is closed
  // the bar shows it in full again, so the confirmation form never disappears from the page.
  useReportShownInFull(item ? [item.id] : []);

  if (!open) return null;

  return (
    <section aria-label="Activity for this resource" className="overflow-hidden rounded-2xl border border-border bg-card">
      <div className="flex flex-wrap items-center justify-between gap-2 border-b border-border px-5 py-2">
        <h2 className="text-xs font-medium text-muted-foreground">Activity</h2>
        <div className="flex items-center gap-1">
          <Link
            href={activityHref}
            className="inline-flex h-6 items-center gap-1 rounded-lg px-1.5 text-xs font-medium text-muted-foreground transition-colors hover:bg-muted hover:text-foreground"
          >
            View all activity
            <ArrowRight size={12} aria-hidden="true" />
          </Link>
          <Button type="button" variant="ghost" size="icon-xs" aria-label="Close activity" onClick={() => setClosed(nonce)}>
            <X aria-hidden="true" />
          </Button>
        </div>
      </div>
      {item ? (
        <ul>
          <LiveItemCard
            key={`${item.id}/${nonce}`}
            item={item}
            open={collapsed !== nonce}
            onToggle={() => setCollapsed(current => (current === nonce ? null : nonce))}
            focused
          />
        </ul>
      ) : (
        <p role="status" className="px-5 py-3 text-[13px] text-muted-foreground">Loading this activity item…</p>
      )}
    </section>
  );
}
