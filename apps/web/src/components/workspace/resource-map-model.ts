import type { ExternalResource, ManagedResource, StructuralChange } from '@soldeck/core';
import { scheduleCadenceText, scheduleTargetSummary } from '../../../../../packages/core/src/external-resources';
import { serviceInvokers } from '../../../../../packages/core/src/managed-resources';
import { serviceCallsArePrivate } from '../../../../../packages/core/src/private-service-calls';
import { topicPublishers, topicPullers, topicPushTargets } from '../../../../../packages/core/src/topics';
import { makeStatus, type ResourceStatus } from '../../lib/status';
import { unifyResources, type ResourceKind, type Tone, type WorkspaceResource } from './model';
import { resourceDisplayStatus } from './resource-status';
import { isSystemResource } from './system-resources';

export type MapScope = 'all' | 'managed' | 'external';

export interface MapNode {
  key: string;
  name: string;
  kind: ResourceKind;
  origin: 'managed' | 'external';
  region: string;
  status: string;
  tone: Tone;
  statusInfo?: ResourceStatus;
  resource?: WorkspaceResource;
  schedule?: string;
  scheduleTimeZone?: string;
  /** A schedule made outside Soldeck: when it runs (as Cloud Scheduler has it) and what it starts. */
  runs?: string | null;
  starts?: string | null;
  /** The Environment a managed resource belongs to; null for one in no Environment. */
  environmentId?: string | null;
}

export interface MapConnection {
  from: string;
  to: string;
  label: string;
  evidence: 'Applied configuration' | 'GCP discovery';
  /** Service-to-service call routed over the environment's private network (Internal target). */
  privateNetwork?: boolean;
}

interface ResourceMapInput {
  managed: readonly ManagedResource[];
  external: readonly ExternalResource[];
  changes: readonly StructuralChange[];
  /** One Environment's managed resources, or `null` for every Environment in the project. */
  environmentId: string | null;
  targetId: string;
  projectId: string;
  region: string;
}

function strings(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string' && item.length > 0) : [];
}

function sameProjectSecret(reference: string, projectId: string): string | undefined {
  const qualified = /^(?:projects\/([^/]+)\/)secrets\/([^/]+)$/.exec(reference);
  if (qualified) return qualified[1] === projectId ? qualified[2] : undefined;
  return /^[\w-]+$/.test(reference) ? reference : undefined;
}

