import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it, vi } from 'vitest';
import {
  parseServiceSpec, type OpenTofuEnvironment, type PlannedResource, type ServiceSpec,
} from '../packages/core/src/managed-resources';
import { FakeOpenTofuExecutionAdapter } from '../packages/core/src/fakes/managed-resources';
import { parseJobSpec } from '../packages/core/src/managed-extras';
import { GcpOpenTofuStructuralAdapter } from '../apps/worker/src/opentofu-runner';
import { buildOpenTofuVariables } from '../apps/worker/src/opentofu-variables';
import {
  describeServiceChanges, keepOutsideServiceEnv, readLiveServiceEnv, type LiveEnvVar,
} from '../apps/worker/src/service-env';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import type { TofuPlanView } from '../packages/gcp/src/structural-apply-recovery';

// Plain environment variables on Services, and values set on a Service outside Soldeck: Soldeck
// manages only the variables it set; every other one is read before planning and kept.

const base = {
  name: 'api', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 5,
  ingress: 'private', computeDriver: 'cloud_run',
} as const;

const environment: OpenTofuEnvironment = {
  organizationId: 'org-1', environmentId: 'env-1', projectId: 'example-project', region: 'us-central1',
  changeId: 'change-1', resourceId: 'svc',
};

function service(spec: Partial<ServiceSpec> = {}): PlannedResource {
  return { id: 'svc', resourceType: 'service', spec: { ...base, ...spec } as ServiceSpec };
}

const secret: PlannedResource = {
  id: 'sec', resourceType: 'secret', spec: { name: 'db-password', hasValue: true, version: '3', boundWorkloads: ['api'] },
};

describe('the Service spec', () => {
  it('stores plain variables, validated as Cloud Run does, and nothing when there are none', () => {
    expect(parseServiceSpec(base)).not.toHaveProperty('env');
    expect(parseServiceSpec({ ...base, env: [] })).not.toHaveProperty('env');
    expect(parseServiceSpec({ ...base, env: [{ name: 'NODE_ENV', value: 'production' }, { name: 'EMPTY', value: '' }] }).env)
      .toEqual([{ name: 'NODE_ENV', value: 'production' }, { name: 'EMPTY', value: '' }]);
    expect(() => parseServiceSpec({ ...base, env: [{ name: '1BAD', value: 'x' }] })).toThrow('letters, numbers and underscores');
    expect(() => parseServiceSpec({ ...base, env: [{ name: 'PORT', value: '1' }] })).toThrow('set by Cloud Run or Soldeck');
    expect(() => parseServiceSpec({ ...base, env: [{ name: 'K_SERVICE', value: '1' }] })).toThrow('set by Cloud Run or Soldeck');
    expect(() => parseServiceSpec({ ...base, env: [{ name: 'SOLDECK_X', value: '1' }] })).toThrow('set by Cloud Run or Soldeck');
    expect(() => parseServiceSpec({ ...base, env: [{ name: 'A', value: '1' }, { name: 'A', value: '2' }] })).toThrow('listed twice');
    expect(() => parseServiceSpec({ ...base, env: [{ name: 'A', value: 'x'.repeat(32769) }] })).toThrow('32 KiB');
    expect(() => parseServiceSpec({ ...base, env: [{ name: 'A', value: 1 }] })).toThrow('value');
    expect(() => parseServiceSpec({ ...base, env: [{ name: 'A', value: '1', secret: 'x' }] })).toThrow('unknown field');
    expect(() => parseServiceSpec({ ...base, env: Array.from({ length: 101 }, (_, i) => ({ name: `V${i}`, value: '' })) }))
      .toThrow('up to 100');
  });

  it('uses one rule for Services and Jobs', () => {
    const job = { name: 'report', cpuPreset: '1', memoryPreset: '512Mi' };
    for (const name of ['PORT', 'K_REVISION', 'CLOUD_RUN_JOB', 'X_GOOGLE_A', 'soldeck_a']) {
      expect(() => parseJobSpec({ ...job, env: [{ name, value: '' }] })).toThrow('set by Cloud Run or Soldeck');
      expect(() => parseServiceSpec({ ...base, env: [{ name, value: '' }] })).toThrow('set by Cloud Run or Soldeck');
    }
  });
});

