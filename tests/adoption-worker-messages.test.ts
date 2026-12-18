/**
 * What a failed ownership change ("Add to an Environment" and "This is mine") stores and shows,
 * end to end: the real worker and the real adapter against a test database. Only Google (the
 * `fetch` of the Cloud Run read) and the OpenTofu program are stand-ins.
 */
import { randomUUID } from 'node:crypto';
import { writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OwnershipChangeStatus } from '../packages/core/src/resource-adoption';
import { adoptedServiceAddress } from '../apps/worker/src/adoption-plan';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { fixedStateLocation } from '../apps/worker/src/state-location';
import { createHarness } from './harness';

const mocks = vi.hoisted(() => ({ execFile: vi.fn(), spawnSync: vi.fn() }));
const TOKEN = 'ya29.worker-messages-made-up-token';

vi.mock('node:child_process', async original => ({
  ...(await original<typeof import('node:child_process')>()), execFile: mocks.execFile, spawnSync: mocks.spawnSync,
}));
vi.mock('../packages/gcp/src/gcp-user-credentials', async original => ({
  ...(await original<typeof import('../packages/gcp/src/gcp-user-credentials')>()),
  getUserAccessToken: async () => TOKEN,
  describeCredentials: async () => ({ source: 'gcloud_file', path: '/example/adc.json', fileType: 'authorized_user', quotaProject: null }),
}));

import { GcpResourceAdoptionAdapter } from '../apps/worker/src/resource-adoption-adapter';
import { runResourceAdoptionWorker } from '../apps/worker/src/resource-adoption-worker';
import { StateBucketClaimCheck } from '../apps/worker/src/resource-claim-check';
import { TOFU_ERROR_MESSAGE_LIMIT } from '../apps/worker/src/tofu-command';
import { applications, DEFAULT_ORGANIZATION_ID, resourceAdoption } from '../packages/db/src/index';
import { WAIT_TIME_MS } from './wait-time';

const org = DEFAULT_ORGANIZATION_ID;
const actor = { organizationId: org, actor: 'owner@example.com' } as const;
const PROJECT = 'example-adopt-messages';
const REGION = 'us-central1';
const otherInstall = '6f1c2e3d-0000-4000-8000-00000000abcd';

type GoogleAnswer = { status: number; body: unknown } | 'network';
type TofuAnswer = { code: number | string; stderr?: string; stdout?: string };
interface Behaviour {
  /** What Cloud Run answers to the read of this service (default: the service). */
  read?: GoogleAnswer;
  /** What OpenTofu does, by command (default: success). */
  tofu?: Partial<Record<'init' | 'plan' | 'show' | 'apply', TofuAnswer>>;
  labels?: Record<string, string>;
}
const behaviour = new Map<string, Behaviour>();
/** A refused read or write of the records bucket, when set. */
let recordsFailure: ((operation: string, key: string) => Error | undefined) | undefined;
const store = new InMemoryStructuralArtifactStore((operation, key) => recordsFailure?.(operation, key));
const tofuCalls: { service: string; command: string }[] = [];

const serviceName = (name: string) => `projects/${PROJECT}/locations/${REGION}/services/${name}`;
const googleError = (code: number, message: string, status: string, details: unknown[] = []) =>
  ({ error: { code, message, status, details } });
const errorInfo = (reason: string, metadata: Record<string, string>) =>
  ({ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason, domain: 'googleapis.com', metadata });

function liveService(name: string, labels?: Record<string, string>) {
  return {
    name: serviceName(name), uid: `uid-${name}`, etag: 'etag-1', ingress: 'INGRESS_TRAFFIC_ALL', ...(labels ? { labels } : {}),
    template: {
      containers: [{ image: 'example/image', resources: { limits: { cpu: '1', memory: '512Mi' } }, ports: [{ containerPort: 8080 }] }],
      scaling: { minInstanceCount: 0, maxInstanceCount: 10 }, maxInstanceRequestConcurrency: 80, timeout: '300s',
    },
  };
}

/** A test can hold Google's answers back until it is ready for what the worker does next. */
let readsHeld: Promise<void> = Promise.resolve();

