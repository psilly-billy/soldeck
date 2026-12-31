import { createHash, randomUUID } from 'node:crypto';
import { afterAll, beforeAll, describe, expect, test } from 'vitest';
import {
  buildEnvironmentRecords, ENVIRONMENT_RECORDS_FORMAT, ENVIRONMENT_RECORDS_FORMAT_VERSION, environmentRecordsContentHash,
  environmentRecordsFieldPaths, environmentRecordsKey, EnvironmentRecordsError, noRecordsBucketMessage, parseEnvironmentRecords, serializeEnvironmentRecords,
  type EnvironmentRecordsSource,
} from '../packages/core/src/project-records';
import { environmentInstallMarkerKey } from '../packages/core/src/install-identity';
import { applications, DEFAULT_ORGANIZATION_ID } from '../packages/db/src';
import {
  acceptBucketCopyAsReplaced, ensureInstallInstance, getInstallInstance, markOtherInstancesStopped, readRecordsCopyStatus,
  recordRecordsCopyAdopted,
} from '../packages/db/src/environment-records';
import { getInstallIdentity } from '../packages/db/src/install-identity';
import { DATABASE_SCHEMA_VERSION } from '../packages/db/src/schema-version';
import {
  INSTALL_HEARTBEAT_INTERVAL_MS, RECORDS_COPY_RECHECK_MS, recordsCopyStorageMessage, runRecordsCopyPass,
} from '../apps/worker/src/records-copy-writer';
import {
  AnotherRunningCopyError, assertInstallMarkerAllows, readEnvironmentInstallMarker, refreshInstallMarker,
} from '../apps/worker/src/install-marker';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { GcsStructuralArtifactStore } from '../packages/gcp/src/structural-artifact-store';
import { createHarness } from './harness';

const org = DEFAULT_ORGANIZATION_ID;
const OTHER_INSTALL = '0b1d2c3e-4f50-4a6b-8c7d-9e0f1a2b3c4d';

/* ------------------------------------------------------------------------------------------------
 * A fake Cloud Storage JSON API, modelled on what storage.googleapis.com answers:
 * - object metadata `GET /storage/v1/b/<b>/o/<name>?fields=generation,updated` -> 200
 *   `{"generation":"<n>","updated":"2026-12-01T10:00:00.123Z"}` (`updated`: when that generation was written)
 *   or 404 `{"error":{"code":404,"message":"No such object: <b>/<name>"}}`;
 * - media `GET ...?alt=media&ifGenerationMatch=<n>` -> the bytes, or 412 when the generation moved on;
 * - upload `POST /upload/storage/v1/b/<b>/o?uploadType=media&name=<name>&ifGenerationMatch=<n>` -> 200
 *   `{"generation":"<n>"}`, or 412 `conditionNotMet` ("At least one of the pre-conditions you specified
 *   did not hold.") when the live generation is not `<n>` (`0`: the object must not exist);
 * - an unknown bucket -> 404 "The specified bucket does not exist.";
 * - `deny` -> 403 "<account> does not have storage.objects.create access to the Google Cloud Storage object.
 *   Permission 'storage.objects.create' denied on resource (or it may not exist)."
 * ---------------------------------------------------------------------------------------------- */

function gcsError(code: number, message: string, reason: string) {
  return Response.json({ error: { code, message, errors: [{ message, domain: 'global', reason }] } }, { status: code });
}

function fakeGcs(buckets: string[], clock: () => Date = () => new Date()) {
  const objects = new Map<string, { generation: string; bytes: Buffer; updated: string }>();
  let nextGeneration = 1_700_000_000_000_000;
  const calls: string[] = [];
  const state = {
    deny: false,
    /** The next upload is stored, but answered 503 (the answer is lost, as after a timeout). */
    loseAnswer: false,
    /** Called before an upload is applied: lets a test write "meanwhile". */
    beforeUpload: undefined as undefined | ((bucket: string, name: string) => void),
    /** Called after an object's bytes were served: lets a test write between a read and the upload that follows. */
    afterRead: undefined as undefined | ((bucket: string, name: string) => void),
  };
  const id = (bucket: string, name: string) => `${bucket}/${name}`;
  const put = (bucket: string, name: string, bytes: Buffer) => {
    const generation = String(nextGeneration++);
    objects.set(id(bucket, name), { generation, bytes, updated: clock().toISOString() });
    return generation;
  };
  const fetchImpl = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = new URL(String(input));
    const method = init?.method ?? 'GET';
    calls.push(`${method} ${url.pathname}${url.search}`);
    const match = /^\/(upload\/)?storage\/v1\/b\/([^/]+)\/o(?:\/(.+))?$/.exec(url.pathname);
    if (!match) return gcsError(400, 'Invalid request', 'invalid');
    const bucket = decodeURIComponent(match[2]);
    if (!buckets.includes(bucket)) return gcsError(404, 'The specified bucket does not exist.', 'notFound');
    if (method === 'POST' && match[1]) {
      if (state.deny) {
        return gcsError(403, "someone@example.test does not have storage.objects.create access to the Google Cloud Storage object. Permission 'storage.objects.create' denied on resource (or it may not exist).", 'forbidden');
      }
      const name = url.searchParams.get('name')!;
      state.beforeUpload?.(bucket, name);
      const live = objects.get(id(bucket, name))?.generation ?? '0';
      if (live !== url.searchParams.get('ifGenerationMatch')) {
        return gcsError(412, 'At least one of the pre-conditions you specified did not hold.', 'conditionNotMet');
      }
      const body = init?.body as Uint8Array;
      const generation = put(bucket, name, Buffer.from(body));
      if (state.loseAnswer && name.endsWith('records.json')) {
        state.loseAnswer = false;
        return gcsError(503, 'Backend Error', 'backendError');
      }
      return Response.json({ generation });
    }
    if (method === 'GET' && match[3]) {
      const name = decodeURIComponent(match[3]);
      const object = objects.get(id(bucket, name));
      if (!object) return gcsError(404, `No such object: ${bucket}/${name}`, 'notFound');
      if (url.searchParams.get('alt') === 'media') {
        const want = url.searchParams.get('ifGenerationMatch');
        if (want && want !== object.generation) {
          return gcsError(412, 'At least one of the pre-conditions you specified did not hold.', 'conditionNotMet');
        }
        const response = new Response(new Uint8Array(object.bytes));
        state.afterRead?.(bucket, name);
        return response;
      }
      const fields = (url.searchParams.get('fields') ?? 'generation').split(',');
      return Response.json(Object.fromEntries(fields.filter(field => field === 'generation' || field === 'updated')
        .map(field => [field, object[field as 'generation' | 'updated']])));
    }
    return gcsError(400, 'Unexpected request in the fake', 'invalid');
  }) as typeof fetch;
  return {
    fetchImpl, calls, state, put,
    remove: (bucket: string, name: string) => objects.delete(id(bucket, name)),
    object: (bucket: string, name: string) => objects.get(id(bucket, name)) ?? null,
    store: (bucket: string) => new GcsStructuralArtifactStore(bucket, async () => 'test-token', fetchImpl, { retryDelaysMs: [] }),
    uploads: () => calls.filter(call => call.startsWith('POST ')),
    /** Uploads of records copies only (the install marker's heartbeat is written too). */
    recordsUploads: () => calls.filter(call => call.startsWith('POST ') && call.includes('records.json')),
  };
}

/* ------------------------------------------------------------------------------------------------
 * The allow-list
 * ---------------------------------------------------------------------------------------------- */

/**
 * Every path the copy may contain (`[]` is any array element, `*` any key of a user map). Kept here,
 * independent of the code under test: a new field in the copy must be added on purpose.
 */