describe('the OpenTofu variables of a Service', () => {
  it('carry plain and kept variables, and leave both out when there are none', () => {
    expect(buildOpenTofuVariables(environment, [service()]).services.svc).not.toHaveProperty('env');
    expect(buildOpenTofuVariables(environment, [service()]).services.svc).not.toHaveProperty('kept_env');
    const kept = keepOutsideServiceEnv([service({ env: [{ name: 'NODE_ENV', value: 'production' }] })], [], new Map([['svc', [
      { name: 'NODE_ENV', value: 'staging' },
      { name: 'FEATURE_X', value: 'on' },
      { name: 'API_KEY', secret: 'projects/example-project/secrets/console-key', version: '2' },
    ]]]));
    expect(buildOpenTofuVariables(environment, kept).services.svc).toMatchObject({
      env: [{ name: 'NODE_ENV', value: 'production' }],
      kept_env: [
        { name: 'FEATURE_X', value: 'on' },
        { name: 'API_KEY', secret: 'projects/example-project/secrets/console-key', version: '2' },
      ],
    });
  });
});

describe('variables set outside Soldeck', () => {
  const live: LiveEnvVar[] = [
    { name: 'NODE_ENV', value: 'production' },
    { name: 'OLD_FLAG', value: '1' },
    { name: 'FEATURE_X', value: 'on' },
    { name: 'DB_PASSWORD', secret: 'db-password', version: '3' },
    { name: 'OLD_TOKEN', secret: 'projects/example-project/secrets/old-token', version: '1' },
    { name: 'CONSOLE_KEY', secret: 'projects/example-project/secrets/console-key', version: 'latest' },
    { name: 'SOLDECK_EXTERNAL_DATABASES', value: '{}' },
  ];
  const applied = [service({ env: [{ name: 'NODE_ENV', value: 'production' }, { name: 'OLD_FLAG', value: '1' }] })];

  it('are kept; the ones Soldeck set or injects are not', () => {
    // OLD_FLAG was removed in Soldeck; DB_PASSWORD is a Soldeck Secret; OLD_TOKEN is the Soldeck Secret this
    // change deletes (only in the applied list). CONSOLE_KEY points at a secret Soldeck does not manage.
    const oldToken: PlannedResource = { id: 'old', resourceType: 'secret', spec: { name: 'old-token', hasValue: true, boundWorkloads: ['api'] } };
    const [planned] = keepOutsideServiceEnv([service({ env: [{ name: 'NODE_ENV', value: 'production' }] }), secret],
      [...applied, oldToken], new Map([['svc', live]]));
    expect((planned.spec as { keptEnv?: LiveEnvVar[] }).keptEnv).toEqual([
      { name: 'FEATURE_X', value: 'on' },
      { name: 'CONSOLE_KEY', secret: 'projects/example-project/secrets/console-key', version: 'latest' },
    ]);
  });

  it('are kept when named like a Soldeck Secret that is bound to another Service only', () => {
    // The Secret database-url is injected as DATABASE_URL into the Service worker, not into api.
    const elsewhere: PlannedResource = { id: 'url', resourceType: 'secret', spec: { name: 'database-url', hasValue: true, boundWorkloads: ['worker'] } };
    const setInConsole = { name: 'DATABASE_URL', value: 'postgres://set-in-the-console' };
    const [planned] = keepOutsideServiceEnv([service(), elsewhere], [elsewhere], new Map([['svc', [setInConsole]]]));
    expect((planned.spec as { keptEnv?: LiveEnvVar[] }).keptEnv).toEqual([setInConsole]);
    // Bound to api, now or at the last apply, it is Soldeck's.
    const bound = { ...elsewhere, spec: { ...elsewhere.spec, boundWorkloads: ['api'] } } as PlannedResource;
    expect(keepOutsideServiceEnv([service(), elsewhere], [bound], new Map([['svc', [setInConsole]]]))[0]!.spec).not.toHaveProperty('keptEnv');
    expect(keepOutsideServiceEnv([service(), bound], [], new Map([['svc', [setInConsole]]]))[0]!.spec).not.toHaveProperty('keptEnv');
  });

  it('become Soldeck\'s once they are listed in Soldeck', () => {
    const [planned] = keepOutsideServiceEnv([service({ env: [{ name: 'FEATURE_X', value: 'off' }] })], [],
      new Map([['svc', [{ name: 'FEATURE_X', value: 'on' }]]]));
    expect(planned.spec).not.toHaveProperty('keptEnv');
  });

  it('are read from Cloud Run; a missing service has none, and any other answer stops the plan', async () => {
    const answer = (status: number, body: unknown = {}) => vi.fn(async (_url: string | URL | Request, _init?: RequestInit) =>
      new Response(JSON.stringify(body), { status }));
    const ok = answer(200, { template: { containers: [{ env: [
      { name: 'A', value: '1' }, { name: 'EMPTY' }, { name: 'S', valueSource: { secretKeyRef: { secret: 'projects/p/secrets/s', version: '4' } } },
    ] }, { env: [{ name: 'SIDECAR_ONLY', value: 'x' }] }] } });
    expect(await readLiveServiceEnv('example-project', 'us-central1', 'api', 'token', ok as unknown as typeof fetch)).toEqual([
      { name: 'A', value: '1' }, { name: 'EMPTY', value: '' }, { name: 'S', secret: 'projects/p/secrets/s', version: '4' },
    ]);
    expect(String(ok.mock.calls[0][0])).toBe('https://run.googleapis.com/v2/projects/example-project/locations/us-central1/services/api');
    expect(ok.mock.calls[0][1]).toMatchObject({ headers: { Authorization: 'Bearer token' }, redirect: 'error' });
    expect(await readLiveServiceEnv('p', 'r', 'api', 't', answer(404) as unknown as typeof fetch)).toBeNull();
    await expect(readLiveServiceEnv('p', 'r', 'api', 't', answer(403) as unknown as typeof fetch))
      .rejects.toThrow('Could not read the environment variables of the Cloud Run service api (HTTP 403)');
  });

  it('explain, in plain words, a proxy page, an empty answer and an API that is off', async () => {
    const raw = (status: number, body: string, type = 'text/html') => vi.fn(async () => new Response(body, { status, headers: { 'content-type': type } }));
    const read = (f: ReturnType<typeof raw>) => readLiveServiceEnv('p', 'r', 'api', 't', f as unknown as typeof fetch, { delaysMs: [] });
    // A network sign-in page answering 200: a plain sentence, never a raw JSON SyntaxError.
    const page = await read(raw(200, '<html><body>Sign in to the network</body></html>')).catch((error: Error) => error);
    expect(String(page)).toMatch(/Cloud Run service api\. Google Cloud answered HTTP 200 with something that is not JSON/);
    expect(String(page)).not.toMatch(/Unexpected token|SyntaxError/);
    await expect(read(raw(200, ''))).rejects.toThrow(/HTTP 200 with an empty answer.*Nothing was changed/);
    // Google's real 403 SERVICE_DISABLED answer names the API that is off.
    const off = { error: { code: 403, status: 'PERMISSION_DENIED', message: 'Cloud Run Admin API has not been used in project p before or it is disabled.',
      details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'SERVICE_DISABLED', domain: 'googleapis.com',
        metadata: { service: 'run.googleapis.com', consumer: 'projects/p', serviceTitle: 'Cloud Run Admin API' } }] } };
    await expect(read(raw(403, JSON.stringify(off), 'application/json')))
      .rejects.toThrow(/\(HTTP 403\)\. The Cloud Run Admin API \(run\.googleapis\.com\) is turned off in p\. Turn it on in APIs/);
  });
});