async function googleStandIn(input: string | URL | Request): Promise<Response> {
  await readsHeld;
  const url = String(input instanceof Request ? input.url : input);
  const match = /^https:\/\/run\.googleapis\.com\/v2\/projects\/[^/]+\/locations\/[^/]+\/services\/([^/?]+)$/.exec(url);
  if (!match) return Promise.reject(new Error(`The test made an unexpected request to ${url}`));
  const name = match[1]!;
  const answer = behaviour.get(name)?.read;
  if (answer === 'network') return Promise.reject(new TypeError('fetch failed'));
  return Promise.resolve(answer
    ? new Response(JSON.stringify(answer.body), { status: answer.status, headers: { 'Content-Type': 'application/json' } })
    : new Response(JSON.stringify(liveService(name, behaviour.get(name)?.labels)), { status: 200 }));
}

type Callback = (error: (Error & { code?: unknown }) | null, stdout?: string, stderr?: string) => void;

function tofuStandIn(_file: string, args: string[], options: { cwd: string; env: Record<string, string> }, callback: Callback) {
  const name = options.env.TF_VAR_service_name!;
  const command = args[0] as 'init' | 'plan' | 'show' | 'apply';
  tofuCalls.push({ service: name, command });
  const answer = behaviour.get(name)?.tofu?.[command];
  if (answer) {
    callback(Object.assign(new Error(typeof answer.code === 'string' ? `spawn tofu ${answer.code}` : 'Command failed'), { code: answer.code }),
      answer.stdout ?? '', answer.stderr ?? '');
  } else if (command === 'plan') {
    void writeFile(join(options.cwd, 'adopt.tfplan'), `plan of ${name}`).then(() => callback(null, '', ''), error => callback(error as Error));
  } else if (command === 'show') {
    callback(null, JSON.stringify({
      format_version: '1.2',
      resource_changes: [{
        address: adoptedServiceAddress, mode: 'managed', type: 'google_cloud_run_v2_service',
        provider_name: 'registry.opentofu.org/hashicorp/google',
        change: { actions: ['no-op'], importing: { id: serviceName(name) }, after: { project: PROJECT, location: REGION, name } },
      }],
    }), '');
  } else {
    callback(null, '', '');
  }
  return { pid: undefined, kill: vi.fn() };
}

let harness: Awaited<ReturnType<typeof createHarness>>;
let target: string;
let logged: ReturnType<typeof vi.spyOn>;

beforeAll(async () => {
  harness = await createHarness();
  target = (await harness.targets.register({ projectId: PROJECT, displayName: 'Messages', defaultRegion: REGION })).id;
  mocks.execFile.mockImplementation(tofuStandIn);
  vi.stubGlobal('fetch', googleStandIn);
  await runResourceAdoptionWorker(harness.pool, harness.boss, new GcpResourceAdoptionAdapter('example-records', store),
    new StateBucketClaimCheck(harness.pool, fixedStateLocation('example-records', store)));
});
afterAll(async () => {
  vi.unstubAllGlobals();
  await harness?.close();
});
beforeEach(() => {
  logged = vi.spyOn(console, 'error').mockImplementation(() => {});
  recordsFailure = undefined;
});
afterEach(() => { logged.mockRestore(); });

async function setup(name: string, how: Behaviour = {}, claim = false) {
  behaviour.set(name, how);
  const app = applications(harness.pool, org);
  const application = await app.createApplication({ name: 'App ' + name });
  const environment = await app.createEnvironment(application.id, { name, protectionTier: 'standard', cloudTargetId: target });
  const labels = claim ? { 'managed-by': 'soldeck', 'soldeck-org': org, 'soldeck-env': randomUUID(), 'soldeck-install': otherInstall } : undefined;
  if (labels) behaviour.set(name, { ...how, labels });
  const { rows: [external] } = await harness.pool.query<{ id: string }>(`INSERT INTO external_resources
    (organization_id, cloud_target_id, resource_type, native_name, region, metadata) VALUES ($1,$2,'service',$3,$4,$5) RETURNING id`,
  [org, target, name, REGION, labels ? { labels, soldeckInstall: 'other', soldeckInstallId: otherInstall } : {}]);
  const service = resourceAdoption(harness.pool, harness.boss, actor);
  async function wait(id: string, status: OwnershipChangeStatus) {
    await expect.poll(async () => (await service.read(id)).status, { timeout: WAIT_TIME_MS }).toBe(status);
    return service.read(id);
  }
  const request = () => claim
    ? service.claim(external.id, randomUUID(), environment.id, name)
    : service.adopt(external.id, randomUUID(), environment.id);
  return { environment, external, service, wait, request };
}