const ALLOWED_PATHS = new Set([
  'format', 'formatVersion', 'schemaVersion', 'installId', 'instanceId', 'writtenAt', 'stateGeneration', 'organizationId',
  'externalDatabases', 'externalDatabases[]', 'externalDatabases[].id', 'externalDatabases[].projectId',
  'externalDatabases[].region', 'externalDatabases[].instanceName',
  'environment.lastApply', 'environment.lastApply.changeId', 'environment.lastApply.completedAt',
  'resources[].trafficPaused', 'resources[].trafficPausedReason',
  'application', 'application.id', 'application.name',
  'environment', 'environment.id', 'environment.name', 'environment.protectionTier', 'environment.region',
  'environment.settings', 'environment.settings.reviewChanges', 'environment.settings.imageKeepCount',
  'environment.settings.imageKeepDays', 'environment.settings.imageCleanupDryRun',
  'environment.project', 'environment.project.cloudTargetId', 'environment.project.projectId',
  'environment.state', 'environment.state.bucket', 'environment.state.source', 'environment.state.prefix',
  'resources', 'resources[]', 'resources[].id', 'resources[].type', 'resources[].name', 'resources[].computeDriver',
  'resources[].status', 'resources[].adoption', 'resources[].deploymentSource',
  // Specs (the same for the applied spec).
  ...['spec', 'appliedSpec'].flatMap(spec => [
    `resources[].${spec}`,
    ...[
      // service
      'externalDatabaseIds', 'externalDatabaseIds[]', 'name', 'port', 'cpuPreset', 'memoryPreset', 'maxConcurrency',
      'requestTimeoutSeconds', 'minInstances', 'maxInstances', 'ingress', 'allowUnauthenticated', 'env', 'env[]',
      'env[].name', 'env[].value', 'invokers', 'invokers[]', 'ownUrlEnv', 'ownUrlEnv[]', 'cpuAlwaysAllocated', 'computeDriver',
      'domains', 'domains[]', 'firewall', 'firewall.rules', 'firewall.rules[]', 'firewall.rules[].action', 'firewall.rules[].match',
      'firewall.rules[].ranges', 'firewall.rules[].ranges[]', 'firewall.rules[].countries', 'firewall.rules[].countries[]',
      'firewall.otherwise', 'firewall.rateLimit', 'cdn', 'cdn.cache', 'cdn.lifetime',
      // job
      'command', 'command[]', 'args', 'args[]', 'schedule', 'timeZone', 'maxRetries', 'taskTimeoutSeconds',
      // database
      'databaseFlags', 'databaseFlags.*', 'deletionProtection', 'readReplicas', 'readReplicas[]', 'readReplicas[].name',
      'readReplicas[].region', 'readReplicas[].tierPreset', 'readReplicas[].storageGb', 'readReplicas[].availabilityType',
      'postgresVersion', 'mysqlVersion', 'tierPreset', 'storageGb', 'privateNetworking', 'boundWorkloads', 'boundWorkloads[]',
      'availabilityType', 'preferredZone', 'backupEnabled', 'backupStartTime', 'backupRetention', 'backupRetentionCount',
      'pointInTimeRecovery', 'diskAutoresize', 'diskAutoresizeLimitGb', 'iamAuthEnabled', 'maxConnections',
      'logMinDurationMs', 'pgStatStatements',
      // secret (never its value)
      'variables', 'variables.*', 'hasValue', 'version',
      // bucket
      'storageClass', 'labels', 'labels.*', 'versioning', 'publicAccessPrevention', 'lifecycle',
      'lifecycle.deleteAfterDays', 'lifecycle.noncurrentVersionsToKeep',
    ].map(field => `resources[].${spec}.${field}`),
  ]),
  'resources[].adoption.identity', 'resources[].adoption.identity.projectId', 'resources[].adoption.identity.region',
  'resources[].adoption.identity.nativeName', 'resources[].adoption.adoptedAt', 'resources[].adoption.dependencies',
  'resources[].adoption.dependencies[]', 'resources[].adoption.dependencies[].resourceType',
  'resources[].adoption.dependencies[].nativeName', 'resources[].adoption.dependencies[].resolution',
  'resources[].adoption.dependencies[].externalResourceId', 'resources[].adoption.limitations',
  'resources[].adoption.limitations[]', 'resources[].adoption.limitations[].field',
  'resources[].adoption.limitations[].severity', 'resources[].adoption.limitations[].explanation',
  ...['sourceType', 'repo', 'branch', 'buildStrategy', 'automaticDeploy', 'webhookMode', 'pushDetection',
    'githubInstallationId', 'githubRepositoryId', 'preDeployMigrationJobId', 'image']
    .map(field => `resources[].deploymentSource.${field}`),
]);

const USER_MAPS = /\.(databaseFlags|labels|variables)$/;

function paths(value: unknown, at = ''): string[] {
  if (Array.isArray(value)) return [at, ...value.flatMap(item => paths(item, `${at}[]`))];
  if (value && typeof value === 'object') {
    const own = at ? [at] : [];
    return [...own, ...Object.entries(value).flatMap(([key, inner]) =>
      paths(inner, at ? `${at}.${USER_MAPS.test(at) ? '*' : key}` : key))];
  }
  return [at];
}

const SECRET = 'do-not-copy-this-value';
const EXT_DB = 'abababab-abab-4bab-8bab-abababababab';
const INSTANCE = 'cdcdcdcd-cdcd-4dcd-8dcd-cdcdcdcdcdcd';

/** Every column the database has for an environment, filled in, plus fields that must never be copied. */
function fullyPopulatedSource(): EnvironmentRecordsSource {
  const junk = { token: SECRET, password: SECRET, accessKey: SECRET, privateKey: SECRET, sessionCookie: SECRET, email: 'person@example.test' };
  const env = [{ name: 'MODE', value: 'production', secret: SECRET }];
  return {
    installId: '11111111-1111-4111-8111-111111111111',
    instanceId: INSTANCE,
    schemaVersion: 60,
    writtenAt: new Date('2026-12-01T10:00:00Z'),
    stateGeneration: '1700000000000123',
    organizationId: org,
    externalDatabases: [
      { id: EXT_DB, projectId: 'shop-data-1', region: 'europe-west1', instanceName: 'legacy-pg', ...{ password: SECRET } },
      // Not named by any spec: left out.
      { id: 'efefefef-efef-4fef-8fef-efefefefefef', projectId: 'shop-data-1', region: 'europe-west1', instanceName: 'unused' },
    ],
    application: { id: '22222222-2222-4222-8222-222222222222', name: 'Shop', ...junk } as EnvironmentRecordsSource['application'],
    environment: {
      id: '33333333-3333-4333-8333-333333333333', name: 'prod', protectionTier: 'protected', reviewChanges: true,
      imageKeepCount: 7, imageKeepDays: 14, imageCleanupDryRun: true,
      lastApply: { changeId: 'dededede-dede-4ede-8ede-dededededede', completedAt: new Date('2026-11-30T09:00:00Z') }, ...junk,
    } as EnvironmentRecordsSource['environment'],
    cloudTarget: {
      id: '44444444-4444-4444-8444-444444444444', projectId: 'shop-prod-1', defaultRegion: 'europe-west1',
      stateBucket: 'shop-prod-1-records', stateBucketSource: 'project', ...junk,
    } as EnvironmentRecordsSource['cloudTarget'],
    resources: [
      {
        id: '55555555-5555-4555-8555-555555555555', resourceType: 'service', name: 'api', computeDriver: 'cloud_run', status: 'healthy',
        trafficPaused: true, trafficPausedReason: 'Paused while a release is checked.',
        spec: {
          externalDatabaseIds: [EXT_DB], name: 'api', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', maxConcurrency: 80,
          requestTimeoutSeconds: 300, minInstances: 0, maxInstances: 3, ingress: 'public', allowUnauthenticated: true,
          env, invokers: ['worker'], ownUrlEnv: ['N8N_WEBHOOK_URL'], cpuAlwaysAllocated: true, computeDriver: 'cloud_run', ...junk,
          domains: ['www.example.com'],
          firewall: {
            rules: [{ action: 'block', match: 'ip', ranges: ['198.51.100.0/24'], ...junk }, { action: 'allow', match: 'country', countries: ['RO'] }],
            otherwise: 'block', rateLimit: 600, ...junk,
          },
          cdn: { cache: 'static', lifetime: 600, ...junk },
        },
        appliedSpec: { name: 'api', port: 8080, env, ...junk },
        adoption: {
          identity: { projectId: 'shop-prod-1', region: 'europe-west1', nativeName: 'api', ...junk }, adoptedAt: '2026-11-01T00:00:00Z',
          dependencies: [{ resourceType: 'secret', nativeName: 'db-password', resolution: 'resolved', externalResourceId: 'x', consoleUrl: 'https://console', ...junk }],
          limitations: [{ field: 'vpcAccess', severity: 'preserved', explanation: 'Kept as it is.', ...junk }], ...junk,
        },
        deploymentSource: {
          sourceType: 'git_cloud_build', repo: 'acme/shop', branch: 'main', buildStrategy: 'dockerfile', automaticDeploy: true,
          pushDetection: 'poll', githubInstallationId: '123', githubRepositoryId: '456',
          preDeployMigrationJobId: '66666666-6666-4666-8666-666666666666', ...junk,
          // What deployment_sources keeps next to the config must never reach the copy either.
          protectedAuthorization: { approvedBy: 'person@example.test' }, lastWebhookDelivery: { signature: SECRET },
        },
      },
      {
        id: '66666666-6666-4666-8666-666666666666', resourceType: 'job', name: 'migrate', computeDriver: 'cloud_run', status: 'pending',
        spec: {
          externalDatabaseIds: [], name: 'migrate', computeDriver: 'cloud_run', command: ['npm'], args: ['run', 'migrate'],
          schedule: '0 * * * *', timeZone: 'Europe/Berlin', cpuPreset: '1', memoryPreset: '512Mi', env, maxRetries: 1, taskTimeoutSeconds: 600, ...junk,
        },
        appliedSpec: null, adoption: null,
        deploymentSource: { sourceType: 'image_digest', image: 'europe-west1-docker.pkg.dev/p/r/i@sha256:abc', ...junk },
      },
      {
        id: '77777777-7777-4777-8777-777777777777', resourceType: 'database', name: 'main', computeDriver: null, status: 'healthy',
        spec: {
          databaseFlags: { 'max_connections': '100' }, deletionProtection: true,
          readReplicas: [{ name: 'r1', region: 'europe-west4', tierPreset: 'small', storageGb: 10, availabilityType: 'ZONAL', ...junk }],
          name: 'main', postgresVersion: 'POSTGRES_16', tierPreset: 'small', storageGb: 10, privateNetworking: true,
          boundWorkloads: ['api'], availabilityType: 'REGIONAL', preferredZone: 'europe-west1-b', backupEnabled: true,
          backupStartTime: '03:00', backupRetention: 7, backupRetentionCount: 7, pointInTimeRecovery: true, diskAutoresize: true,
          diskAutoresizeLimitGb: 100, iamAuthEnabled: true, maxConnections: 100, logMinDurationMs: 500, pgStatStatements: true,
          rootPassword: SECRET, ...junk,
        },
        appliedSpec: null, adoption: { identity: { projectId: 'x', region: 'y', nativeName: 'z' } }, deploymentSource: null,
      },
      {
        id: '88888888-8888-4888-8888-888888888888', resourceType: 'secret', name: 'db-password', computeDriver: null, status: 'healthy',
        spec: { name: 'db-password', boundWorkloads: ['api'], variables: { api: 'DB_PASS' }, hasValue: true, version: '3', value: SECRET, ...junk },
        appliedSpec: { name: 'db-password', boundWorkloads: ['api'], hasValue: true, version: '3', value: SECRET },
        adoption: null, deploymentSource: null,
      },
      {
        id: '99999999-9999-4999-8999-999999999999', resourceType: 'bucket', name: 'uploads', computeDriver: null, status: 'failed',
        spec: {
          name: 'uploads', storageClass: 'STANDARD', boundWorkloads: ['api'], labels: { team: 'shop' }, versioning: true,
          publicAccessPrevention: 'enforced', lifecycle: { deleteAfterDays: 30, noncurrentVersionsToKeep: 3, ...junk }, ...junk,
        },
        appliedSpec: null, adoption: null, deploymentSource: null,
      },
      {
        id: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', resourceType: 'schedule', name: 'not-a-managed-kind', computeDriver: null,
        status: 'healthy', spec: { name: 'x' }, appliedSpec: null, adoption: null, deploymentSource: null,
      },
    ],
  };
}

