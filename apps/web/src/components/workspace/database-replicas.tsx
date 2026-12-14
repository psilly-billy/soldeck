'use client';

import { useState } from 'react';
import type { DatabaseReplicaList } from '../../../../../packages/core/src/database-admin';
import { Button } from '@/components/ui/button';
import type { WorkspaceResource } from './model';
import { InlineAlert, StatusBadge, StatusPill } from './primitives';
import { statusFromCloudSqlState } from './resource-status';
import { useWorkspace } from './workspace-context';
import { type InstanceDetails, type QueueOperation, Section, CopyValue } from './database-panel-parts';

export function Replicas({
  resource,
  details,
  data,
  queue,
  busy,
}: {
  resource: WorkspaceResource;
  details: InstanceDetails | null;
  data: DatabaseReplicaList;
  queue: QueueOperation;
  busy: boolean;
}) {
  const { locked, openForm } = useWorkspace();
  const [confirmPromote, setConfirmPromote] = useState(false);
  const isExternalReplica =
    resource.origin === 'external' &&
    details?.instanceType === 'READ_REPLICA_INSTANCE' &&
    Boolean(details.masterInstanceName);

  return (
    <div className="grid gap-4">
      {isExternalReplica && (
        <Section title="Promote external read replica" status={<StatusPill tone="warning">Read-only replica</StatusPill>}>
          <p className="text-xs leading-relaxed text-muted-foreground">
            This External Cloud SQL instance is replicating from <code className="font-mono">{details?.masterInstanceName}</code>.
            Promoting it converts it into a writable standalone primary instance permanently.
          </p>
          {!confirmPromote ? (
            <Button type="button" size="sm" variant="destructive" className="justify-self-start" disabled={busy} onClick={() => setConfirmPromote(true)}>
              Promote replica to standalone
            </Button>
          ) : (
            <div className="grid gap-2">
              <InlineAlert tone="warning">
                Promotion is irreversible and stops replication from <code className="font-mono">{details?.masterInstanceName}</code>. Check replication lag before promoting; workloads are not redirected automatically.
              </InlineAlert>
              <div className="flex flex-wrap gap-2">
                <Button
                  type="button"
                  size="sm"
                  variant="destructive"
                  disabled={busy}
                  onClick={async () => {
                    if (await queue('db_promote_replica')) setConfirmPromote(false);
                  }}
                >
                  Confirm promotion
                </Button>
                <Button type="button" size="sm" variant="outline" onClick={() => setConfirmPromote(false)}>
                  Cancel
                </Button>
              </div>
            </div>
          )}
        </Section>
      )}

      <Section title="Read replicas">
        {data.replicas.length === 0 ? (
          <p className="text-sm text-muted-foreground">No read replicas are attached to this instance.</p>
        ) : (
          <ul className="grid gap-3">
            {data.replicas.map(replica => (
              <li key={replica.name} className="grid gap-2 rounded-md border border-border bg-background p-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="min-w-0">
                    <p className="break-all font-mono text-sm font-medium">{replica.name}</p>
                    <p className="text-xs text-muted-foreground">
                      {replica.region} · {replica.management === 'managed' ? 'Created by Soldeck' : 'Existing in GCP'}
                    </p>
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <StatusPill tone="neutral">Read-only</StatusPill>
                    <StatusBadge status={statusFromCloudSqlState({ state: replica.state, provisioned: true })} />
                  </div>
                </div>
                {replica.connectionName && <CopyValue label="Read-only connection name" value={replica.connectionName} sensitive="connection name" />}
                {replica.directPrivateConnectionUrlTemplate && (
                  <CopyValue label="Read-only Direct Private-VPC URL template" value={replica.directPrivateConnectionUrlTemplate} sensitive="connection URL" />
                )}
                {replica.cloudSqlProxyCommand && (
                  <CopyValue label="Read-only Auth Proxy command" value={replica.cloudSqlProxyCommand} sensitive="Cloud SQL Auth Proxy command" />
                )}
              </li>
            ))}
          </ul>
        )}
        {resource.origin === 'managed' && (
          <div className="flex flex-wrap items-center justify-between gap-2 border-t border-border pt-3">
            <p className="text-xs text-muted-foreground">
              Soldeck creates and removes read replicas of this database with a preview of changes you review first.
            </p>
            <Button
              type="button"
              size="sm"
              variant="outline"
              disabled={locked}
              onClick={() => openForm('database', resource)}
            >
              Configure read replicas
            </Button>
          </div>
        )}
      </Section>
    </div>
  );
}