/** The lines the worker wrote to its log about one change. */
const logLines = (changeId: string) => (logged.mock.calls as unknown[][])
  .map(call => call.map(String).join(' ')).filter(line => line.includes(changeId));

const PERMISSION_DENIED = googleError(403,
  `Permission 'run.services.get' denied on resource '${serviceName('mine-refused')}' (or resource may not exist).`, 'PERMISSION_DENIED',
  [errorInfo('IAM_PERMISSION_DENIED', { permission: 'run.services.get', resource: serviceName('mine-refused') })]);

describe('a failed "This is mine" shows what Google said', () => {
  it('names the missing permission in the stored message, in the Activity entry, and logs the original once', async () => {
    const subject = await setup('mine-refused', { read: { status: 403, body: PERMISSION_DENIED } }, true);
    const change = await subject.request();
    const failed = await subject.wait(change.id, 'failed');

    expect(failed.errorMessage).toBe(`Soldeck could not read the Cloud Run service mine-refused in ${REGION}. `
      + `Your Google account doesn't have run.services.get on ${serviceName('mine-refused')}.`);
    const { rows: [entry] } = await harness.pool.query<{ details: { reason: string; phase: string } }>(
      `SELECT details FROM audit_log WHERE action = 'resource_claim_failed' AND details->>'ownershipChangeId' = $1`, [change.id]);
    expect(entry.details).toMatchObject({ reason: failed.errorMessage, phase: 'plan' });

    const lines = logLines(change.id);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('adopt of mine-refused, plan');
    expect(lines[0]).toContain('GoogleCallError');
    expect(lines[0]).toContain('run.services.get');
    // Nothing was started for a service that could not be read.
    expect(tofuCalls.filter(call => call.service === 'mine-refused')).toEqual([]);
  });

  const cases: [string, GoogleAnswer, string][] = [
    ['api-off', { status: 403, body: googleError(403, 'Cloud Run Admin API has not been used in project example-adopt-messages before or it is disabled.', 'PERMISSION_DENIED',
      [errorInfo('SERVICE_DISABLED', { service: 'run.googleapis.com', consumer: `projects/${PROJECT}`, serviceTitle: 'Cloud Run Admin API' })]) },
    `The Cloud Run Admin API (run.googleapis.com) is turned off in ${PROJECT}. Turn it on in APIs, then try again.`],
    ['gone', { status: 404, body: googleError(404, `Resource 'gone' of kind 'SERVICE' in region '${REGION}' in project '${PROJECT}' does not exist.`, 'NOT_FOUND') },
      `Resource 'gone' of kind 'SERVICE' in region '${REGION}' in project '${PROJECT}' does not exist.`],
    ['quota-project', { status: 403, body: googleError(403, 'Caller does not have required permission to use project example-other-project.', 'PERMISSION_DENIED',
      [errorInfo('USER_PROJECT_DENIED', { consumer: 'projects/example-other-project' })]) },
    'Your Google account can\'t use example-other-project for API quota (it doesn\'t have serviceusage.services.use there).'],
    ['no-answer', 'network', 'Cloud Run did not answer. Check the internet connection and try again.'],
    ['odd-answer', { status: 400, body: 'Bad Request' }, 'Google Cloud answered HTTP 400.'],
    // A 502 is tried again first (transient-read.ts); still 502, the message says so and what to do.
    ['bad-gateway', { status: 502, body: 'Bad Gateway' },
      'Google Cloud was briefly unavailable (HTTP 502), also after trying again for a while. Wait a minute, then try again.'],
  ];

  it('records the failure and its Activity entry together: a failed claim is never read without its entry', async () => {
    const subject = await setup('mine-held', { read: { status: 403, body: PERMISSION_DENIED } }, true);
    // The worker picks the claim up at once; Google's answer waits until the lock below is held.
    let answer = () => {};
    readsHeld = new Promise(resolve => { answer = resolve; });
    const change = await subject.request();
    // Hold every new Activity entry back until the worker is waiting to write this claim's. Its own
    // connections: the harness pool (two) is busy with the worker and the reads below.
    const SidePool = harness.pool.constructor as new (options: typeof harness.pool.options) => typeof harness.pool;
    const side = new SidePool({ ...harness.pool.options, max: 2 });
    const holder = await side.connect();
    try {
      await holder.query('BEGIN');
      await holder.query('LOCK TABLE audit_log IN EXCLUSIVE MODE');
      answer();
      await expect.poll(async () => (await side.query(`SELECT 1 FROM pg_locks l JOIN pg_class c ON c.oid = l.relation
        WHERE l.database = (SELECT oid FROM pg_database WHERE datname = current_database())
          AND c.relname = 'audit_log' AND NOT l.granted`)).rowCount, { timeout: WAIT_TIME_MS }).toBeGreaterThan(0);
      // The entry cannot be written yet, so the outcome is not visible yet either.
      expect((await subject.service.read(change.id)).status).toBe('planning');
    } finally {
      answer();
      await holder.query('COMMIT');
      holder.release();
      await side.end();
    }
    await subject.wait(change.id, 'failed');
    const { rowCount } = await harness.pool.query(
      `SELECT 1 FROM audit_log WHERE action = 'resource_claim_failed' AND details->>'ownershipChangeId' = $1`, [change.id]);
    expect(rowCount).toBe(1);
  });

  it('a very long answer of Google is stored cut to the limit', async () => {
    const subject = await setup('long-answer', { read: { status: 400, body: googleError(400, `The request is not valid: ${'detail '.repeat(2_000)}`, 'INVALID_ARGUMENT') } }, true);
    const change = await subject.request();
    const failed = await subject.wait(change.id, 'failed');
    expect(failed.errorMessage).toMatch(/^Soldeck could not read the Cloud Run service long-answer in us-central1. The request is not valid: detail /);
    expect(failed.errorMessage).toHaveLength(TOFU_ERROR_MESSAGE_LIMIT);
  });

  it.each(cases)('%s: the stored message says it', async (name, read, said) => {
    const subject = await setup(name, { read }, true);
    const change = await subject.request();
    const failed = await subject.wait(change.id, 'failed');
    expect(failed.errorMessage).toBe(`Soldeck could not read the Cloud Run service ${name} in ${REGION}. ${said}`);
    expect(logLines(change.id)).toHaveLength(1);
  }, 30_000);
});

