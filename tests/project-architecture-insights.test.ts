import { describe, expect, it } from 'vitest';
import type { ProjectArchitecture } from '../packages/core/src/project-architecture';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';
import { buildVisualTopology } from '../apps/web/src/components/workspace/project-architecture-visual-model';
import {
  buildArchitectureInsights,
  projectMatchesToVisualItems,
  resolveDetailRoute,
  traceDirectConnections,
} from '../apps/web/src/components/workspace/project-architecture-insights';

const sampleArch: ProjectArchitecture = {
  projectId: 'example-project',
  discoveredAt: '2026-12-02T12:00:00.000Z',
  coverage: [
    { source: 'run.locations', status: 'complete', count: 1 },
    { source: 'run.services', status: 'complete', count: 3 },
    { source: 'sql.instances', status: 'complete', count: 2 },
    { source: 'storage.buckets', status: 'partial', count: 1 },
    { source: 'dns.managedZones', status: 'denied', count: 0 },
  ],
  nodes: [
    {
      id: 'run/public-api', kind: 'cloud-run', name: 'public-api', region: 'us-central1',
      details: { ingress: 'INGRESS_TRAFFIC_ALL' },
    },
    {
      id: 'run/internal-api', kind: 'cloud-run', name: 'internal-api', region: 'us-central1',
      details: { ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY' },
    },
    {
      id: 'run/ilb-api', kind: 'cloud-run', name: 'ilb-api', region: 'us-central1',
      details: { ingress: 'INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER' },
    },
    {
      id: 'sql/stopped-db', kind: 'cloud-sql', name: 'stopped-db', region: 'us-central1',
      details: { state: 'RUNNABLE', activationPolicy: 'NEVER' },
    },
    {
      id: 'sql/running-db', kind: 'cloud-sql', name: 'running-db', region: 'us-central1',
      details: { state: 'RUNNABLE', activationPolicy: 'ALWAYS' },
    },
    {
      id: 'bucket/media', kind: 'bucket', name: 'media-bucket',
    },
    {
      id: 'nat/egress', kind: 'nat', name: 'cloud-nat', region: 'us-central1',
    },
    {
      id: 'fr/internal', kind: 'forwarding-rule', name: 'ilb-fr', region: 'us-central1',
      details: { loadBalancingScheme: 'INTERNAL' },
    },
  ],
  edges: [
    { from: 'run/public-api', to: 'sql/stopped-db', label: 'Cloud SQL connection', evidence: 'spec.volumes.cloudSqlInstance' },
    { from: 'nat/egress', to: 'internet', label: 'Outbound NAT', evidence: 'nat' },
    { from: 'fr/internal', to: 'run/ilb-api', label: 'Internal LB', evidence: 'forwardingRule' },
  ],
};

describe('project-architecture-insights', () => {
  it('classifies public surface, data/storage, stopped SQL, partial coverage, and excludes outbound NAT & internal LB', () => {
    const topology = buildVisualTopology(sampleArch, new Set());
    const insights = buildArchitectureInsights(sampleArch, topology, {
      status: 'complete',
      items: [
        {
          id: 'drift-1',
          kind: 'changed',
          identity: { projectId: 'example-project', resourceType: 'cloud_run_service', nativeName: 'public-api', region: 'us-central1' },
        } as never,
        {
          id: 'drift-2',
          kind: 'removed',
          identity: { projectId: 'example-project', resourceType: 'cloud_run_service', nativeName: 'deleted-service', region: 'us-central1' },
        } as never,
      ],
      latestComparison: null,
      error: null,
    });

    // Public Surface: public-api is public; internal-api, ilb-api, nat/egress, fr/internal are NOT.
    expect(insights.lensNodeIds.public.has('run/public-api')).toBe(true);
    expect(insights.lensNodeIds.public.has('run/internal-api')).toBe(false);
    expect(insights.lensNodeIds.public.has('run/ilb-api')).toBe(false);
    expect(insights.lensNodeIds.public.has('nat/egress')).toBe(false);
    expect(insights.lensNodeIds.public.has('fr/internal')).toBe(false);

    // Data & Storage: databases, buckets, and connected workload public-api
    expect(insights.lensNodeIds.data.has('sql/stopped-db')).toBe(true);
    expect(insights.lensNodeIds.data.has('bucket/media')).toBe(true);
    expect(insights.lensNodeIds.data.has('run/public-api')).toBe(true);
    expect(insights.lensNodeIds.data.has('run/internal-api')).toBe(false);

    // Attention / Drift: stopped SQL + matched drift on public-api; deleted-service stays unmatched
    expect(insights.lensNodeIds.attention.has('sql/stopped-db')).toBe(true);
    expect(insights.lensNodeIds.attention.has('run/public-api')).toBe(true);
    expect(insights.lensNodeIds.attention.has('sql/running-db')).toBe(false);
    expect(insights.unmatchedDriftItems.map(i => i.id)).toEqual(['drift-2']);

    // Chips reflect partial bucket coverage & stopped DB & coverage gaps
    expect(insights.chips.find(c => c.id === 'databases')?.label).toContain('1 stopped');
    expect(insights.chips.find(c => c.id === 'buckets')?.label).toContain('partial');
    expect(insights.chips.find(c => c.id === 'coverage-gaps')?.label).toBe('2 sources not fully read');
    expect(insights.chips.find(c => c.id === 'open-drift')?.label).toBe('2 changes outside Soldeck');

    // Projecting matches to visual items counts properly
    const counts = projectMatchesToVisualItems(insights.lensNodeIds.attention, topology);
    expect(counts.get('sql/stopped-db')).toBe(1);
    expect(counts.get('run/public-api')).toBe(1);

    // Direct trace derives SQL pill
    const trace = traceDirectConnections('run/public-api', topology);
    expect(trace.outgoing.some(row => row.neighbor.id === 'sql/stopped-db' && row.pill === 'SQL')).toBe(true);
  });

  it('resolves unique detail routes for services/buckets/jobs and refuses ambiguous or unsupported kinds', () => {
    const resources: WorkspaceResource[] = [
      {
        key: 'managed:svc-1', id: 'svc-1', kind: 'service', origin: 'managed', name: 'public-api',
        region: 'us-central1', status: 'active', statusLabel: 'Active', tone: 'success',
        provisioned: true, busy: false, consoleUrl: null, lastError: null, updatedAt: '',
      },
      {
        key: 'external:b-1', id: 'b-1', kind: 'bucket', origin: 'external', name: 'media-bucket',
        region: 'US', status: 'active', statusLabel: 'Active', tone: 'success',
        provisioned: true, busy: false, consoleUrl: null, lastError: null, updatedAt: '',
        external: { nativeName: 'media-bucket' } as never,
      },
      {
        key: 'managed:dup-1', id: 'dup-1', kind: 'service', origin: 'managed', name: 'dup-svc',
        region: 'us-central1', status: 'active', statusLabel: 'Active', tone: 'success',
        provisioned: true, busy: false, consoleUrl: null, lastError: null, updatedAt: '',
      },
      {
        key: 'external:dup-2', id: 'dup-2', kind: 'service', origin: 'external', name: 'dup-svc',
        region: 'us-central1', status: 'active', statusLabel: 'Active', tone: 'success',
        provisioned: true, busy: false, consoleUrl: null, lastError: null, updatedAt: '',
      },
    ];

    expect(resolveDetailRoute(sampleArch.nodes[0], 'example-project', resources)).toEqual({
      href: '/services/managed/svc-1',
      label: 'Open service detail',
    });
    expect(resolveDetailRoute(sampleArch.nodes[5], 'example-project', resources)).toEqual({
      href: '/buckets/external/b-1',
      label: 'Open bucket detail',
    });
    // Unsupported database kind never generates a URL
    expect(resolveDetailRoute(sampleArch.nodes[3], 'example-project', resources)).toBeNull();
    // Ambiguous duplicate identity returns null
    expect(resolveDetailRoute(
      { id: 'run/dup', kind: 'cloud-run', name: 'dup-svc', region: 'us-central1' },
      'example-project',
      resources,
    )).toBeNull();
    // Missing region on service node returns null
    expect(resolveDetailRoute(
      { id: 'run/no-region', kind: 'cloud-run', name: 'public-api' },
      'example-project',
      resources,
    )).toBeNull();
    // External resource belonging to another project returns null
    expect(resolveDetailRoute(
      { id: 'run/other-proj', kind: 'cloud-run', name: 'other-svc', region: 'us-central1' },
      'example-project',
      [{
        key: 'external:other-1', id: 'other-1', kind: 'service', origin: 'external', name: 'other-svc',
        region: 'us-central1', status: 'active', statusLabel: 'Active', tone: 'success',
        provisioned: true, busy: false, consoleUrl: null, lastError: null, updatedAt: '',
        external: { nativeName: 'other-svc', projectId: 'different-project' } as never,
      }],
    )).toBeNull();
    // Database and secret nodes resolve to /databases/... and /secrets/...
    expect(resolveDetailRoute(
      { id: 'sql/orders', kind: 'cloud-sql', name: 'orders-db', region: 'us-central1' },
      'example-project',
      [{
        key: 'managed:db-1', id: 'db-1', kind: 'database', origin: 'managed', name: 'orders-db',
        region: 'us-central1', status: 'healthy', statusLabel: 'Running', tone: 'success',
        provisioned: true, busy: false, consoleUrl: null, lastError: null, updatedAt: '',
      }],
      'env-1',
    )).toEqual({ href: '/databases/managed/db-1', label: 'Open database detail' });
    expect(resolveDetailRoute(
      { id: 'sec/api-key', kind: 'secret', name: 'api-key' },
      'example-project',
      [{
        key: 'external:sec-1', id: 'sec-1', kind: 'secret', origin: 'external', name: 'api-key',
        region: 'global', status: 'active', statusLabel: 'Active', tone: 'success',
        provisioned: true, busy: false, consoleUrl: null, lastError: null, updatedAt: '',
        external: { nativeName: 'api-key', projectId: 'example-project' } as never,
      }],
      'env-1',
    )).toEqual({ href: '/secrets/external/sec-1?env=env-1', label: 'Open secret detail' });
  });

  it('enforces defaultUriDisabled, internal-only LB exclusion, internet kind matching, suspended SQL reason, incomplete drift, and expanded child counts', () => {
    const arch: ProjectArchitecture = {
      projectId: 'example-project',
      discoveredAt: '2026-12-02T12:00:00.000Z',
      coverage: [],
      nodes: [
        { id: 'gcp-architecture://example-project/internet', kind: 'internet', name: 'Internet' },
        { id: 'run/disabled-uri', kind: 'cloud-run', name: 'disabled-uri', region: 'us-central1', details: { ingress: 'INGRESS_TRAFFIC_ALL', defaultUriDisabled: true } },
        { id: 'run/internal-behind-lb', kind: 'cloud-run', name: 'internal-behind-lb', region: 'us-central1', details: { ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY' } },
        { id: 'fr/ext', kind: 'forwarding-rule', name: 'ext-fr', details: { loadBalancingScheme: 'EXTERNAL_MANAGED' } },
        { id: 'run/via-internet-edge', kind: 'cloud-run', name: 'via-internet-edge', region: 'us-central1', details: {} },
        { id: 'sql/suspended', kind: 'cloud-sql', name: 'susp-db', region: 'us-central1', details: { state: 'SUSPENDED' } },
      ],
      edges: [
        { from: 'fr/ext', to: 'run/internal-behind-lb', label: 'LB', evidence: 'lb' },
        { from: 'gcp-architecture://example-project/internet', to: 'run/via-internet-edge', label: 'HTTPS', evidence: 'ingress' },
      ],
    };
    const topology = buildVisualTopology(arch, new Set());
    const insights = buildArchitectureInsights(arch, topology, {
      status: 'loading',
      items: [],
      latestComparison: null,
      error: null,
    });

    expect(insights.lensNodeIds.public.has('run/disabled-uri')).toBe(false);
    expect(insights.lensNodeIds.public.has('run/internal-behind-lb')).toBe(false);
    expect(insights.lensNodeIds.public.has('run/via-internet-edge')).toBe(true);
    expect(insights.attentionByNode.get('sql/suspended')?.reasons).toEqual(['Cloud SQL state: SUSPENDED']);
    expect(insights.hasIncompleteAttentionEvidence).toBe(true);
  });

  it('does not treat policy-restricted regions as coverage gaps or incomplete evidence', () => {
    const arch: ProjectArchitecture = {
      projectId: 'example-project',
      discoveredAt: '2026-12-02T12:00:00.000Z',
      coverage: [
        { source: 'run.locations', status: 'complete', count: 2 },
        {
          source: 'run.services', status: 'complete', count: 1,
          issues: [{ scope: 'me-central2', status: 'policy_restricted', reason: 'location_policy_restricted', message: 'Not available under organisation policy.' }],
        },
        {
          source: 'run.jobs', status: 'policy_restricted', reason: 'location_policy_restricted', count: 0,
          message: 'Not available under organisation policy.',
          issues: [{ scope: 'me-central2', status: 'policy_restricted', reason: 'location_policy_restricted', message: 'Not available under organisation policy.' }],
        },
      ],
      nodes: [
        { id: 'run/public-api', kind: 'cloud-run', name: 'public-api', region: 'us-central1', details: { ingress: 'INGRESS_TRAFFIC_ALL' } },
      ],
      edges: [],
    };
    const topology = buildVisualTopology(arch, new Set());
    const insights = buildArchitectureInsights(arch, topology, {
      status: 'complete',
      items: [],
      latestComparison: null,
      error: null,
    });
    expect(insights.coverageGaps).toEqual([]);
    expect(insights.chips.find(c => c.id === 'coverage-gaps')).toBeUndefined();
    expect(insights.hasIncompleteAttentionEvidence).toBe(false);
  });

  it('calls a service public only when anyone may call it, and says when sign-in is required or unknown', () => {
    const service = (name: string, details: Record<string, unknown> = {}) => ({
      id: `run/${name}`, kind: 'cloud-run', name, region: 'europe-west1', details: { ingress: 'INGRESS_TRAFFIC_ALL', ...details },
    });
    const arch: ProjectArchitecture = {
      projectId: 'shop-prod',
      discoveredAt: '2026-12-02T12:00:00.000Z',
      coverage: [{ source: 'run.locations', status: 'complete', count: 1 }, { source: 'run.services', status: 'complete', count: 4 }],
      nodes: [
        { id: 'internet', kind: 'internet', name: 'Internet' },
        service('shop-web'), service('orders-api'), service('open-api', { invokerIamDisabled: true }), service('legacy-api'),
      ],
      edges: ['shop-web', 'orders-api', 'open-api', 'legacy-api'].map(name => (
        { from: 'internet', to: `run/${name}`, label: 'Configured Cloud Run endpoint', evidence: 'cloudRun.ingress + uri' })),
    };
    // Soldeck set shop-web Public and orders-api Authenticated; legacy-api is not Soldeck's.
    const managed = (name: string, spec: Record<string, unknown>): WorkspaceResource => ({
      key: `managed:${name}`, id: name, kind: 'service', origin: 'managed', name, region: 'europe-west1', status: 'healthy',
      statusLabel: 'Healthy', tone: 'success', provisioned: true, busy: false, consoleUrl: null, lastError: null, updatedAt: '',
      managed: { spec } as never,
    });
    const resources = [managed('shop-web', { ingress: 'public', allowUnauthenticated: true }), managed('orders-api', { ingress: 'public' })];
    const topology = buildVisualTopology(arch, new Set(), resources);
    const label = (name: string) => topology.links.find(link => link.to === `run/${name}`)?.label;
    expect(label('shop-web')).toBe('Public endpoint');
    expect(label('open-api')).toBe('Public endpoint');
    expect(label('orders-api')).toBe('Sign-in required');
    expect(label('legacy-api')).toBe('Sign-in unknown');
    const insights = buildArchitectureInsights(arch, topology, undefined, resources);
    expect(insights.chips.find(c => c.id === 'public-services')?.label).toBe('2 public services · 1 sign-in required · 1 sign-in unknown');

    // Without Soldeck's settings, nothing is called public on a guess.
    const unknown = buildVisualTopology(arch, new Set());
    expect(unknown.links.find(link => link.to === 'run/orders-api')?.label).toBe('Sign-in unknown');
  });
});