function container(env: unknown[], extra: Record<string, unknown> = {}) {
  return { image: 'img', env, ports: [{ container_port: 8080 }], resources: [{ limits: { cpu: '1', memory: '512Mi' }, cpu_idle: true }], ...extra };
}

function cloudRun(env: unknown[], options: { max?: number; containers?: unknown[]; volumes?: unknown[]; labels?: Record<string, string> } = {}) {
  return {
    name: 'api', ingress: 'INGRESS_TRAFFIC_INTERNAL_ONLY',
    traffic: [{ type: 'TRAFFIC_TARGET_ALLOCATION_TYPE_REVISION', revision: 'api-00001', percent: 100 }],
    template: [{
      labels: { 'managed-by': 'soldeck', ...options.labels }, scaling: [{ min_instance_count: 0, max_instance_count: options.max ?? 5 }],
      containers: options.containers ?? [container(env)], volumes: options.volumes ?? [],
    }],
  };
}

function planView(before: unknown, after: unknown): TofuPlanView {
  return {
    format_version: '1.2', planned_values: { root_module: { resources: [] } },
    resource_changes: [{
      address: 'google_cloud_run_v2_service.services["svc"]', type: 'google_cloud_run_v2_service', mode: 'managed',
      name: 'services', index: 'svc', change: { actions: ['update'], before, after },
    } as never],
  };
}