describe('a failed OpenTofu command of an ownership change', () => {
  const workFolder = join(tmpdir(), 'soldeck-adopted-service-example');
  const refusedPlan: TofuAnswer = { code: 1, stderr: [
    '╷',
    `│ Error: Error reading Cloud Run v2 Service: googleapi: Error 403: Permission 'run.services.get' denied on resource '${serviceName('plan-refused')}' (or resource may not exist)., forbidden`,
    '│',
    `│   with google_cloud_run_v2_service.adopted, on ${join(workFolder, 'main.tf')} line 30:`,
    `│ request had Authorization: Bearer ${TOKEN} and a refresh token 1//0gMadeUpRefreshToken_abc`,
    '│ https://storage.googleapis.com/example-records/x?X-Goog-Credential=sa%40example.iam&X-Goog-Signature=0123abcd',
    '╵',
  ].join('\n') };

  it('stores Google\'s reason and the step, without a token, a path or a signed URL, and logs the original once', async () => {
    const subject = await setup('plan-refused', { tofu: { plan: refusedPlan } });
    const change = await subject.request();
    const failed = await subject.wait(change.id, 'failed');

    expect(failed.errorMessage).toContain(`Google Cloud refused this change: Your Google account doesn't have run.services.get on ${serviceName('plan-refused')}.`);
    expect(failed.errorMessage).toContain('OpenTofu plan failed: Error: Error reading Cloud Run v2 Service');
    expect(failed.errorMessage).toContain('[local path]');
    for (const secret of [TOKEN, 'worker-messages-made-up-token', '0gMadeUpRefreshToken', '0123abcd', 'sa%40example.iam', tmpdir(), workFolder, 'soldeck-adopted-service']) {
      expect(failed.errorMessage, `"${secret}" is in the stored message`).not.toContain(secret);
    }
    expect(failed.errorMessage!.length).toBeLessThanOrEqual(TOFU_ERROR_MESSAGE_LIMIT);

    const lines = logLines(change.id);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('adopt of plan-refused, plan');
    expect(lines[0]).toContain('run.services.get');
    // The log is on the user's own machine: no token there either.
    for (const secret of [TOKEN, '0gMadeUpRefreshToken', '0123abcd']) expect(lines[0]).not.toContain(secret);
    expect(tofuCalls.filter(call => call.service === 'plan-refused').map(call => call.command)).toEqual(['init', 'plan']);
  });

  it('says that OpenTofu could not be started, not that Google refused', async () => {
    const subject = await setup('no-program', { tofu: { init: { code: 'ENOENT' } } });
    const change = await subject.request();
    const failed = await subject.wait(change.id, 'failed');
    expect(failed.errorMessage).toBe('The OpenTofu CLI is unavailable on this worker.');
    expect(logLines(change.id)).toHaveLength(1);
  });

  it('names the records bucket when the saved plan cannot be written', async () => {
    recordsFailure = (operation, key) => operation === 'put' && key.endsWith('.tfplan')
      ? new Error(`GCS upload returned HTTP 403. The request had Authorization: Bearer ${TOKEN}`) : undefined;
    const subject = await setup('records-refused');
    const change = await subject.request();
    const failed = await subject.wait(change.id, 'failed');
    // Whatever the error text carries, no token is stored, and none is written to the log.
    expect(failed.errorMessage).toBe('Soldeck could not use its records bucket for this service. GCS upload returned HTTP 403. The request had Authorization: Bearer [redacted]');
    const lines = logLines(change.id);
    expect(lines).toHaveLength(1);
    expect(lines[0]).toContain('GCS upload returned HTTP 403.');
    expect(lines[0]).not.toContain(TOKEN);
    expect(lines[0]).not.toContain('worker-messages-made-up-token');
  });

  it('keeps the fixed sentence for an error nobody foresaw, points to the log, and logs it once', async () => {
    // OpenTofu answers something that is not a plan: a defect, not something the user can act on.
    const subject = await setup('unforeseen');
    mocks.execFile.mockImplementation((file: string, args: string[], options: { cwd: string; env: Record<string, string> }, callback: Callback) => {
      if (options.env.TF_VAR_service_name === 'unforeseen' && args[0] === 'show') {
        tofuCalls.push({ service: 'unforeseen', command: 'show' });
        callback(null, 'not json', '');
        return { pid: undefined, kill: vi.fn() };
      }
      return tofuStandIn(file, args, options, callback);
    });
    try {
      const change = await subject.request();
      const failed = await subject.wait(change.id, 'failed');
      expect(failed.errorMessage).toBe('The ownership preview could not be prepared. The worker log has the details.');
      const lines = logLines(change.id);
      expect(lines).toHaveLength(1);
      expect(lines[0]).toContain('SyntaxError');
    } finally {
      mocks.execFile.mockImplementation(tofuStandIn);
    }
  });

  it('after confirmation: a refusal before anything changed fails with Google\'s reason', async () => {
    const subject = await setup('verify-refused');
    const change = await subject.request();
    const planned = await subject.wait(change.id, 'awaiting_confirmation');
    behaviour.set('verify-refused', { read: { status: 403, body: PERMISSION_DENIED } });
    await subject.service.transition(change.id, 'confirm', { previewDigest: planned.previewDigest! });
    const failed = await subject.wait(change.id, 'failed');
    expect(failed.errorMessage).toContain('Soldeck could not read the Cloud Run service verify-refused');
    expect(failed.errorMessage).toContain('run.services.get');
    expect(logLines(change.id)).toHaveLength(1);
  });

  it('after confirmation: a refused import asks for reconciliation and says why', async () => {
    const subject = await setup('apply-refused');
    const change = await subject.request();
    const planned = await subject.wait(change.id, 'awaiting_confirmation');
    behaviour.set('apply-refused', { tofu: { apply: { code: 1,
      stderr: `Error: Error acquiring the state lock: googleapi: Error 403: owner@example.com does not have storage.objects.create access to the Google Cloud Storage object., forbidden ${TOKEN} ${'provider output '.repeat(500)}` } } });
    await subject.service.transition(change.id, 'confirm', { previewDigest: planned.previewDigest! });
    const stopped = await subject.wait(change.id, 'recovery_required');
    expect(stopped.errorMessage).toMatch(/^The isolated state change needs administrator reconciliation\. Google Cloud refused this change: /);
    expect(stopped.errorMessage).toContain('storage.objects.create');
    expect(stopped.errorMessage).toContain('OpenTofu apply failed:');
    expect(stopped.errorMessage).not.toContain(TOKEN);
    // Cut to the limit as a whole, the first sentence included.
    expect(stopped.errorMessage).toHaveLength(TOFU_ERROR_MESSAGE_LIMIT);
    expect(logLines(change.id)).toHaveLength(1);
  });
});