describe('the records copy format', () => {
  test('a copy built from a fully populated environment holds only allow-listed fields', () => {
    const records = buildEnvironmentRecords(fullyPopulatedSource());
    const found = [...new Set(paths(records))];
    expect(found.filter(path => !ALLOWED_PATHS.has(path))).toEqual([]);
    const bytes = serializeEnvironmentRecords(records).toString('utf8');
    expect(bytes).not.toContain(SECRET);
    expect(bytes).not.toContain('example.test');
    expect(bytes).not.toContain('console');
    // Everything that is needed to recreate the environment is there.
    expect(records).toMatchObject({
      format: ENVIRONMENT_RECORDS_FORMAT, formatVersion: ENVIRONMENT_RECORDS_FORMAT_VERSION, schemaVersion: 60,
      installId: '11111111-1111-4111-8111-111111111111', writtenAt: '2026-12-01T10:00:00.000Z', organizationId: org,
      application: { id: '22222222-2222-4222-8222-222222222222', name: 'Shop' },
      environment: {
        name: 'prod', protectionTier: 'protected', region: 'europe-west1',
        settings: { reviewChanges: true, imageKeepCount: 7, imageKeepDays: 14, imageCleanupDryRun: true },
        project: { cloudTargetId: '44444444-4444-4444-8444-444444444444', projectId: 'shop-prod-1' },
        state: { bucket: 'shop-prod-1-records', source: 'project', prefix: `soldeck/${org}/33333333-3333-4333-8333-333333333333` },
      },
    });
    expect(records.resources.map(resource => `${resource.type}:${resource.name}`))
      .toEqual(['bucket:uploads', 'database:main', 'job:migrate', 'secret:db-password', 'service:api']);
    const api = records.resources.find(resource => resource.name === 'api')!;
    expect(api.spec.env).toEqual([{ name: 'MODE', value: 'production' }]);
    expect(api.deploymentSource).toEqual({
      sourceType: 'git_cloud_build', repo: 'acme/shop', branch: 'main', buildStrategy: 'dockerfile', automaticDeploy: true,
      pushDetection: 'poll', githubInstallationId: '123', githubRepositoryId: '456',
      preDeployMigrationJobId: '66666666-6666-4666-8666-666666666666',
    });
    expect(api.adoption?.identity).toEqual({ projectId: 'shop-prod-1', region: 'europe-west1', nativeName: 'api' });
    // Only a service can be adopted.
    expect(records.resources.find(resource => resource.type === 'database')!.adoption).toBeNull();
    expect(records.resources.find(resource => resource.type === 'secret')!.spec).toEqual(
      { name: 'db-password', boundWorkloads: ['api'], variables: { api: 'DB_PASS' }, hasValue: true, version: '3' });
    // Who wrote it, against which state, and what a rebuild elsewhere needs to map and keep.
    expect(records).toMatchObject({
      instanceId: INSTANCE, stateGeneration: '1700000000000123',
      environment: { lastApply: { changeId: 'dededede-dede-4ede-8ede-dededededede', completedAt: '2026-11-30T09:00:00.000Z' } },
      externalDatabases: [{ id: EXT_DB, projectId: 'shop-data-1', region: 'europe-west1', instanceName: 'legacy-pg' }],
    });
    expect(api).toMatchObject({ trafficPaused: true, trafficPausedReason: 'Paused while a release is checked.' });
    // Only a service's traffic can be paused.
    expect(records.resources.filter(resource => resource.trafficPaused).map(resource => resource.name)).toEqual(['api']);
  });

  test('a known field with a value of the wrong type is dropped and reported, never silently', () => {
    const source = fullyPopulatedSource();
    (source.resources[0].spec as Record<string, unknown>).port = '8080';
    (source.resources[0].spec as Record<string, unknown>).invokers = ['worker', 7];
    const dropped: string[] = [];
    const records = buildEnvironmentRecords(source, { dropped: path => dropped.push(path) });
    expect(records.resources.find(resource => resource.name === 'api')!.spec.port).toBeUndefined();
    expect(dropped).toEqual(['service api: spec.port', 'service api: spec.invokers[1]']);
    // Fields that are not known are dropped by design and not reported (the allow-list).
    expect(buildEnvironmentRecords(fullyPopulatedSource(), { dropped: path => { throw new Error(path); } })).toBeTruthy();
  });

  test('the fields of the copy are pinned to the records format version: a new field needs a new version', () => {
    // When this fails because a field was added to (or removed from) the copy, raise
    // ENVIRONMENT_RECORDS_FORMAT_VERSION in packages/core/src/project-records.ts and add the new
    // digest for the new version here. An older Soldeck then refuses the newer copy instead of
    // dropping the new field without a word.
    const pinned: Record<number, string> = {
      1: '13a6ea2a59a07819e7ec1d374c35ad17d9a45eaede0c4a32117add1b27687ffc',
      // A Secret's chosen variable names (`variables`) and a Service's CPU always allocated (`cpuAlwaysAllocated`).
      2: '7922f8209f8ee40d140d6588eae57922fd60189d4f2e6f1b8c99f7d1c7857190',
      // The variables that get a Service's own address (`ownUrlEnv`).
      3: '2eba322aaac5fa8e048ccdc08e7222a09a4bb49f3f45ad53a652e5152f8d4997',
      // A Service's domains on the load balancer (`domains`) and their Cloud DNS zone (`dnsZone`).
      4: 'f2056b5933a277528cf1cb4e8c45aab4441065f476325691cc1337e15d7f46f6',
      // Whether a Service answers only on its domains (`domainsOnly`).
      5: '93c0e47ab43f2c6ada0b9ae69c1d465851bcbb39f19cef72ab29c561d92d3744',
      // Topics (`topic`): their publishers, push targets and pullers.
      6: '8265874a8b5364cae8e1a21beddf1dc6da563de76eead4ea14db679dc8c0b044',
      // A MySQL database's version (`mysqlVersion`).
      7: '629bf2a6a6b47e548c644975012a901af9c13440f0cb01d795abc5deac0c00cd',
      // A Job schedule's time zone (`timeZone`). Version 8 also brings the large and xlarge database
      // sizes and the bigger CPU and memory sizes, which an older Soldeck could not rebuild.
      8: '6bc7ab4616142db3cbbcdbf1340c0f3ac8b07d243bfc903febb83aed8b68fec5',
      // Alerts (`alert`): what each watches, its threshold and path, and who it emails.
      9: 'ab9676f0c4812cd424492a9cdbdbe8b665c9b7d6b03d4091a7fa6a0aeb172afe',
      // A Service's firewall rules (`firewall`): its rules, what happens to everything else, and its rate limit.
      10: '625ce873ab2f52c74e12df5ce3c3c04c770dd7a6c7dae7afdcb91815061ec7bd',
      // Caching on a Service's domains (`cdn`): what is cached, and how long a copy is kept.
      11: 'ee0ef30a9081643b16e782c412e6539a2c3dfb319b551deaeba243cb25a17eed',
    };
    const digest = createHash('sha256').update(JSON.stringify({
      fields: environmentRecordsFieldPaths(), copy: [...ALLOWED_PATHS].sort(),
    })).digest('hex');
    expect({ version: ENVIRONMENT_RECORDS_FORMAT_VERSION, digest }).toEqual({ version: ENVIRONMENT_RECORDS_FORMAT_VERSION, digest: pinned[ENVIRONMENT_RECORDS_FORMAT_VERSION] });
  });

  test('the content hash ignores the time written, the writing database and the state generation, and nothing else', () => {
    const one = buildEnvironmentRecords(fullyPopulatedSource());
    const later = buildEnvironmentRecords({
      ...fullyPopulatedSource(), writtenAt: new Date('2027-01-01T00:00:00Z'), instanceId: randomUUID(), stateGeneration: '42',
    });
    expect(environmentRecordsContentHash(later)).toBe(environmentRecordsContentHash(one));
    const paused = fullyPopulatedSource();
    paused.resources[0].trafficPaused = false;
    expect(environmentRecordsContentHash(buildEnvironmentRecords(paused))).not.toBe(environmentRecordsContentHash(one));
    const changed = fullyPopulatedSource();
    (changed.resources[0].spec as { maxInstances: number }).maxInstances = 4;
    expect(environmentRecordsContentHash(buildEnvironmentRecords(changed))).not.toBe(environmentRecordsContentHash(one));
    const otherKeyOrder = fullyPopulatedSource();
    otherKeyOrder.resources.reverse();
    expect(environmentRecordsContentHash(buildEnvironmentRecords(otherKeyOrder))).toBe(environmentRecordsContentHash(one));
  });

  test('reading a copy gives back what was written, and drops a field added by hand', () => {
    const records = buildEnvironmentRecords(fullyPopulatedSource());
    const bytes = serializeEnvironmentRecords(records);
    expect(parseEnvironmentRecords(bytes)).toEqual(records);
    const edited = JSON.parse(bytes.toString('utf8'));
    edited.resources[0].spec.token = SECRET;
    edited.extra = SECRET;
    expect(JSON.stringify(parseEnvironmentRecords(JSON.stringify(edited)))).not.toContain(SECRET);
  });

  test('a MySQL database keeps its version through the copy, and is still no PostgreSQL database when read back', () => {
    const source = fullyPopulatedSource();
    const database = source.resources.find(resource => resource.resourceType === 'database')! as { spec: Record<string, unknown>; appliedSpec: unknown };
    const { postgresVersion: _postgres, databaseFlags: _flags, logMinDurationMs: _log, pgStatStatements: _pg, ...rest } = database.spec;
    database.spec = { ...rest, mysqlVersion: 'MYSQL_8_4' };
    database.appliedSpec = { ...rest, mysqlVersion: 'MYSQL_8_0' };
    const read = parseEnvironmentRecords(serializeEnvironmentRecords(buildEnvironmentRecords(source)));
    const copied = read.resources.find(resource => resource.type === 'database')!;
    expect(copied.spec).toMatchObject({ mysqlVersion: 'MYSQL_8_4' });
    expect(copied.spec).not.toHaveProperty('postgresVersion');
    expect(copied.appliedSpec).toMatchObject({ mysqlVersion: 'MYSQL_8_0' });
  });

  test('reading refuses a newer format, a newer schema and anything that is not a copy, in a plain sentence', () => {
    const records = buildEnvironmentRecords(fullyPopulatedSource());
    const refusal = (input: unknown, options = {}) => {
      try {
        parseEnvironmentRecords(input, options);
      } catch (error) {
        expect(error).toBeInstanceOf(EnvironmentRecordsError);
        return { code: (error as EnvironmentRecordsError).code, message: (error as Error).message };
      }
      throw new Error('not refused');
    };
    expect(refusal({ ...records, formatVersion: ENVIRONMENT_RECORDS_FORMAT_VERSION + 1 })).toEqual({
      code: 'newer_format',
      message: `This records copy was written by a newer version of Soldeck (records format ${ENVIRONMENT_RECORDS_FORMAT_VERSION + 1}; this version reads up to ${ENVIRONMENT_RECORDS_FORMAT_VERSION}). Update Soldeck, then try again.`,
    });
    expect(refusal(records, { currentSchemaVersion: 59 })).toEqual({
      code: 'newer_schema',
      message: 'This records copy was written by a newer version of Soldeck (database schema 60; this install has 59). Update Soldeck, then try again.',
    });
    expect(parseEnvironmentRecords(records, { currentSchemaVersion: 60 }).schemaVersion).toBe(60);
    expect(refusal('{not json')).toMatchObject({ code: 'not_records' });
    expect(refusal({ installId: records.installId })).toMatchObject({ code: 'not_records' });
    expect(refusal({ ...records, environment: { ...records.environment, id: 'nope' } })).toMatchObject({ code: 'invalid' });
    expect(refusal({ ...records, environment: { ...records.environment, state: { ...records.environment.state, prefix: 'soldeck/x/y' } } }))
      .toMatchObject({ code: 'invalid' });
  });

  test('the object lives next to the state and the install marker', () => {
    expect(environmentRecordsKey({ organizationId: org, environmentId: 'e1' })).toBe(`soldeck/${org}/e1/records.json`);
    expect(environmentRecordsKey({ organizationId: org, environmentId: 'e1' }).replace('records.json', 'install.json'))
      .toBe(environmentInstallMarkerKey({ organizationId: org, environmentId: 'e1' }));
  });

  test('a storage failure is explained with its real reason and fix', () => {
    expect(recordsCopyStorageMessage('b1', new Error('Structural artifact storage write failed. GCS upload returned HTTP 403.')))
      .toMatch(/^The signed-in Google account may not write to gs:\/\/b1 \(Cloud Storage answered 403\)\. Give it storage\.objects\.get and storage\.objects\.create/);
    expect(recordsCopyStorageMessage('b1', new Error('Structural artifact storage write failed. GCS upload returned HTTP 404.')))
      .toMatch(/^The records bucket gs:\/\/b1 was not found \(Cloud Storage answered 404\)/);
    expect(recordsCopyStorageMessage('b1', new Error('Structural artifact storage write failed. GCS upload returned HTTP 503 (after 6 attempts).')))
      .toBe('Cloud Storage could not save it (write failed. GCS upload returned HTTP 503 (after 6 attempts)). Soldeck tries again.');
  });
});

