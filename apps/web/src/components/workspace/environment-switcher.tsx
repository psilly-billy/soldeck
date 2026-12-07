'use client';

import { useState } from 'react';
import Link from 'next/link';
import { useRouter } from 'next/navigation';
import { Menu as MenuPrimitive } from '@base-ui/react/menu';
import { Check, ChevronDown, Layers, Plus, ShieldCheck } from 'lucide-react';
import { cn } from 'cn';
import type { ProjectEnvironment } from '@soldeck/core';
import { Sensitive } from '@/components/sensitive';
import {
  DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuLabel, DropdownMenuSeparator, DropdownMenuTrigger,
} from '@/components/ui/dropdown-menu';
import { isEnvironmentTab, workspaceHref, type WorkspaceScope } from '@/lib/workspace-urls';
import { NewEnvironmentDialog } from './new-environment-dialog';
import { useWorkspace } from './workspace-context';

/** Same look as `DropdownMenuItem`, for menu entries that are real links. */
const LINK_ITEM_CLASS = 'flex cursor-default items-center gap-2.5 rounded-xl px-2.5 py-1.5 text-[13px] text-popover-foreground no-underline outline-none select-none data-highlighted:bg-muted data-highlighted:text-foreground [&_svg]:pointer-events-none [&_svg]:shrink-0';

export function ProtectedBadge({ className }: { className?: string }) {
  return (
    <span
      title="Protected environment: changes to GCP resources wait for typed confirmation."
      className={cn(
        'inline-flex h-[20px] shrink-0 items-center gap-1 rounded-full border border-warning/30 bg-warning/10 px-1.5 text-[11px] font-medium text-warning',
        className,
      )}
    >
      <ShieldCheck size={11} aria-hidden="true" className="text-warning" />Protected
    </span>
  );
}

/**
 * Muted suffix for environments whose names repeat within the project. They can only repeat
 * across internal groupings, so the grouping name (or a short id) tells them apart.
 */
export function environmentSuffixes(environments: readonly ProjectEnvironment[]): Map<string, string> {
  const counts = new Map<string, number>();
  for (const env of environments) counts.set(env.name, (counts.get(env.name) ?? 0) + 1);
  const suffixes = new Map<string, string>();
  for (const env of environments) {
    if ((counts.get(env.name) ?? 0) < 2) continue;
    const sameGroupName = environments.filter(other => other.name === env.name && other.applicationName === env.applicationName);
    suffixes.set(env.id, env.applicationName && sameGroupName.length === 1 ? env.applicationName : env.id.slice(0, 8));
  }
  return suffixes;
}

/**
 * Environment switcher control used on both levels:
 * - On an environment workspace (`scope="environment"`): `{project} / [environment ▾]`, keeping the current tab.
 * - On the project area (`scope="project"`): `"Open environment ▾"`, navigating to that environment's workspace.
 */
