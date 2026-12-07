import { describe, expect, it } from 'vitest';
import type { ExternalResource, ManagedResource, StructuralChange } from '../packages/core/src/index';
import { buildResourceMap } from '../apps/web/src/components/workspace/resource-map-model';

const now = '2026-11-30T10:00:00Z';
const target = { cloudTargetId: 'target', projectId: 'project' };
const environmentId = 'env';
const region = 'europe-west1';

function managed(id: string, kind: ManagedResource['resourceType'], appliedTopology: ManagedResource['appliedTopology'], options?: Partial<ManagedResource>): ManagedResource {
  return {
    id, name: id, organizationId: 'org', environmentId, resourceType: kind,
    computeDriver: null, status: 'healthy', spec: {}, appliedTopology, consoleUrl: null,
    createdAt: now, updatedAt: now, ...options,
  };
}

function external(id: string, kind: ExternalResource['resourceType'], metadata: Record<string, unknown> = {}, options?: Partial<ExternalResource>): ExternalResource {
  return {
    id, nativeName: id, resourceType: kind, metadata, ...target, organizationId: 'org', cloudTargetDisplayName: 'Project',
    ownership: 'external', region, status: 'ready', consoleUrl: 'https://console.cloud.google.com/', lastSyncedAt: now, ...options,
  };
}

function map(managed: ManagedResource[], external: ExternalResource[] = [], changes: StructuralChange[] = []) {
  return buildResourceMap({ managed, external, changes, environmentId, targetId: target.cloudTargetId, projectId: target.projectId, region });
}

describe('project resource map', () => {
  it('links applied bindings and leaves desired, missing, and out-of-environment workloads out', () => {
    const graph = map([
      managed('web', 'service', { externalDatabaseIds: ['outside-sql', 'off-project'] }),
      managed('worker', 'job', { schedule: '0 9 * * *' }),
      managed('other-env', 'job', {}, { environmentId: 'other' }),
      managed('data', 'database', { boundWorkloads: ['web', 'web', 'missing', 'other-env'] }, {
        status: 'pending', spec: { boundWorkloads: ['worker'] },
      }),
      managed('uploads', 'bucket', { boundWorkloads: ['web'] }),
      managed('token', 'secret', { boundWorkloads: ['worker'], hasValue: false }),
      managed('jwt', 'secret', { boundWorkloads: ['web'], hasValue: true }),
    ], [external('outside-sql', 'database'), external('off-project', 'database', {}, { projectId: 'wrong' })]);

    expect(graph.nodes.map(node => node.key)).not.toContain('managed:other-env');
    expect(graph.nodes.find(node => node.key === 'managed:worker')?.schedule).toBe('0 9 * * *');
    expect(graph.connections).toHaveLength(5);
    expect(graph.connections).toEqual(expect.arrayContaining([
      { from: 'managed:web', to: 'managed:data', label: 'Database binding', evidence: 'Applied configuration' },
      { from: 'managed:web', to: 'external:outside-sql', label: 'Database binding', evidence: 'Applied configuration' },
      { from: 'managed:web', to: 'managed:uploads', label: 'Object access', evidence: 'Applied configuration' },
      { from: 'managed:worker', to: 'managed:token', label: 'Secret access', evidence: 'Applied configuration' },
      { from: 'managed:web', to: 'managed:jwt', label: 'Secret reference', evidence: 'Applied configuration' },
    ]));
  });

  it('excludes resources with no applied configuration and preserves independently discovered matches', () => {
    const appliedEarlier: StructuralChange = {
      id: 'change', organizationId: 'org', environmentId, resourceId: 'pending', action: 'plan_apply',
      status: 'succeeded', confirmedAt: now, createdAt: now, completedAt: now, diffSummary: null, planOutput: null, errorMessage: null,
    };
    const graph = map([
      managed('pending', 'service', null, { status: 'failed' }),
      managed('real', 'service', {}),
    ], [external('pending', 'service'), external('real', 'service')], [appliedEarlier]);

    expect(graph.nodes.map(node => node.key)).toEqual(['external:pending', 'managed:real']);
    expect(graph.connections).toEqual([]);
  });

  it('resolves discovered references only in the current project and across exact regional identities', () => {
    const graph = map([managed('token', 'secret', {})], [
      external('app', 'service', {
        secretReferences: ['projects/project/secrets/token', 'projects/wrong/secrets/api-key', 'projects/project/secrets/token'],
        cloudSqlConnections: ['project:europe-west1:orders', 'project:us-central1:orders', 'wrong:europe-west1:analytics'],
      }),
      external('api-key', 'secret'),
      external('orders', 'database'),
      external('analytics', 'database'),
      external('legacy', 'job'),
    ]);
    expect(graph.connections).toEqual([
      { from: 'external:app', to: 'managed:token', label: 'Secret reference', evidence: 'GCP discovery' },
      { from: 'external:app', to: 'external:orders', label: 'Cloud SQL volume', evidence: 'GCP discovery' },
    ]);
    expect(graph.nodes.map(node => node.key)).toContain('external:legacy');
  });

  it('links configured and discovered replicas to their primary', () => {
    const graph = map([
      managed('orders', 'database', { readReplicas: [{ name: 'orders-replica', region: 'us-central1' }] }),
    ], [external('analytics', 'database'), external('analytics-replica', 'database', { masterInstanceName: 'project:analytics' })]);
    expect(graph.nodes).toContainEqual(expect.objectContaining({ key: 'replica:orders/orders-replica', region: 'us-central1', status: 'Not checked' }));
    expect(graph.connections).toEqual([
      { from: 'managed:orders', to: 'replica:orders/orders-replica', label: 'Read replica', evidence: 'Applied configuration' },
      { from: 'external:analytics', to: 'external:analytics-replica', label: 'Read replica', evidence: 'GCP discovery' },
    ]);
  });
});