export function buildResourceMap({ managed, external, changes, environmentId, targetId, projectId, region }: ResourceMapInput) {
  const unified = unifyResources(
    managed.filter(resource => (environmentId === null || resource.environmentId === environmentId) &&
      resource.appliedTopology !== null),
    external.filter(resource => resource.cloudTargetId === targetId && resource.projectId === projectId),
    changes,
    region,
  ).filter(row => row.origin === 'external' || row.managed?.appliedTopology || row.provisioned);
  // Soldeck's own resources are listed in their own group, never in the map. Alerts are not drawn as nodes.
  const system = unified.filter(isSystemResource);
  const rows = unified.filter(row => !isSystemResource(row) && row.kind !== 'alert');
  // A schedule made outside Soldeck is listed with the workloads. What it starts is said in its
  // details, not drawn as a line: the lines here run from a workload to the data it uses.
  const nodes: MapNode[] = rows.map(row => {
    const statusInfo = resourceDisplayStatus(row);
    const appliedTimeZone = row.kind === 'job'
      ? (typeof (row.managed?.appliedTopology as { timeZone?: unknown } | null | undefined)?.timeZone === 'string'
          ? (row.managed?.appliedTopology as { timeZone: string }).timeZone
          : typeof row.managed?.appliedSpec?.timeZone === 'string'
            ? row.managed.appliedSpec.timeZone
            : undefined)
      : undefined;
    return {
      key: row.key, name: row.name, kind: row.kind, origin: row.origin, region: row.region,
      status: statusInfo.label, tone: statusInfo.tone, statusInfo, resource: row,
      schedule: row.kind === 'job' ? row.managed?.appliedTopology?.schedule : undefined,
      scheduleTimeZone: appliedTimeZone,
      ...(row.kind === 'schedule' ? {
        runs: scheduleCadenceText(row.external?.metadata), starts: scheduleTargetSummary(row.external?.metadata),
      } : {}),
      environmentId: row.managed?.environmentId ?? null,
    };
  });
  const managedWorkloads = new Map<string, MapNode[]>();
  for (const node of nodes) {
    if (node.origin === 'managed' && (node.kind === 'service' || node.kind === 'job')) {
      const workloadKey = `${node.environmentId ?? ''}/${node.name}`;
      const matches = managedWorkloads.get(workloadKey) ?? [];
      matches.push(node);
      managedWorkloads.set(workloadKey, matches);
    }
  }

  const connections = new Map<string, MapConnection>();
  const connect = (
    from: string,
    to: string,
    label: string,
    evidence: MapConnection['evidence'],
    options?: { privateNetwork?: boolean },
  ) => {
    if (from !== to) {
      connections.set(JSON.stringify([from, to, label]), {
        from,
        to,
        label,
        evidence,
        ...(options?.privateNetwork ? { privateNetwork: true } : {}),
      });
    }
  };
  const externalDatabases = new Map(rows.filter(row => row.kind === 'database' && row.origin === 'external').map(row => [row.id, row]));
  for (const row of rows) {
    const applied = row.managed?.appliedTopology ?? row.managed?.appliedSpec;
    if (row.origin !== 'managed' || !applied) continue;
    if (row.kind === 'service' || row.kind === 'job') {
      for (const id of strings(applied.externalDatabaseIds)) {
        const database = externalDatabases.get(id);
        if (database) connect(row.key, database.key, 'Database binding', 'Applied configuration');
      }
      if (row.kind === 'service') {
        const serviceSpec = row.managed?.appliedSpec ?? applied;
        const callers = serviceInvokers(serviceSpec);
        if (callers.length > 0) {
          const privateNetwork = serviceCallsArePrivate(serviceSpec);
          const envPrefix = `${row.managed?.environmentId ?? ''}/`;
          for (const callerName of callers) {
            for (const workload of managedWorkloads.get(`${envPrefix}${callerName}`) ?? []) {
              if (workload.kind !== 'service') continue;
              connect(
                workload.key,
                row.key,
                privateNetwork ? 'Calls service (private network)' : 'Calls service',
                'Applied configuration',
                privateNetwork ? { privateNetwork: true } : undefined,
              );
            }
          }
        }
      }
      continue;
    }

    if (row.kind === 'topic') {
      const envPrefix = `${row.managed?.environmentId ?? ''}/`;
      for (const name of topicPublishers(applied)) {
        for (const workload of managedWorkloads.get(`${envPrefix}${name}`) ?? []) {
          connect(workload.key, row.key, 'Publishes to topic', 'Applied configuration');
        }
      }
      for (const target of topicPushTargets(applied)) {
        for (const workload of managedWorkloads.get(`${envPrefix}${target.service}`) ?? []) {
          connect(workload.key, row.key, 'Gets topic messages', 'Applied configuration');
        }
      }
      for (const name of topicPullers(applied)) {
        for (const workload of managedWorkloads.get(`${envPrefix}${name}`) ?? []) {
          connect(workload.key, row.key, 'Fetches topic messages', 'Applied configuration');
        }
      }
      continue;
    }

    const label = row.kind === 'database' ? 'Database binding'
      : row.kind === 'bucket' ? 'Object access'
      : applied.hasValue === true || applied.version ? 'Secret reference' : 'Secret access';
    for (const name of strings(applied.boundWorkloads)) {
      for (const workload of managedWorkloads.get(`${row.managed?.environmentId ?? ''}/${name}`) ?? []) {
        connect(workload.key, row.key, label, 'Applied configuration');
      }
    }

    if (row.kind !== 'database' || !Array.isArray(applied.readReplicas)) continue;
    for (const replica of applied.readReplicas) {
      if (!replica || typeof replica.name !== 'string') continue;
      const replicaRegion = typeof replica.region === 'string' ? replica.region : row.region;
      const existing = nodes.find(node => node.kind === 'database' && node.name === replica.name && node.region === replicaRegion);
      const key = existing?.key ?? 'replica:' + row.id + '/' + replica.name;
      if (!existing) {
        // Configured in Soldeck but not (yet) found by discovery: there is no live state to report.
        const replicaStatus = makeStatus('unknown', 'Configured read replica. Its live state has not been checked yet.');
        nodes.push({
          key, name: replica.name, kind: 'database', origin: 'managed', region: replicaRegion,
          status: replicaStatus.label, tone: replicaStatus.tone, statusInfo: replicaStatus,
          environmentId: row.managed?.environmentId ?? null,
        });
      }
      connect(row.key, key, 'Read replica', 'Applied configuration');
    }
  }

  const secretsByName = new Map(nodes.filter(node => node.kind === 'secret').map(node => [node.name, node]));
  const databasesByConnection = new Map(nodes.filter(node => node.kind === 'database').map(node =>
    [`${projectId}:${node.region}:${node.name}`, node]));
  const databasesByName = new Map(nodes.filter(node => node.kind === 'database').map(node => [node.name, node]));
  for (const row of rows) {
    const metadata = row.external?.metadata;
    if (!metadata) continue;
    if (row.kind === 'service' || row.kind === 'job') {
      for (const reference of strings(metadata.secretReferences)) {
        const name = sameProjectSecret(reference, projectId);
        const secret = name && secretsByName.get(name);
        if (secret) connect(row.key, secret.key, 'Secret reference', 'GCP discovery');
      }
      for (const connection of strings(metadata.cloudSqlConnections)) {
        const database = databasesByConnection.get(connection);
        if (database) connect(row.key, database.key, 'Cloud SQL volume', 'GCP discovery');
      }
    }
    if (row.kind === 'database' && typeof metadata.masterInstanceName === 'string') {
      const prefix = projectId + ':';
      const name = metadata.masterInstanceName.startsWith(prefix)
        ? metadata.masterInstanceName.slice(prefix.length) : metadata.masterInstanceName;
      const primary = databasesByName.get(name);
      if (primary) connect(primary.key, row.key, 'Read replica', 'GCP discovery');
    }
  }

  return { nodes, connections: [...connections.values()], system };
}