const plain = (name: string, value: string) => ({ name, value, value_source: [] });

describe('the change preview of a Service', () => {
  it('names every variable it adds, changes or removes, without values, and the ones it keeps', () => {
    const applied = [service({ env: [{ name: 'NODE_ENV', value: 'staging' }, { name: 'OLD_FLAG', value: '1' }] })];
    const [planned] = keepOutsideServiceEnv([service({ env: [{ name: 'NODE_ENV', value: 'production' }, { name: 'LOG_LEVEL', value: 'info' }] })],
      applied, new Map([['svc', [{ name: 'FEATURE_X', value: 'on' }]]]));
    const { lines, outsideChanges } = describeServiceChanges(planView(
      cloudRun([plain('NODE_ENV', 'staging'), plain('OLD_FLAG', '1'), plain('FEATURE_X', 'on')]),
      cloudRun([plain('NODE_ENV', 'production'), plain('LOG_LEVEL', 'info'), plain('FEATURE_X', 'on')]),
    ), [planned], applied);
    expect(lines).toEqual([
      'Service api, environment variables: adds LOG_LEVEL; changes NODE_ENV; removes OLD_FLAG.',
      'Service api keeps the variable FEATURE_X, set outside Soldeck. Soldeck changes only the variables listed in Soldeck.',
    ]);
    expect(lines.join('\n')).not.toMatch(/production|staging|info/);
    expect(outsideChanges).toEqual([]);
  });

  it('says so when it would undo or remove what was changed outside Soldeck', () => {
    const applied = [service({ env: [{ name: 'NODE_ENV', value: 'production' }] })];
    const { lines, outsideChanges } = describeServiceChanges(planView(
      cloudRun([plain('NODE_ENV', 'debug'), plain('STRAY', 'x')], {
        max: 9, labels: { team: 'web' },
        containers: [container([plain('NODE_ENV', 'debug'), plain('STRAY', 'x')], { liveness_probe: [{ http_get: [{ path: '/' }] }] }),
          { image: 'proxy' }],
        volumes: [{ name: 'config' }, { name: 'external-cloudsql' }],
      }),
      cloudRun([plain('NODE_ENV', 'production')]),
    ), [service({ env: [{ name: 'NODE_ENV', value: 'production' }] })], applied);
    expect(outsideChanges).toEqual([
      'Service api: the variable NODE_ENV was changed outside Soldeck. This change sets it back to the value saved in Soldeck.',
      'Service api: removes the variable STRAY, which was set outside Soldeck.',
      'Service api: maximum instances is 9 in Google Cloud, changed outside Soldeck. This change sets it to 5.',
      'Service api: removes 1 extra container (sidecars) added outside Soldeck.',
      'Service api: removes the volume config, added outside Soldeck.',
      'Service api: removes the liveness probe added outside Soldeck.',
      'Service api: removes the revision label team, added outside Soldeck.',
    ]);
    expect(lines).toEqual(outsideChanges);
  });

  it('names a variable Soldeck injects from a Secret that was changed outside Soldeck', () => {
    const applied = [service(), secret];
    const injected = { name: 'DB_PASSWORD', value: '', value_source: [{ secret_key_ref: [{ secret: 'db-password', version: '3' }] }] };
    const { outsideChanges } = describeServiceChanges(planView(
      cloudRun([plain('DB_PASSWORD', 'typed-in-the-console')]),
      cloudRun([injected]),
    ), [service(), secret], applied);
    expect(outsideChanges).toEqual([
      'Service api: the variable DB_PASSWORD was changed outside Soldeck. This change sets it back to the secret db-password.',
    ]);
    expect(outsideChanges.join('\n')).not.toContain('typed-in-the-console');
    // The full resource name of the same secret is not a change.
    const same = { ...injected, value_source: [{ secret_key_ref: [{ secret: 'projects/example-project/secrets/db-password', version: '3' }] }] };
    expect(describeServiceChanges(planView(cloudRun([same]), cloudRun([injected])), [service(), secret], applied).outsideChanges)
      .toEqual([]);
  });

  it('takes the ingress of a service that answers only on its domains as Soldeck\'s own, and names a real difference plainly', () => {
    const domainsOnly = service({ ingress: 'public', domains: ['example.com'], domainsOnly: true });
    const live = (ingress: string) => ({ ...cloudRun([]), ingress });
    // Cloud Run reports internal and load balancer traffic: that is what Soldeck set.
    expect(describeServiceChanges(planView(live('INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER'), live('INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER')),
      [domainsOnly], [domainsOnly])).toMatchObject({ lines: [], outsideChanges: [] });
    // Opened to all traffic outside Soldeck: named, in plain words, and set back.
    expect(describeServiceChanges(planView(live('INGRESS_TRAFFIC_ALL'), live('INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER')),
      [domainsOnly], [domainsOnly]).outsideChanges).toEqual([
      'Service api: ingress is all traffic (reachable from the internet) in Google Cloud, changed outside Soldeck. '
        + 'This change sets it to only through its domains (the load balancer).',
    ]);
    // The other way round, for a service that answers on its run.app address too.
    const everywhere = service({ ingress: 'public', domains: ['example.com'] });
    expect(describeServiceChanges(planView(live('INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER'), live('INGRESS_TRAFFIC_ALL')),
      [everywhere], [everywhere]).outsideChanges).toEqual([
      'Service api: ingress is only through its domains (the load balancer) in Google Cloud, changed outside Soldeck. '
        + 'This change sets it to all traffic (reachable from the internet).',
    ]);
    // Turning it on in Soldeck is the person's own change, not one made outside Soldeck.
    expect(describeServiceChanges(planView(live('INGRESS_TRAFFIC_ALL'), live('INGRESS_TRAFFIC_INTERNAL_LOAD_BALANCER')),
      [domainsOnly], [everywhere]).outsideChanges).toEqual([]);
  });

  it('says nothing about a Service whose live settings match Soldeck\'s', () => {
    const applied = [service()];
    expect(describeServiceChanges(planView(cloudRun([]), cloudRun([])), [service()], applied))
      .toMatchObject({ lines: [], outsideChanges: [] });
  });
});

