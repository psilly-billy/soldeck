'use client';

/**
 * "New resource" button with the kind menu. Used by the workspace header and the Overview.
 * Service opens Deploy, the one way to start a service; the other kinds open their create form.
 */
import Link from 'next/link';
import { ChevronDown, Plus } from 'lucide-react';
import { useProjectAccess } from '@/components/project-access';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { deployHref } from '@/lib/workspace-urls';
import { deployBlockedReason } from './deploy-gates';
import { RESOURCE_KINDS, isManageableKind, type ManageableKind, type ResourceKind } from './model';
import { KindIcon } from './primitives';
import { CREATE_PERMISSION } from './resource-permissions';
import { useWorkspace } from './workspace-context';

export const NEW_RESOURCE_HINT: Record<ManageableKind, string> = {
  service: 'Opens Deploy: from a container image or a GitHub repository',
  job: 'Run-to-completion task, on demand or scheduled',
  database: 'Managed PostgreSQL or MySQL on Cloud SQL',
  secret: 'Versioned value in Secret Manager',
  bucket: 'Object storage on Cloud Storage',
  topic: 'Pub/Sub topic for messages between services and jobs',
  alert: 'Emails you when a service, job or database has a problem',
};

export function NewResourceMenu({ disconnected = false, variant = 'default', size = 'default' }: {
  disconnected?: boolean;
  variant?: 'default' | 'outline';
  size?: 'default' | 'sm';
}) {
  const { target, environment, openForm, locked, lockReason } = useWorkspace();
  const { gate } = useProjectAccess();
  const reason = disconnected ? 'Reconnect this GCP project from Projects to create a resource.' : null;
  if (reason) {
    // Blocked: the trigger stays visible, disabled, with why (no menu opens).
    return (
      <GatedButton type="button" variant={variant} size={size} reason={reason}>
        <Plus aria-hidden="true" />New resource<ChevronDown className="opacity-70" aria-hidden="true" />
      </GatedButton>
    );
  }
  return (
    <DropdownMenu>
      <DropdownMenuTrigger
        render={<Button type="button" variant={variant} size={size} />}
      >
        <Plus aria-hidden="true" />New resource<ChevronDown className="opacity-70" aria-hidden="true" />
      </DropdownMenuTrigger>
      <DropdownMenuContent className="w-72">
        <DropdownMenuLabel>
          {locked ? lockReason : `Create in ${environment.name}`}
        </DropdownMenuLabel>
        {(Object.keys(RESOURCE_KINDS) as ResourceKind[]).filter(isManageableKind).map(kind => {
          // A kind the Google account can't create stays listed, disabled, with the permission it lacks.
          const kindReason = kind === 'service' ? deployBlockedReason({ gate }) : gate(CREATE_PERMISSION[kind]);
          return (
            <DropdownMenuItem key={kind} disabled={Boolean(kindReason)} title={kindReason ?? undefined}
              {...(kind === 'service'
                ? kindReason ? {} : { render: <Link href={deployHref(target.id, environment.id)} /> }
                : { onClick: () => openForm(kind) })}
              className="items-start py-2">
              <KindIcon kind={kind} className="mt-0.5" />
              <span className="min-w-0">
                <span className="block font-medium">{RESOURCE_KINDS[kind].label}</span>
                <span className="block text-xs text-muted-foreground">{kindReason ?? NEW_RESOURCE_HINT[kind]}</span>
              </span>
            </DropdownMenuItem>
          );
        })}
      </DropdownMenuContent>
    </DropdownMenu>
  );
}
