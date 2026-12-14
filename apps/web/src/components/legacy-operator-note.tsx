'use client';

/**
 * A one-time, dismissible note for projects connected by an older version of Soldeck: they still have the
 * `soldeck-operator` service account that Soldeck used to act through. Soldeck no longer uses it
 * and never removes it on its own. The note gives the commands to delete it by hand and a
 * "Remove it for me" button that, after a confirmation listing exactly what goes, removes it as
 * the signed-in Google account. Dismissing is remembered per project in this browser.
 *
 * The note also shows when the account is already deleted but Google still lists its old access
 * on the project or on one of Soldeck's buckets, and stays until that is removed too.
 */
import { useEffect, useState } from 'react';
import { ConfirmDialog } from '@/components/confirm-dialog';
import { useProjectAccess } from '@/components/project-access';
import { Sensitive, SensitiveServiceAccount } from '@/components/sensitive';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { errorMessage, fetchJson, sendJson } from '@/lib/api';

interface LegacyRole { role: string; condition?: string; deleted?: boolean }
export interface LegacyOperatorDescription {
  projectId: string;
  email: string;
  exists: boolean;
  projectRoles: LegacyRole[];
  stateBuckets: { name: string; roles: LegacyRole[] }[];
  canActAs?: { member: string; role: string }[];
  removalCommands: string[];
  notes: string[];
}
interface Removal {
  projectRolesRemoved: string[];
  bucketRolesRemoved: { bucket: string; roles: string[] }[];
  deleted: boolean;
}

const DISMISS_PREFIX = 'soldeck-legacy-operator-dismissed:';
/**
 * What removing needs: change the project's access list when the account has roles there, and
 * delete a service account when it still exists. Not storage.buckets.setIamPolicy: it is granted
 * per bucket, so a project-level check cannot see it. Google decides that part when the removal runs.
 */
function removePermissions(description: LegacyOperatorDescription): string[] {
  return [
    ...(description.projectRoles.length > 0 ? ['resourcemanager.projects.setIamPolicy'] : []),
    ...(description.exists ? ['iam.serviceAccounts.delete'] : []),
  ];
}

function dismissed(projectId: string): boolean {
  try {
    return window.localStorage.getItem(DISMISS_PREFIX + projectId) === '1';
  } catch {
    return false;
  }
}

function rememberDismissed(projectId: string) {
  try {
    window.localStorage.setItem(DISMISS_PREFIX + projectId, '1');
  } catch {
    // Shown again next time.
  }
}

export function hasLegacyOperator(description: LegacyOperatorDescription | null): boolean {
  return Boolean(description && (description.exists || description.projectRoles.length > 0 || description.stateBuckets.length > 0));
}