describe('planning a Service with the real runner', () => {
  async function plan(live: LiveEnvVar[] | Error, resources: PlannedResource[], applied: PlannedResource[], view: TofuPlanView) {
    const root = await mkdtemp(join(dirname(fileURLToPath(import.meta.url)), '.tofu-test-'));
    let tfvars: { services: Record<string, Record<string, unknown>> } | undefined;
    const execute = vi.fn(async (args: readonly string[], { cwd }: { cwd: string }) => {
      if (args[0] === 'init') await writeFile(join(cwd, '.terraform.lock.hcl'), '');
      if (args[0] === 'plan') {
        tfvars = JSON.parse(await readFile(join(cwd, 'terraform.tfvars.json'), 'utf8'));
        await writeFile(join(cwd, args.find(arg => arg.startsWith('-out='))!.slice(5)), '');
        return JSON.stringify({ type: 'change_summary', changes: { add: 0, change: 1, remove: 0 } });
      }
      return args[0] === 'show' ? JSON.stringify(view) : '';
    });
    const readServiceEnv = vi.fn(async () => {
      if (live instanceof Error) throw live;
      return live;
    });
    try {
      const adapter = new GcpOpenTofuStructuralAdapter({
        stateBucket: 'soldeck-state', artifactStore: new InMemoryStructuralArtifactStore(), workDirectory: root,
        accessToken: async () => 'token', execute, readServiceEnv,
      });
      const result = await adapter.planEnvironment({ ...environment, appliedDatabaseWorkloads: applied }, resources)
        .catch((error: unknown) => error as Error);
      return { result, tfvars, execute, readServiceEnv };
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }

  it('passes back the variables set outside Soldeck and names them in the preview', async () => {
    const resources = [service({ env: [{ name: 'NODE_ENV', value: 'production' }] })];
    const { result, tfvars, readServiceEnv } = await plan(
      [{ name: 'NODE_ENV', value: 'production' }, { name: 'FEATURE_X', value: 'on' }], resources, resources,
      planView(cloudRun([plain('NODE_ENV', 'production'), plain('FEATURE_X', 'on')], { max: 7 }),
        cloudRun([plain('NODE_ENV', 'production'), plain('FEATURE_X', 'on')])),
    );
    expect(readServiceEnv).toHaveBeenCalledWith('example-project', 'us-central1', 'api', 'token');
    expect(tfvars?.services.svc).toMatchObject({
      env: [{ name: 'NODE_ENV', value: 'production' }], kept_env: [{ name: 'FEATURE_X', value: 'on' }],
    });
    if (result instanceof Error) throw result;
    expect(result.planOutput).toContain('Service api keeps the variable FEATURE_X, set outside Soldeck.');
    expect(result.outsideChanges).toEqual([
      'Service api: maximum instances is 7 in Google Cloud, changed outside Soldeck. This change sets it to 5.',
    ]);
    expect(result.planOutput).toContain(result.outsideChanges![0]);
  });

  it('stops before planning when the live variables cannot be read', async () => {
    const { result, execute } = await plan(new Error('Could not read the environment variables of the Cloud Run service api (HTTP 500).'),
      [service()], [], planView(cloudRun([]), cloudRun([])));
    expect(result).toBeInstanceOf(Error);
    expect((result as Error).message).toContain('Could not read the environment variables');
    expect(execute.mock.calls.map(([args]) => args[0])).not.toContain('plan');
  });
});

it('the fake cloud preview names variables without their values', async () => {
  const fake = new FakeOpenTofuExecutionAdapter();
  const first = await fake.planEnvironment(environment, [service({ env: [{ name: 'NODE_ENV', value: 'production' }] })]);
  expect(first.planOutput).toMatch(/^\+ Create Service /);
  expect(first.planOutput).not.toContain('production');
  await fake.applyEnvironment(environment, first.planRef);
  const next = await fake.planEnvironment({ ...environment, changeId: 'change-2' },
    [service({ env: [{ name: 'NODE_ENV', value: 'staging' }, { name: 'LOG_LEVEL', value: 'debug' }] })]);
  expect(next.planOutput).toContain('  Environment variables: adds LOG_LEVEL; changes NODE_ENV');
  expect(next.planOutput).not.toMatch(/staging|debug/);
});