export function EnvironmentSwitcher({
  disconnected,
  scope: explicitScope,
}: {
  disconnected: boolean;
  scope?: WorkspaceScope;
}) {
  const {
    target, environment, environments: listed, tab, scope: contextScope, contextEnvParam,
  } = useWorkspace();
  const scope = explicitScope ?? contextScope ?? 'environment';
  const isProjectScope = scope === 'project';
  const environments = listed?.length ? listed : [{ ...environment, applicationName: '', isDefault: true }];
  const [creating, setCreating] = useState(false);
  // The dialog needs the app router, so it mounts on first use only.
  const [dialogMounted, setDialogMounted] = useState(false);
  const suffixes = environmentSuffixes(environments);
  // Creating an environment only changes Soldeck's records: never gated on a Google permission.
  const createReason = disconnected ? 'Reconnect this GCP project from Projects to create an environment.' : null;
  const canCreate = !createReason;
  const currentSuffix = suffixes.get(environment.id);
  const keepTab = !isProjectScope && isEnvironmentTab(tab) ? tab : undefined;

  return (
    <>
      <DropdownMenu>
        <DropdownMenuTrigger
          aria-label={isProjectScope ? 'Open environment' : `Environment ${environment.name}. Switch environment`}
          className={cn(
            'inline-flex min-w-0 max-w-full items-center gap-1.5 rounded-lg border border-border bg-card shadow-xs transition-colors hover:bg-muted/60 focus-visible:outline-2 focus-visible:outline-offset-2 focus-visible:outline-ring data-popup-open:bg-muted/60',
            isProjectScope ? 'h-9 px-3 text-[13px] font-medium text-foreground' : 'h-8 px-2.5 text-[15px] font-medium',
          )}
        >
          {isProjectScope ? (
            <>
              <Layers size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
              <span className="truncate">Open environment</span>
              <ChevronDown size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            </>
          ) : (
            <>
              <span className="min-w-0 truncate font-mono">{environment.name}</span>
              {currentSuffix && <span className="truncate font-mono text-xs font-normal text-muted-foreground">{currentSuffix}</span>}
              {environment.protectionTier === 'protected' && <ProtectedBadge />}
              <ChevronDown size={14} className="shrink-0 text-muted-foreground" aria-hidden="true" />
            </>
          )}
        </DropdownMenuTrigger>
        <DropdownMenuContent align={isProjectScope ? 'end' : 'start'} className="w-72">
          <DropdownMenuLabel>
            Environments in <Sensitive value={target.projectId} what="project ID" kind="project-id" interactive={false} />
          </DropdownMenuLabel>
          {environments.map(env => {
            const current = !isProjectScope && env.id === environment.id;
            const visited = isProjectScope && contextEnvParam === env.id;
            const suffix = suffixes.get(env.id);
            const href = keepTab
              ? workspaceHref(target.id, env.id, { tab: keepTab })
              : workspaceHref(target.id, env.id);
            return (
              <MenuPrimitive.LinkItem
                key={env.id}
                closeOnClick
                aria-current={current ? 'page' : undefined}
                className={LINK_ITEM_CLASS}
                render={<Link href={href} />}
              >
                {!isProjectScope && (
                  <Check size={14} aria-hidden="true" className={cn('shrink-0', current ? 'text-foreground' : 'invisible')} />
                )}
                <span className="flex min-w-0 flex-1 items-center gap-1.5">
                  <span className="min-w-0 truncate font-mono">{env.name}</span>
                  {suffix && <span className="truncate font-mono text-[11px] text-muted-foreground">{suffix}</span>}
                </span>
                {visited && <span className="shrink-0 text-[11px] text-muted-foreground">Recent</span>}
                {env.isDefault && <span className="shrink-0 text-[11px] text-muted-foreground">Default</span>}
                {env.protectionTier === 'protected' && <ProtectedBadge />}
              </MenuPrimitive.LinkItem>
            );
          })}
          <DropdownMenuSeparator />
          {canCreate ? (
            <DropdownMenuItem onClick={() => { setDialogMounted(true); setCreating(true); }}>
              <Plus aria-hidden="true" />New environment
            </DropdownMenuItem>
          ) : (
            // Blocked: stays in the menu, disabled, with the reason as visible text (a disabled item gets no hover).
            <DropdownMenuItem disabled data-gated="true" title={createReason ?? undefined} className="items-start">
              <Plus aria-hidden="true" className="mt-0.5" />
              <span className="grid gap-0.5">
                <span>New environment</span>
                <span className="text-[11px] leading-snug text-muted-foreground">{createReason}</span>
              </span>
            </DropdownMenuItem>
          )}
        </DropdownMenuContent>
      </DropdownMenu>
      {canCreate && dialogMounted && (
        <NewEnvironmentLauncher
          open={creating}
          onOpenChange={setCreating}
          targetId={target.id}
          projectId={target.projectId}
          tab={keepTab}
        />
      )}
    </>
  );
}

function NewEnvironmentLauncher({ tab, ...props }: Omit<Parameters<typeof NewEnvironmentDialog>[0], 'onCreated'> & { tab?: string }) {
  const router = useRouter();
  return (
    <NewEnvironmentDialog
      {...props}
      onCreated={created => router.push(tab ? workspaceHref(props.targetId, created.id, { tab }) : workspaceHref(props.targetId, created.id))}
    />
  );
}
