'use client';

import { useId, useMemo, useState } from 'react';
import { ChevronDown, Info, Plus, Users } from 'lucide-react';
import { cn } from 'cn';
import type { CloudTargetIam, IamMutationResult } from '@soldeck/core';
import { useProjectAccess } from '@/components/project-access';
import { Sensitive, SensitiveServiceAccount, useSensitivePreferences } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { AccessMemberDialog, type AccessDialogMode } from './access-member-dialog';
import {
  KIND_LABELS, buildAccessMembers, type AccessMemberRow, type AccessMemberSection,
} from './access-members-model';
import { SET_IAM_POLICY_PERMISSION } from './iam-model';
import { InlineAlert, Panel } from './primitives';
import { SystemBadge } from './system-resources';

const SECTION_TITLES: Record<AccessMemberSection, string> = {
  people: 'People, groups and other members',
  serviceAccounts: 'Service accounts with access',
  google: 'Google-managed service agents',
};

/**
 * People-first view of the project IAM policy: one row per member with a plain-language preset.
 * Anyone whose Google account may change the project's IAM policy can add members, change their
 * preset, or remove them, their own account and Soldeck's service accounts included (the server
 * asks "Are you sure?" where it matters). Raw bindings stay under Advanced.
 */
export function AccessMembers({
  iam,
  disconnected,
  onChanged,
  onEtagConflict,
}: {
  iam: CloudTargetIam;
  disconnected: boolean;
  onChanged: (result: IamMutationResult, summary: string) => void;
  onEtagConflict: () => Promise<boolean>;
}) {
  const [dialog, setDialog] = useState<AccessDialogMode | null>(null);
  const [expanded, setExpanded] = useState<Record<string, boolean>>({});
  const [googleOpen, setGoogleOpen] = useState(false);
  const reasonId = useId();
  const googleListId = useId();
  const policy = iam.policy.data;
  const bindings = useMemo(() => policy?.bindings ?? [], [policy]);
  const { gate } = useProjectAccess();
  const { hideSensitive } = useSensitivePreferences();
  const rows = useMemo(() => buildAccessMembers(bindings, iam.systemServiceAccounts), [bindings, iam.systemServiceAccounts]);
  const readOnlyReason = disconnected
    ? 'This project is disconnected. Reconnect it to change access.'
    : gate(SET_IAM_POLICY_PERMISSION) ?? (!policy?.etag
      ? 'Check access to load the current policy before changing access.'
      : null);

  function renderMemberName(row: AccessMemberRow) {
    if (row.kind === 'public') return row.name;
    if (row.kind === 'serviceAccount' || (row.kind === 'deleted' && row.member.startsWith('deleted:serviceAccount:'))) {
      return <SensitiveServiceAccount email={row.name} />;
    }
    const what = row.kind === 'group'
      ? 'group email'
      : row.kind === 'domain'
        ? 'domain'
        : row.kind === 'federated'
          ? 'external identity'
          : 'email address';
    return <Sensitive value={row.name} what={what} className="break-all" />;
  }

  function renderRow(row: AccessMemberRow) {
    const open = Boolean(expanded[row.member]);
    const rolesId = `${reasonId}-roles-${row.member}`;
    const ariaMember = !hideSensitive || row.kind === 'public' ? row.name : 'this member';
    return (
      <li key={row.member} className="grid gap-2 rounded-lg border border-border bg-muted/20 p-3 text-xs" data-testid="access-member">
        <div className="flex flex-wrap items-center justify-between gap-2">
          <div className="flex min-w-0 flex-wrap items-center gap-2">
            <span className="break-all font-medium text-foreground">{renderMemberName(row)}</span>
            <span className="rounded-md bg-muted px-1.5 py-0.5 text-[11px] text-muted-foreground">{KIND_LABELS[row.kind]}</span>
            <span className="rounded-md border border-border bg-card px-1.5 py-0.5 text-[11px] font-medium text-foreground" data-testid="access-preset">
              {row.presetLabel}
            </span>
            {row.system && <SystemBadge reason={row.caution} />}
            {row.caution && (
              <span className="inline-flex items-center gap-1 text-[11px] text-muted-foreground" data-testid="access-caution">
                <Info className="size-3" aria-hidden="true" />
                {row.caution}
              </span>
            )}
          </div>
          <div className="flex flex-wrap items-center gap-1.5">
            <Button
              type="button" size="xs" variant="ghost" aria-expanded={open} aria-controls={rolesId}
              aria-label={`${open ? 'Hide' : 'Show'} roles for ${ariaMember}`}
              onClick={() => setExpanded(current => ({ ...current, [row.member]: !open }))}
            >
              <ChevronDown className={cn('size-3 transition-transform', open && 'rotate-180')} aria-hidden="true" />
              Roles
            </Button>
            {/* Disabled only for a missing GCP permission or a disconnected project. A deleted account can only be removed. */}
            {!row.removeOnly && (
              <GatedButton
                type="button" size="xs" variant="outline" reason={readOnlyReason}
                aria-label={`Change access for ${ariaMember}`}
                onClick={() => setDialog({ mode: 'change', row })}
              >
                Change access
              </GatedButton>
            )}
            <GatedButton
              type="button" size="xs" variant="ghost" reason={readOnlyReason}
              aria-label={`Remove ${ariaMember}`}
              onClick={() => setDialog({ mode: 'remove', row })}
            >
              Remove
            </GatedButton>
          </div>
        </div>
        {open && (
          <div id={rolesId} className="grid gap-1">
            {row.roles.length > 0 ? (
              <ul className="flex flex-wrap gap-1" aria-label={`Roles for ${ariaMember}`}>
                {row.roles.filter(role => !row.extraRoles.includes(role)).map(role => (
                  <li key={role} className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground">{role}</li>
                ))}
              </ul>
            ) : <p className="text-muted-foreground">No unconditional roles.</p>}
            {row.extraRoles.length > 0 && (
              <div className="grid gap-1" data-testid="access-extra-roles">
                <p className="text-muted-foreground">
                  Extra roles beyond {row.presetLabel}. Changing access keeps them; change them under Advanced.
                </p>
                <ul className="flex flex-wrap gap-1" aria-label={`Extra roles for ${ariaMember}`}>
                  {row.extraRoles.map(role => (
                    <li key={role} className="rounded border border-dashed border-border bg-card px-1.5 py-0.5 font-mono text-[11px] text-foreground">{role}</li>
                  ))}
                </ul>
              </div>
            )}
            {row.conditionalRoles.length > 0 && (
              <ul className="flex flex-wrap gap-1" aria-label={`Conditional roles for ${ariaMember}`}>
                {row.conditionalRoles.map(item => (
                  <li key={`${item.role}-${item.title}`} className="rounded bg-card px-1.5 py-0.5 font-mono text-[11px] text-muted-foreground">
                    {item.role} (condition: {item.title})
                  </li>
                ))}
              </ul>
            )}
          </div>
        )}
      </li>
    );
  }

  const sections = (['people', 'serviceAccounts'] as const).map(section => ({
    section, rows: rows.filter(row => row.section === section),
  }));
  const googleRows = rows.filter(row => row.section === 'google');

  return (
    <Panel className="grid gap-4 p-5" role="region" aria-label="Members">
      <div className="flex flex-wrap items-start justify-between gap-2">
        <div className="grid gap-0.5">
          <h3 className="flex items-center gap-2 text-sm font-semibold text-foreground">
            <Users className="size-4 text-muted-foreground" aria-hidden="true" />
            Members
          </h3>
          <p className="text-xs text-muted-foreground">Who has access to this Google Cloud project, and how much. Changes go straight to Google Cloud IAM.</p>
        </div>
        <div className="grid justify-items-end gap-1">
          <GatedButton
            type="button" size="sm" reason={readOnlyReason}
            onClick={() => setDialog({ mode: 'add' })}
          >
            <Plus className="size-3.5" aria-hidden="true" />
            Add member
          </GatedButton>
        </div>
      </div>
      {readOnlyReason && <p id={reasonId} className="text-xs text-muted-foreground">{readOnlyReason}</p>}

      {!policy ? (
        iam.policy.error ? (
          <InlineAlert tone="warning" title={iam.policy.error.message}>
            Listing members needs <code className="font-mono">resourcemanager.projects.getIamPolicy</code> for your Google account.
          </InlineAlert>
        ) : (
          <p className="text-xs text-muted-foreground">Members appear after the first access check.</p>
        )
      ) : (
        <div className="grid gap-4">
          {sections.map(({ section, rows: items }) => items.length > 0 && (
            <section key={section} className="grid gap-2" aria-label={SECTION_TITLES[section]}>
              <h4 className="text-xs font-semibold text-muted-foreground">{SECTION_TITLES[section]} ({items.length})</h4>
              <ul className="grid gap-2">{items.map(renderRow)}</ul>
            </section>
          ))}
          {googleRows.length > 0 && (
            <section className="grid gap-2" aria-label={SECTION_TITLES.google}>
              <button
                type="button" aria-expanded={googleOpen} aria-controls={googleListId}
                onClick={() => setGoogleOpen(open => !open)}
                className="flex w-fit items-center gap-1.5 text-xs font-semibold text-muted-foreground hover:text-foreground"
              >
                <ChevronDown className={cn('size-3.5 transition-transform', googleOpen && 'rotate-180')} aria-hidden="true" />
                {SECTION_TITLES.google} ({googleRows.length})
              </button>
              {googleOpen && (
                <div id={googleListId} className="grid gap-2">
                  <p className="text-xs text-muted-foreground">Google Cloud creates and manages these accounts. Removing their access can break the services that use them.</p>
                  <ul className="grid gap-2">{googleRows.map(renderRow)}</ul>
                </div>
              )}
            </section>
          )}
        </div>
      )}

      <AccessMemberDialog
        state={dialog}
        onClose={() => setDialog(null)}
        targetId={iam.cloudTargetId}
        bindings={bindings}
        etag={policy?.etag ?? ''}
        systemAccounts={iam.systemServiceAccounts}
        onSuccess={onChanged}
        onEtagConflict={onEtagConflict}
      />
    </Panel>
  );
}