describe("the install marker and this database's instance", () => {
  const install = '11111111-1111-4111-8111-111111111111';
  const scope = { organizationId: org, environmentId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa', installId: install, ownPreviousInstallIds: [] };
  const mine = { instanceId: INSTANCE, replaceOthersBefore: null };

  test("an apply writes this database's instance and the time seen; another running copy is refused before an apply", async () => {
    let time = new Date('2026-12-01T10:00:00Z');
    const store = new InMemoryStructuralArtifactStore(undefined, () => time);
    expect(await refreshInstallMarker(store, { ...scope, instance: mine }, time)).toBe('written');
    expect(await readEnvironmentInstallMarker(store, scope)).toMatchObject({
      instanceId: INSTANCE, lastSeenAt: time.toISOString(), updated: time.toISOString(),
    });
    await expect(assertInstallMarkerAllows(store, { ...scope, instance: mine })).resolves.toBeUndefined();
    // Another database with the same install id applies: this one refuses, and does not overwrite its marker.
    const other = { instanceId: randomUUID(), replaceOthersBefore: null };
    time = new Date('2026-12-01T11:00:00Z');
    await expect(assertInstallMarkerAllows(store, { ...scope, instance: other })).rejects.toBeInstanceOf(AnotherRunningCopyError);
    expect(await refreshInstallMarker(store, { ...scope, instance: other }, time)).toBe('other_running_copy');
    // A database that took over after the marker was written replaces it.
    const tookOver = { ...other, replaceOthersBefore: new Date('2026-12-01T10:30:00Z') };
    await expect(assertInstallMarkerAllows(store, { ...scope, instance: tookOver })).resolves.toBeUndefined();
    expect(await refreshInstallMarker(store, { ...scope, instance: tookOver }, time)).toBe('refreshed');
    expect((await readEnvironmentInstallMarker(store, scope)).instanceId).toBe(other.instanceId);
    // Without an instance (callers that do not know it), the marker keeps the instance it had.
    expect(await refreshInstallMarker(store, scope, time)).toBe('refreshed');
    expect((await readEnvironmentInstallMarker(store, scope)).instanceId).toBe(other.instanceId);
  });
});

/* ------------------------------------------------------------------------------------------------
 * The writer, against a database and the fake Cloud Storage
 * ---------------------------------------------------------------------------------------------- */

describe('the records writer', () => {
  type Harness = Awaited<ReturnType<typeof createHarness>>;
  let harness: Harness;
  let clock = new Date('2026-12-01T10:00:00Z');
  const now = () => clock;
  const BUCKET = 'records-test-bucket';
  let gcs: ReturnType<typeof fakeGcs>;

  beforeAll(async () => {
    harness = await createHarness();
  });
  afterAll(async () => {
    await harness?.close();
  });

  async function environment(options: { bucket?: string | null } = {}) {
    const projectId = `rc-${randomUUID().slice(0, 8)}`;
    const target = await harness.targets.register({ projectId, displayName: projectId, defaultRegion: 'europe-west1' });
    if (options.bucket !== null) {
      await harness.pool.query(`UPDATE cloud_targets SET state_bucket = $2, state_bucket_source = 'project' WHERE id = $1`,
        [target.id, options.bucket ?? BUCKET]);
    }
    const store = applications(harness.pool, org);
    const app = await store.createApplication({ name: `App ${randomUUID().slice(0, 6)}` });
    const env = await store.createEnvironment(app.id, { name: 'dev', cloudTargetId: target.id, protectionTier: 'standard' });
    const { rows: [service] } = await harness.pool.query<{ id: string }>(`
      INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, compute_driver, spec, status)
      VALUES ($1, $2, 'service', 'api', 'cloud_run', $3, 'healthy') RETURNING id`,
    [org, env.id, JSON.stringify({
      name: 'api', port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 1, ingress: 'private',
      computeDriver: 'cloud_run', env: [{ name: 'MODE', value: 'dev' }],
    })]);
    await harness.pool.query(`INSERT INTO deployment_sources (organization_id, environment_id, managed_resource_id, config, protected_authorization)
      VALUES ($1, $2, $3, $4, $5)`, [org, env.id, service.id,
      JSON.stringify({ sourceType: 'git_cloud_build', repo: 'acme/shop', branch: 'main', buildStrategy: 'dockerfile' }),
      JSON.stringify({ approvedBy: 'person@example.test', token: SECRET })]);
    return { target, app, env, serviceId: service.id, key: environmentRecordsKey({ organizationId: org, environmentId: env.id }) };
  }

  function pass(environmentIds: string[]) {
    return runRecordsCopyPass({ pool: harness.pool, storeFor: gcs.store, now }, { environmentIds });
  }

  test('the first pass writes the copy of every environment (the upgrade backfill), then skips unchanged records', async () => {
    gcs = fakeGcs([BUCKET]);
    const one = await environment();
    const two = await environment();
    // Nothing recorded yet, as after the upgrade that created the status table.
    expect((await harness.pool.query('SELECT 1 FROM environment_records_copies WHERE environment_id = ANY($1::uuid[])',
      [[one.env.id, two.env.id]])).rowCount).toBe(0);

    const first = await pass([one.env.id, two.env.id]);
    expect([...first.outcomes.values()]).toEqual(['written', 'written']);
    expect(gcs.recordsUploads()).toHaveLength(2);
    // Created only if absent: ifGenerationMatch=0 (the records and the marker with its heartbeat).
    expect(gcs.uploads()).toHaveLength(4);
    expect(gcs.uploads().every(call => call.includes('ifGenerationMatch=0'))).toBe(true);
    const written = parseEnvironmentRecords(gcs.object(BUCKET, one.key)!.bytes, { currentSchemaVersion: DATABASE_SCHEMA_VERSION });
    const install = await getInstallIdentity(harness.pool);
    expect(written).toMatchObject({
      installId: install.installId, schemaVersion: DATABASE_SCHEMA_VERSION, organizationId: org,
      application: { id: one.app.id }, environment: { id: one.env.id, state: { bucket: BUCKET, source: 'project' } },
      resources: [{ type: 'service', name: 'api', spec: { env: [{ name: 'MODE', value: 'dev' }] },
        deploymentSource: { repo: 'acme/shop', branch: 'main' } }],
    });
    expect(gcs.object(BUCKET, one.key)!.bytes.toString()).not.toContain(SECRET);
    expect(await readRecordsCopyStatus(harness.pool, org, one.env.id)).toEqual({
      state: 'saved', location: `gs://${BUCKET}/${one.key}`, writtenAt: clock.toISOString(), problem: null, failures: 0,
    });

    // Unchanged: no Google call at all.
    const callsBefore = gcs.calls.length;
    clock = new Date(clock.getTime() + 60_000);
    const second = await pass([one.env.id, two.env.id]);
    expect([...second.outcomes.values()]).toEqual(['unchanged', 'unchanged']);
    expect(gcs.calls.length).toBe(callsBefore);
  });

  test('at worker start every copy is checked in its bucket: a deleted copy is written again, an intact one is not', async () => {
    gcs = fakeGcs([BUCKET]);
    const kept = await environment();
    const deleted = await environment();
    await pass([kept.env.id, deleted.env.id]);
    gcs.remove(BUCKET, deleted.key);
    // An ordinary pass trusts the database.
    expect([...(await pass([kept.env.id, deleted.env.id])).outcomes.values()]).toEqual(['unchanged', 'unchanged']);
    const uploads = gcs.recordsUploads().length;
    const started = await runRecordsCopyPass({ pool: harness.pool, storeFor: gcs.store, now },
      { environmentIds: [kept.env.id, deleted.env.id], verify: true });
    expect(started.outcomes.get(kept.env.id)).toBe('unchanged');
    expect(started.outcomes.get(deleted.env.id)).toBe('written');
    expect(gcs.recordsUploads().length).toBe(uploads + 1);
    expect(gcs.object(BUCKET, deleted.key)).not.toBeNull();
  });

  test('a committed change is written once, at the generation last read', async () => {
    gcs = fakeGcs([BUCKET]);
    const one = await environment();
    await pass([one.env.id]);
    const before = gcs.object(BUCKET, one.key)!;
    await harness.pool.query(`UPDATE managed_resources SET spec = jsonb_set(spec, '{maxInstances}', '5') WHERE id = $1`, [one.serviceId]);
    await harness.pool.query(`UPDATE deployment_sources SET config = jsonb_set(config, '{branch}', '"release"') WHERE managed_resource_id = $1`, [one.serviceId]);
    await harness.pool.query(`UPDATE applications SET name = name || ' renamed' WHERE id = $1`, [one.app.id]);
    const result = await pass([one.env.id]);
    expect(result.outcomes.get(one.env.id)).toBe('written');
    const uploads = gcs.recordsUploads();
    expect(uploads).toHaveLength(2);
    expect(uploads[1]).toContain(`ifGenerationMatch=${before.generation}`);
    const after = parseEnvironmentRecords(gcs.object(BUCKET, one.key)!.bytes);
    expect(after.resources[0].spec.maxInstances).toBe(5);
    expect(after.resources[0].deploymentSource).toMatchObject({ branch: 'release' });
    expect(after.application.name).toMatch(/ renamed$/);
  });

  test('a write that loses the race (412) reads again, and never overwrites what another writer put there', async () => {
    gcs = fakeGcs([BUCKET], now);
    const one = await environment();
    await pass([one.env.id]);
    await harness.pool.query(`UPDATE managed_resources SET spec = jsonb_set(spec, '{maxInstances}', '7') WHERE id = $1`, [one.serviceId]);
    // Someone writes the same install's copy between our read and our upload (another database of
    // this install, or a restored one): our upload gets 412, the object is read again, and since
    // this database did not write what is there now, it is left alone.
    let raced = false;
    gcs.state.beforeUpload = (bucket, name) => {
      if (raced || name !== one.key) return;
      raced = true;
      const current = parseEnvironmentRecords(gcs.object(bucket, name)!.bytes);
      gcs.put(bucket, name, serializeEnvironmentRecords({ ...current, application: { ...current.application, name: 'meanwhile' } }));
    };
    const result = await pass([one.env.id]);
    gcs.state.beforeUpload = undefined;
    expect(result.outcomes.get(one.env.id)).toBe('copy_newer_than_database');
    expect(gcs.recordsUploads()).toHaveLength(2);
    expect(gcs.recordsUploads()[1]).toContain('ifGenerationMatch=');
    expect(parseEnvironmentRecords(gcs.object(BUCKET, one.key)!.bytes).application.name).toBe('meanwhile');
    expect((await readRecordsCopyStatus(harness.pool, org, one.env.id))!.problem).toMatchObject({ code: 'copy_newer_than_database' });

    // An upload that landed but whose answer was lost: the object holds this database's records
    // (its pending hash) at a generation it never saw. It is still this database's own copy.
    const other = await environment();
    await pass([other.env.id]);
    await harness.pool.query(`UPDATE managed_resources SET spec = jsonb_set(spec, '{maxInstances}', '8') WHERE id = $1`, [other.serviceId]);
    gcs.state.loseAnswer = true;
    expect((await pass([other.env.id])).outcomes.get(other.env.id)).toBe('storage');
    expect(parseEnvironmentRecords(gcs.object(BUCKET, other.key)!.bytes).resources[0].spec.maxInstances).toBe(8);
    await harness.pool.query(`UPDATE managed_resources SET spec = jsonb_set(spec, '{maxInstances}', '9') WHERE id = $1`, [other.serviceId]);
    clock = new Date(clock.getTime() + 61_000);
    expect((await pass([other.env.id])).outcomes.get(other.env.id)).toBe('written');
    expect(parseEnvironmentRecords(gcs.object(BUCKET, other.key)!.bytes).resources[0].spec.maxInstances).toBe(9);
    expect(await readRecordsCopyStatus(harness.pool, org, other.env.id)).toMatchObject({ state: 'saved', problem: null });
  });

  test('a storage failure is recorded, retried later, and then written', async () => {
    gcs = fakeGcs([BUCKET], now);
    const one = await environment();
    await pass([one.env.id]);
    await harness.pool.query(`UPDATE managed_resources SET spec = jsonb_set(spec, '{maxInstances}', '8') WHERE id = $1`, [one.serviceId]);
    gcs.state.deny = true;
    const losing = await pass([one.env.id]);
    expect(losing.outcomes.get(one.env.id)).toBe('storage');
    expect(losing.failures).toHaveLength(1);
    expect(await readRecordsCopyStatus(harness.pool, org, one.env.id)).toMatchObject({ state: 'problem', failures: 1, problem: { code: 'storage' } });
    gcs.state.deny = false;
    // Not before the retry time; then it is written.
    expect((await pass([one.env.id])).outcomes.get(one.env.id)).toBe('waiting_retry');
    clock = new Date(clock.getTime() + 61_000);
    expect((await pass([one.env.id])).outcomes.get(one.env.id)).toBe('written');
    expect(await readRecordsCopyStatus(harness.pool, org, one.env.id)).toMatchObject({ state: 'saved', problem: null, failures: 0 });
  });

  test('another install that writes between our read and our upload is never overwritten', async () => {
    gcs = fakeGcs([BUCKET]);
    const one = await environment();
    await pass([one.env.id]);
    await harness.pool.query(`UPDATE managed_resources SET spec = jsonb_set(spec, '{maxInstances}', '9') WHERE id = $1`, [one.serviceId]);
    const theirs = parseEnvironmentRecords(gcs.object(BUCKET, one.key)!.bytes);
    const theirBytes = serializeEnvironmentRecords({ ...theirs, installId: OTHER_INSTALL });
    let raced = false;
    gcs.state.afterRead = (bucket, name) => {
      if (raced || name !== one.key) return;
      raced = true;
      gcs.put(bucket, name, theirBytes);
    };
    const result = await pass([one.env.id]);
    gcs.state.afterRead = undefined;
    expect(result.outcomes.get(one.env.id)).toBe('other_install_records');
    expect(gcs.object(BUCKET, one.key)!.bytes.equals(theirBytes)).toBe(true);
  });

  test('an environment that is a copy, or whose marker or records belong to another install, is never written', async () => {
    gcs = fakeGcs([BUCKET]);
    // A copied database: the environment was created under another install id.
    const copied = await environment();
    await harness.pool.query('UPDATE environments SET install_id = $2 WHERE organization_id = $1 AND id = $3', [org, OTHER_INSTALL, copied.env.id]);
    // The state marker names another install.
    const marked = await environment();
    gcs.put(BUCKET, environmentInstallMarkerKey({ organizationId: org, environmentId: marked.env.id }), Buffer.from(JSON.stringify({
      installId: OTHER_INSTALL, environmentId: marked.env.id, writtenAt: '2026-11-01T00:00:00Z', lastAppliedAt: '2026-11-01T00:00:00Z',
    })));
    // A records copy written by another install is already there.
    const foreign = await environment();
    const theirs = buildEnvironmentRecords({ ...fullyPopulatedSource(), installId: OTHER_INSTALL });
    theirs.environment.id = foreign.env.id;
    theirs.environment.state.prefix = `soldeck/${org}/${foreign.env.id}`;
    const theirBytes = serializeEnvironmentRecords(theirs);
    gcs.put(BUCKET, foreign.key, theirBytes);
    // An object at the key that is not a records copy at all.
    const strange = await environment();
    gcs.put(BUCKET, strange.key, Buffer.from('hello'));

    const result = await pass([copied.env.id, marked.env.id, foreign.env.id, strange.env.id]);
    expect(result.outcomes.get(copied.env.id)).toBe('install_conflict');
    expect(result.outcomes.get(marked.env.id)).toBe('other_install_marker');
    expect(result.outcomes.get(foreign.env.id)).toBe('other_install_records');
    expect(result.outcomes.get(strange.env.id)).toBe('unreadable');
    expect(gcs.uploads()).toEqual([]);
    expect(gcs.object(BUCKET, copied.key)).toBeNull();
    expect(gcs.object(BUCKET, marked.key)).toBeNull();
    expect(gcs.object(BUCKET, foreign.key)!.bytes.equals(theirBytes)).toBe(true);
    expect(gcs.object(BUCKET, strange.key)!.bytes.toString()).toBe('hello');
    // The copied database is refused from the database alone: not one Google call for it.
    expect(gcs.calls.some(call => call.includes(copied.env.id))).toBe(false);

    const short = OTHER_INSTALL.slice(0, 8);
    expect((await readRecordsCopyStatus(harness.pool, org, copied.env.id))!.problem).toMatchObject({
      code: 'install_conflict',
      message: `This environment belongs to another Soldeck install (install ${short}), so this install does not write its records copy. ` +
        'If this install replaces the original, choose "This install replaces the original" in Settings.',
    });
    expect((await readRecordsCopyStatus(harness.pool, org, marked.env.id))!.problem).toMatchObject({ code: 'other_install_marker' });
    expect((await readRecordsCopyStatus(harness.pool, org, foreign.env.id))!.problem).toMatchObject({ code: 'other_install_records' });

    // Found in the bucket: not read again on every pass.
    const calls = gcs.calls.length;
    const again = await pass([marked.env.id, foreign.env.id, strange.env.id]);
    expect([...again.outcomes.values()]).toEqual(['waiting_retry', 'waiting_retry', 'waiting_retry']);
    expect(gcs.calls.length).toBe(calls);
    clock = new Date(clock.getTime() + RECORDS_COPY_RECHECK_MS + 1);
  });

  test('a copy in the bucket that this database did not write is never overwritten (after a restore), until the user decides', async () => {
    gcs = fakeGcs([BUCKET], now);
    const one = await environment();
    await pass([one.env.id]);
    const { rows: [backup] } = await harness.pool.query<{ generation: string; contentHash: string }>(
      'SELECT generation, content_hash AS "contentHash" FROM environment_records_copies WHERE environment_id = $1', [one.env.id]);
    // The install goes on: a new bucket is added and the copy says so.
    await harness.pool.query(`INSERT INTO managed_resources (organization_id, environment_id, resource_type, name, spec, status)
      VALUES ($1, $2, 'bucket', 'uploads', '{"name":"uploads"}', 'healthy')`, [org, one.env.id]);
    expect((await pass([one.env.id])).outcomes.get(one.env.id)).toBe('written');
    const newer = gcs.object(BUCKET, one.key)!;
    // The database is restored from the earlier backup: its records and its write record are older.
    await harness.pool.query(`DELETE FROM managed_resources WHERE environment_id = $1 AND name = 'uploads'`, [one.env.id]);
    await harness.pool.query('UPDATE environment_records_copies SET generation = $2, content_hash = $3 WHERE environment_id = $1',
      [one.env.id, backup.generation, backup.contentHash]);
    await harness.pool.query(`UPDATE managed_resources SET spec = jsonb_set(spec, '{maxInstances}', '4') WHERE id = $1`, [one.serviceId]);
    const uploads = gcs.recordsUploads().length;
    expect((await pass([one.env.id])).outcomes.get(one.env.id)).toBe('copy_newer_than_database');
    expect(gcs.recordsUploads()).toHaveLength(uploads);
    expect(gcs.object(BUCKET, one.key)!.bytes.equals(newer.bytes)).toBe(true);
    const status = await readRecordsCopyStatus(harness.pool, org, one.env.id);
    expect(status!.problem).toMatchObject({
      code: 'copy_newer_than_database', bucketGeneration: newer.generation, bucketInstanceId: (await getInstallInstance(harness.pool)).instanceId,
    });
    expect(status!.problem!.message).toMatch(/^The records copy in gs:\/\/records-test-bucket\/soldeck\/.+\/records\.json is newer than this database/);
    // Looked at again later, still refused; no record at all of writing it is refused the same way.
    await harness.pool.query('DELETE FROM environment_records_copies WHERE environment_id = $1', [one.env.id]);
    expect((await pass([one.env.id])).outcomes.get(one.env.id)).toBe('copy_newer_than_database');
    expect(gcs.object(BUCKET, one.key)!.bytes.equals(newer.bytes)).toBe(true);
    // The user's decision for another generation does nothing; for this one, the next pass replaces it.
    expect(await acceptBucketCopyAsReplaced(harness.pool, { organizationId: org, environmentId: one.env.id }, '12345')).toBe(false);
    expect(await acceptBucketCopyAsReplaced(harness.pool, { organizationId: org, environmentId: one.env.id }, newer.generation)).toBe(true);
    expect((await pass([one.env.id])).outcomes.get(one.env.id)).toBe('written');
    expect(parseEnvironmentRecords(gcs.object(BUCKET, one.key)!.bytes).resources.map(resource => resource.name)).toEqual(['api']);
  });

  test('a database whose fingerprint changed (a restore or a copy) gets a new instance id and forgets what it wrote', async () => {
    gcs = fakeGcs([BUCKET], now);
    const one = await environment();
    const fingerprint = { value: '1:1' };
    const run = () => runRecordsCopyPass({ pool: harness.pool, storeFor: gcs.store, now, readFingerprint: async () => fingerprint.value },
      { environmentIds: [one.env.id] });
    await run();
    const before = await getInstallInstance(harness.pool);
    expect(parseEnvironmentRecords(gcs.object(BUCKET, one.key)!.bytes).instanceId).toBe(before.instanceId);
    await harness.pool.query(`UPDATE managed_resources SET spec = jsonb_set(spec, '{maxInstances}', '6') WHERE id = $1`, [one.serviceId]);
    fingerprint.value = '2:2';
    // The marker the database it was copied from wrote is now another database's: refused until
    // this one takes over or the user says the other is stopped.
    expect((await run()).outcomes.get(one.env.id)).toBe('another_running_copy');
    const after = await getInstallInstance(harness.pool);
    expect(after.instanceId).not.toBe(before.instanceId);
    clock = new Date(clock.getTime() + 1_000);
    await markOtherInstancesStopped(harness.pool, clock);
    clock = new Date(clock.getTime() + 1_000);
    // Its write record was forgotten: the copy in the bucket is not one this database wrote.
    expect((await run()).outcomes.get(one.env.id)).toBe('copy_newer_than_database');
    await harness.pool.query('UPDATE soldeck_install_instance SET others_stopped_at = NULL');
    // The same fingerprint again: no new id.
    expect((await ensureInstallInstance(harness.pool, async () => '2:2')).instanceId).toBe(after.instanceId);
    // The other tests run with the live fingerprint: let the next pass take it without a new id.
    await harness.pool.query('UPDATE soldeck_install_instance SET db_fingerprint = NULL');
  });

  test('another running copy of this install (same install id, another database) stops the writer until it is stopped', async () => {
    gcs = fakeGcs([BUCKET], now);
    const install = await getInstallIdentity(harness.pool);
    const otherInstance = randomUUID();
    // The other copy wrote the marker after this database became this install (it never took over).
    const marked = await environment();
    const markerKey = environmentInstallMarkerKey({ organizationId: org, environmentId: marked.env.id });
    const markerBytes = Buffer.from(JSON.stringify({
      installId: install.installId, instanceId: otherInstance, environmentId: marked.env.id,
      writtenAt: '2026-11-01T00:00:00Z', lastAppliedAt: '2026-11-01T00:00:00Z', lastSeenAt: clock.toISOString(),
    }));
    gcs.put(BUCKET, markerKey, markerBytes);
    // The other copy wrote the records copy.
    const copied = await environment();
    const theirs = buildEnvironmentRecords({ ...fullyPopulatedSource(), installId: install.installId, instanceId: otherInstance });
    theirs.environment.id = copied.env.id;
    theirs.environment.state.prefix = `soldeck/${org}/${copied.env.id}`;
    const theirBytes = serializeEnvironmentRecords(theirs);
    gcs.put(BUCKET, copied.key, theirBytes);

    const result = await pass([marked.env.id, copied.env.id]);
    expect(result.outcomes.get(marked.env.id)).toBe('another_running_copy');
    expect(result.outcomes.get(copied.env.id)).toBe('another_running_copy');
    expect(gcs.uploads()).toEqual([]);
    expect(gcs.object(BUCKET, markerKey)!.bytes.equals(markerBytes)).toBe(true);
    expect(gcs.object(BUCKET, copied.key)!.bytes.equals(theirBytes)).toBe(true);
    const problem = (await readRecordsCopyStatus(harness.pool, org, marked.env.id))!.problem!;
    expect(problem).toMatchObject({ code: 'another_running_copy', otherInstanceId: otherInstance, object: 'install.json' });
    expect(problem.message).toMatch(new RegExp(`^Another running copy of this Soldeck install \\(database ${otherInstance.slice(0, 8)}\\)`));
    expect((await readRecordsCopyStatus(harness.pool, org, copied.env.id))!.problem)
      .toMatchObject({ code: 'another_running_copy', otherInstanceId: otherInstance, object: 'records.json' });

    // The user says the other copy is stopped: what it wrote before now may be replaced.
    clock = new Date(clock.getTime() + 1_000);
    await markOtherInstancesStopped(harness.pool, clock);
    clock = new Date(clock.getTime() + 1_000);
    expect((await pass([marked.env.id])).outcomes.get(marked.env.id)).toBe('written');
    const marker = await readEnvironmentInstallMarker(gcs.store(BUCKET), { organizationId: org, environmentId: marked.env.id });
    expect(marker).toMatchObject({ instanceId: (await getInstallInstance(harness.pool)).instanceId, lastSeenAt: clock.toISOString() });
    // Its records copy is still not one this database wrote: refused as newer, never overwritten.
    expect((await pass([copied.env.id])).outcomes.get(copied.env.id)).toBe('copy_newer_than_database');
    // If the other copy writes again afterwards, it is running after all.
    clock = new Date(clock.getTime() + 1_000);
    gcs.put(BUCKET, markerKey, markerBytes);
    clock = new Date(clock.getTime() + INSTALL_HEARTBEAT_INTERVAL_MS);
    await harness.pool.query(`UPDATE managed_resources SET spec = jsonb_set(spec, '{maxInstances}', '2') WHERE id = $1`, [marked.serviceId]);
    expect((await pass([marked.env.id])).outcomes.get(marked.env.id)).toBe('another_running_copy');
    await harness.pool.query('UPDATE soldeck_install_instance SET others_stopped_at = NULL');
  });

  test('after a take-over, the marker and copy the original left are replaced; the rebuild\'s copy is this database\'s own', async () => {
    gcs = fakeGcs([BUCKET], now);
    const install = await getInstallIdentity(harness.pool);
    const original = randomUUID();
    const one = await environment();
    const markerKey = environmentInstallMarkerKey({ organizationId: org, environmentId: one.env.id });
    // The original (another database of the same install id) left its marker and copy, then died.
    gcs.put(BUCKET, markerKey, Buffer.from(JSON.stringify({
      installId: install.installId, instanceId: original, environmentId: one.env.id,
      writtenAt: '2026-11-01T00:00:00Z', lastAppliedAt: '2026-11-01T00:00:00Z', lastSeenAt: clock.toISOString(),
    })));
    const theirs = buildEnvironmentRecords({ ...fullyPopulatedSource(), installId: install.installId, instanceId: original });
    theirs.environment.id = one.env.id;
    theirs.environment.state.prefix = `soldeck/${org}/${one.env.id}`;
    gcs.put(BUCKET, one.key, serializeEnvironmentRecords(theirs));
    const read = gcs.object(BUCKET, one.key)!;
    // This database took the install id over a minute later.
    clock = new Date(clock.getTime() + 60_000);
    await harness.pool.query(`UPDATE soldeck_install SET previous_install_ids = previous_install_ids || jsonb_build_array($1::jsonb) WHERE singleton`,
      [JSON.stringify({ installId: randomUUID(), reason: 'take_over', until: clock.toISOString(), replacedBy: install.installId })]);
    try {
      // The rebuild made this environment from that copy.
      await recordRecordsCopyAdopted(harness.pool, { organizationId: org, environmentId: one.env.id },
        { bucket: BUCKET, generation: read.generation, contentHash: environmentRecordsContentHash(theirs) });
      clock = new Date(clock.getTime() + 1_000);
      expect((await pass([one.env.id])).outcomes.get(one.env.id)).toBe('written');
      const instanceId = (await getInstallInstance(harness.pool)).instanceId;
      expect(parseEnvironmentRecords(gcs.object(BUCKET, one.key)!.bytes).instanceId).toBe(instanceId);
      expect((await readEnvironmentInstallMarker(gcs.store(BUCKET), { organizationId: org, environmentId: one.env.id })).instanceId).toBe(instanceId);
    } finally {
      await harness.pool.query(`UPDATE soldeck_install SET previous_install_ids = previous_install_ids - (jsonb_array_length(previous_install_ids) - 1) WHERE singleton`);
    }
  });

  test('the heartbeat rewrites the install marker every few hours, also when nothing changed', async () => {
    gcs = fakeGcs([BUCKET], now);
    const one = await environment();
    const scope = { organizationId: org, environmentId: one.env.id };
    await pass([one.env.id]);
    const first = await readEnvironmentInstallMarker(gcs.store(BUCKET), scope);
    expect(first).toMatchObject({ instanceId: (await getInstallInstance(harness.pool)).instanceId, lastSeenAt: clock.toISOString(), updated: clock.toISOString() });
    expect(first.marker).toMatchObject({ installId: (await getInstallIdentity(harness.pool)).installId, lastAppliedAt: '' });
    // Within the interval: no Google call at all.
    const calls = gcs.calls.length;
    clock = new Date(clock.getTime() + INSTALL_HEARTBEAT_INTERVAL_MS - 1_000);
    expect((await pass([one.env.id])).outcomes.get(one.env.id)).toBe('unchanged');
    expect(gcs.calls.length).toBe(calls);
    // After it: the marker is rewritten at the generation read; the records are not uploaded again.
    clock = new Date(clock.getTime() + 2_000);
    const records = gcs.recordsUploads().length;
    expect((await pass([one.env.id])).outcomes.get(one.env.id)).toBe('unchanged');
    expect(gcs.recordsUploads()).toHaveLength(records);
    const second = await readEnvironmentInstallMarker(gcs.store(BUCKET), scope);
    expect(second.lastSeenAt).toBe(clock.toISOString());
    expect(gcs.uploads().at(-1)).toContain(`ifGenerationMatch=${first.generation}`);
  });

  test('the copy records the state generation, the external databases, paused traffic and the last apply', async () => {
    gcs = fakeGcs([BUCKET], now);
    const warnings: string[] = [];
    const one = await environment();
    const state = gcs.put(BUCKET, `soldeck/${org}/${one.env.id}/default.tfstate`, Buffer.from('{"version":4}'));
    const { rows: [database] } = await harness.pool.query<{ id: string }>(`INSERT INTO external_resources
      (organization_id, cloud_target_id, resource_type, native_name, region, metadata)
      VALUES ($1, $2, 'database', 'legacy-pg', 'europe-west1', '{"databaseVersion":"POSTGRES_16"}') RETURNING id`, [org, one.target.id]);
    await harness.pool.query(`UPDATE managed_resources SET spec = spec || jsonb_build_object('externalDatabaseIds', jsonb_build_array($2::text), 'port', '8080')
      WHERE id = $1`, [one.serviceId, database.id]);
    await harness.pool.query(`INSERT INTO service_traffic_controls (organization_id, project_id, region, native_name, auto_promote_paused, paused_reason)
      VALUES ($1, $2, 'europe-west1', 'api', true, 'Checking a release.')`, [org, one.target.projectId]);
    const { rows: [change] } = await harness.pool.query<{ id: string }>(`INSERT INTO structural_changes
      (organization_id, environment_id, resource_id, action, status, completed_at) VALUES ($1, $2, $3, 'plan_apply', 'succeeded', $4) RETURNING id`,
    [org, one.env.id, one.serviceId, clock]);
    const result = await runRecordsCopyPass({ pool: harness.pool, storeFor: gcs.store, now, warn: message => warnings.push(message) },
      { environmentIds: [one.env.id] });
    expect(result.outcomes.get(one.env.id)).toBe('written');
    const copy = parseEnvironmentRecords(gcs.object(BUCKET, one.key)!.bytes);
    expect(copy.stateGeneration).toBe(state);
    expect(copy.externalDatabases).toEqual([{ id: database.id, projectId: one.target.projectId, region: 'europe-west1', instanceName: 'legacy-pg' }]);
    expect(copy.resources[0]).toMatchObject({ trafficPaused: true, trafficPausedReason: 'Checking a release.' });
    expect(copy.environment.lastApply).toEqual({ changeId: change.id, completedAt: clock.toISOString() });
    // The port was text: left out of the copy, and said so in the log.
    expect(copy.resources[0].spec.port).toBeUndefined();
    expect(warnings).toEqual([expect.stringMatching(/left out 1 value\(s\) of the wrong type: service api: spec\.port\.$/)]);
  });

  test('a project without a records bucket gets no copy until it has one, and says so', async () => {
    gcs = fakeGcs([BUCKET]);
    const one = await environment({ bucket: null });
    expect((await pass([one.env.id])).outcomes.get(one.env.id)).toBe('no_bucket');
    expect(gcs.calls).toEqual([]);
    expect(await readRecordsCopyStatus(harness.pool, org, one.env.id)).toEqual({
      state: 'problem', location: null, writtenAt: null, failures: 0,
      problem: {
        code: 'no_bucket', at: clock.toISOString(),
        message: noRecordsBucketMessage(),
      },
    });
    // Soldeck never claims the project has no bucket: it says it has not used one yet.
    expect(noRecordsBucketMessage()).toMatch(/^Soldeck has not used a records bucket in this project yet\./);
    expect(noRecordsBucketMessage()).not.toMatch(/has no records bucket/);
    // Fake cloud mode keeps no bucket, and does not promise one.
    const fake = await readRecordsCopyStatus(harness.pool, org, one.env.id, { fake: true });
    expect(fake!.problem!.message).toBe('Fake cloud mode keeps no records bucket, so Soldeck saves no records copy here.');
    // Never, not "not yet": the line reads "None" there.
    expect(fake!.problem!.code).toBe('fake_cloud');
    // A sentence stored by an older version is worded from what Soldeck knows now.
    await harness.pool.query(`UPDATE environment_records_copies SET problem = jsonb_set(problem, '{message}', '"This project has no records bucket yet."')
      WHERE environment_id = $1`, [one.env.id]);
    expect((await readRecordsCopyStatus(harness.pool, org, one.env.id))!.problem!.message).toBe(noRecordsBucketMessage());
    // Once the first change has found or made the bucket, the line no longer says there is none,
    // even before the writer's next pass.
    await harness.pool.query(`UPDATE cloud_targets SET state_bucket = $2, state_bucket_source = 'project' WHERE id = $1`, [one.target.id, BUCKET]);
    expect(await readRecordsCopyStatus(harness.pool, org, one.env.id)).toMatchObject({ state: 'not_yet', problem: null, location: expect.stringContaining(BUCKET) });
    expect((await pass([one.env.id])).outcomes.get(one.env.id)).toBe('written');
    expect(await readRecordsCopyStatus(harness.pool, org, one.env.id)).toMatchObject({ state: 'saved', problem: null });
  });

  test('a refused or missing bucket is shown with its reason, retried later, and does not stop other environments', async () => {
    gcs = fakeGcs([BUCKET]);
    const denied = await environment();
    const missing = await environment({ bucket: 'deleted-bucket' });
    gcs.state.deny = true;
    const result = await pass([denied.env.id, missing.env.id]);
    expect(result.outcomes.get(denied.env.id)).toBe('storage');
    expect(result.outcomes.get(missing.env.id)).toBe('storage');
    expect(result.failures).toHaveLength(2);
    expect((await readRecordsCopyStatus(harness.pool, org, denied.env.id))!.problem!.message)
      .toMatch(/^The signed-in Google account may not write to gs:\/\/records-test-bucket \(Cloud Storage answered 403\)/);
    expect((await readRecordsCopyStatus(harness.pool, org, missing.env.id))!.problem!.message)
      .toMatch(/^The records bucket gs:\/\/deleted-bucket was not found \(Cloud Storage answered 404\)/);
    gcs.state.deny = false;
    clock = new Date(clock.getTime() + 61_000);
    expect((await pass([denied.env.id])).outcomes.get(denied.env.id)).toBe('written');
  });

  test('after a teardown removed the resources the copy is not written again until the next apply', async () => {
    gcs = fakeGcs([BUCKET]);
    const one = await environment();
    await pass([one.env.id]);
    await harness.pool.query(`INSERT INTO environment_teardowns (organization_id, environment_id, status, completed_at)
      VALUES ($1, $2, 'destroyed', $3)`, [org, one.env.id, clock]);
    expect((await pass([one.env.id])).outcomes.get(one.env.id)).toBe('torn_down');
    expect(await readRecordsCopyStatus(harness.pool, org, one.env.id)).toMatchObject({
      state: 'problem', problem: { code: 'torn_down' },
    });
    // A successful apply afterwards: written again.
    clock = new Date(clock.getTime() + 1_000);
    await harness.pool.query(`INSERT INTO structural_changes (organization_id, environment_id, resource_id, action, status, completed_at)
      VALUES ($1, $2, $3, 'plan_apply', 'succeeded', $4)`, [org, one.env.id, one.serviceId, clock]);
    // The teardown's cleanup deleted the object (tests/teardown-artifact-cleanup.test.ts).
    gcs.remove(BUCKET, one.key);
    expect((await pass([one.env.id])).outcomes.get(one.env.id)).toBe('written');
    expect(gcs.uploads().at(-1)).toContain('ifGenerationMatch=0');
    expect(await readRecordsCopyStatus(harness.pool, org, one.env.id)).toMatchObject({ state: 'saved', problem: null });
  });
});