export function LegacyOperatorNote({ cloudTargetId, projectId, project }: {
  cloudTargetId: string;
  projectId: string;
  /** The project's name, for the permission reason. */
  project?: string;
}) {
  const [hidden, setHidden] = useState(true);
  const [description, setDescription] = useState<LegacyOperatorDescription | null>(null);
  const [confirming, setConfirming] = useState(false);
  const [removed, setRemoved] = useState<Removal | null>(null);
  const [copied, setCopied] = useState(false);
  const { gate } = useProjectAccess({ cloudTargetId, project: project ?? projectId });

  useEffect(() => {
    if (dismissed(projectId)) return;
    setHidden(false);
    const controller = new AbortController();
    fetchJson<{ legacyOperator: LegacyOperatorDescription }>(
      `/api/cloud-targets/${encodeURIComponent(cloudTargetId)}/legacy-operator`, { signal: controller.signal })
      .then(body => { if (!controller.signal.aborted) setDescription(body.legacyOperator); })
      // Nothing to say when Soldeck cannot look: the note is optional.
      .catch(() => {});
    return () => controller.abort();
  }, [cloudTargetId, projectId]);

  if (removed) {
    const bindings = removed.projectRolesRemoved.length
      + removed.bucketRolesRemoved.reduce((total, bucket) => total + bucket.roles.length, 0);
    return (
      <div role="status" className="rounded-xl border border-border bg-muted/30 px-3 py-2.5 text-xs leading-relaxed text-foreground"
        data-testid="legacy-operator-removed">
        {removed.deleted
          ? 'The old service account soldeck-operator was removed'
          : 'The old access of soldeck-operator was removed'}
        {bindings > 0 ? ` (${bindings} ${bindings === 1 ? 'role' : 'roles'})` : ''}
        {removed.deleted ? '' : '. The account itself was already gone'}.
      </div>
    );
  }
  if (hidden || !description || !hasLegacyOperator(description)) return null;

  const commands = description.removalCommands.join('\n');
  const reason = gate(removePermissions(description));
  return (
    <section aria-label="Old Soldeck service account" data-testid="legacy-operator-note"
      className="grid gap-2.5 rounded-xl border border-warning/40 bg-warning/5 px-3 py-3 text-xs leading-relaxed text-foreground sm:px-4">
      {description.exists ? (
        <p>
          This project still has the service account <code className="break-all font-mono">soldeck-operator</code> from an older
          version of Soldeck. Soldeck no longer uses it. You can delete it:
        </p>
      ) : (
        <p>
          The service account <code className="break-all font-mono">soldeck-operator</code> from an older version of Soldeck
          was deleted, but Google still lists its old access. It gives nobody access. You can remove it:
        </p>
      )}
      {commands && (
        <pre className="max-h-40 overflow-auto whitespace-pre-wrap break-all rounded bg-muted px-2 py-1.5 font-mono text-[11px]"><code>{commands}</code></pre>
      )}
      {description.notes.map(note => <p key={note} className="text-muted-foreground">{note}</p>)}
      <div className="flex flex-wrap gap-2">
        <GatedButton type="button" size="xs" variant="outline" reason={reason} onClick={() => setConfirming(true)}>
          Remove it for me
        </GatedButton>
        {commands && (
          <Button type="button" size="xs" variant="ghost" onClick={() => {
            void navigator.clipboard?.writeText(commands).then(() => setCopied(true), () => setCopied(false));
          }}>
            {copied ? 'Copied' : 'Copy commands'}
          </Button>
        )}
        <Button type="button" size="xs" variant="ghost" onClick={() => {
          rememberDismissed(projectId);
          setHidden(true);
        }}>
          Dismiss
        </Button>
      </div>
      <ConfirmDialog
        open={confirming}
        onOpenChange={setConfirming}
        title={description.exists ? 'Remove the old service account?' : 'Remove the old access?'}
        description={(
          <>
            Soldeck removes this for <Sensitive value={projectId} what="project ID" kind="project-id" />, as your Google account. Nothing else changes.
          </>
        )}
        confirmLabel="Remove it"
        pendingLabel="Removing…"
        destructive
        onConfirm={async () => {
          const body = await sendJson<{ removal: Removal }>(
            `/api/cloud-targets/${encodeURIComponent(cloudTargetId)}/legacy-operator/remove`, { confirm: true },
          ).catch((failure: unknown) => {
            throw new Error(errorMessage(failure, 'Could not remove the old service account.'));
          });
          setConfirming(false);
          setRemoved(body.removal);
        }}
      >
        <ul className="grid list-disc gap-1 pl-5 text-xs text-foreground" data-testid="legacy-operator-removal-list">
          {description.projectRoles.map(entry => (
            <li key={`project-${entry.role}-${entry.condition ?? ''}-${entry.deleted ? 'deleted' : 'live'}`}>
              Its role <code className="font-mono">{entry.role}</code> on the project
              {entry.condition ? ` (condition: ${entry.condition})` : ''}{entry.deleted ? ' (left from the deleted account)' : ''}
            </li>
          ))}
          {description.stateBuckets.flatMap(bucket => bucket.roles.map(entry => (
            <li key={`bucket-${bucket.name}-${entry.role}-${entry.deleted ? 'deleted' : 'live'}`}>
              Its role <code className="font-mono">{entry.role}</code> on the bucket{' '}
              <code className="break-all font-mono">{bucket.name}</code>{entry.deleted ? ' (left from the deleted account)' : ''}
            </li>
          )))}
          {description.exists && (
            <li>
              The service account <code className="break-all font-mono"><SensitiveServiceAccount email={description.email} /></code> itself
              {description.canActAs && description.canActAs.length > 0
                ? `, and with it the ${description.canActAs.length} grants that let others act as it`
                : ''}
            </li>
          )}
        </ul>
      </ConfirmDialog>
    </section>
  );
}
