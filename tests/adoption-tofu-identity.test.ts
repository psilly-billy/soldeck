/**
 * Which identity OpenTofu uses for the records bucket, measured with the real `tofu` program
 * against a local stand-in for Cloud Storage, the Google token address and a metadata server.
 * Nothing here talks to Google: the token and the sign-in files are made up, the home and profile
 * folders are empty folders, and every outbound connection is refused by the local server.
 *
 * It runs `init`, `plan` and `apply` through `initTofuSession` and the real `executeTofu`, and
 * looks at what arrived: every request for the records carries the signed-in account, whatever
 * else is on the machine, and no access token is in the saved backend settings or in a plan file.
 */
import { spawnSync } from 'node:child_process';
import { generateKeyPairSync } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { inflateRawSync } from 'node:zlib';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { initTofuSession, resolveTofuBinary, SIGN_IN_CHANGED_SINCE_PLAN } from '../apps/worker/src/tofu-command';

const tofuInstalled = (() => {
  try {
    return spawnSync(resolveTofuBinary().file, ['version'], { windowsHide: true, stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
})();

const SESSION_TOKEN = 'made-up-token-of-the-session';
const SIGNED_IN = 'signed-in-account@example.iam.gserviceaccount.com';
const OTHER = 'another-account@example.iam.gserviceaccount.com';
const MODULE = `terraform {
  backend "gcs" {}
}

resource "terraform_data" "probe" {
  input = "identity test"
}
`;

interface Seen {
  phase: string;
  method: string;
  path: string;
  authorization: string | null;
  userProject: string | null;
  kind: 'storage' | 'token' | 'metadata' | 'outbound';
  /** The account a token was asked for. */
  account?: string;
  unhandled?: boolean;
}

/** A stand-in for Cloud Storage, the token address and the metadata server. It records who asked. */
async function startFakeGoogle(options: { refuseQuotaProject?: string } = {}) {
  const objects = new Map<string, { bytes: Buffer; generation: number }>();
  const uploads = new Map<string, { bucket: string; name: string; ifGenerationMatch: string | null }>();
  const requests: Seen[] = [];
  let generation = 1000;
  let phase = 'setup';

  const resource = (bucket: string, name: string, entry: { bytes: Buffer; generation: number }) => ({
    kind: 'storage#object', id: `${bucket}/${name}/${entry.generation}`, name, bucket, generation: String(entry.generation),
    metageneration: '1', size: String(entry.bytes.length), contentType: 'application/octet-stream', storageClass: 'STANDARD',
    timeCreated: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z',
  });
  function send(res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(status, { 'Content-Type': typeof body === 'string' ? 'text/plain' : 'application/json', 'Content-Length': bytes.length, ...headers });
    res.end(bytes);
  }
  function store(res: ServerResponse, bucket: string, name: string, bytes: Buffer, ifGenerationMatch: string | null) {
    const key = `${bucket}/${name}`;
    if (ifGenerationMatch !== null && String(objects.get(key)?.generation ?? 0) !== ifGenerationMatch) {
      return send(res, 412, { error: { code: 412, message: 'Precondition Failed', errors: [{ reason: 'conditionNotMet' }] } });
    }
    const entry = { bytes, generation: ++generation };
    objects.set(key, entry);
    send(res, 200, resource(bucket, name, entry));
  }
  /** Splits a multipart/related upload into its JSON part and its data. */
  function multipart(contentType: string, body: Buffer) {
    const boundary = /boundary=(?:"([^"]+)"|([^;\s]+))/i.exec(contentType)!;
    const marker = Buffer.from(`--${boundary[1] ?? boundary[2]}`);
    const parts: Buffer[] = [];
    let at = body.indexOf(marker);
    while (at !== -1) {
      const next = body.indexOf(marker, at + marker.length);
      if (next === -1) break;
      const part = body.subarray(at + marker.length, next);
      parts.push(part.subarray(part.indexOf('\r\n\r\n') + 4, part.length - 2));
      at = next;
    }
    return { metadata: JSON.parse(parts[0]?.toString() || '{}') as { name?: string }, data: parts[1] ?? Buffer.alloc(0) };
  }

  function handle(req: IncomingMessage, res: ServerResponse, body: Buffer) {
    const url = new URL(req.url ?? '/', 'http://local');
    const path = decodeURIComponent(url.pathname);
    const entry: Seen = {
      phase, method: req.method ?? 'GET', path, kind: 'storage',
      authorization: req.headers.authorization ?? null,
      userProject: (req.headers['x-goog-user-project'] as string | undefined) ?? null,
    };
    requests.push(entry);

    if (path === '/token') {
      // A service-account key signs a request that names the account; the made-up token names it too.
      const assertion = new URLSearchParams(body.toString()).get('assertion');
      entry.kind = 'token';
      entry.account = assertion ? (JSON.parse(Buffer.from(assertion.split('.')[1]!, 'base64url').toString()) as { iss: string }).iss : 'a user file';
      return send(res, 200, { access_token: `made-up-token-of-${entry.account}`, expires_in: 3600, token_type: 'Bearer' });
    }
    if (path.startsWith('/computeMetadata/')) {
      entry.kind = 'metadata';
      const flavor = { 'Metadata-Flavor': 'Google' };
      if (path.endsWith('/token')) return send(res, 200, { access_token: 'made-up-token-of-the-machine', expires_in: 3600, token_type: 'Bearer' }, flavor);
      return send(res, 200, path.endsWith('/email') ? 'machine@example.iam.gserviceaccount.com' : 'default/\n', flavor);
    }

    // Google's answer to a quota project the account may not use (the shape Cloud Storage sends).
    if (options.refuseQuotaProject && entry.userProject === options.refuseQuotaProject) {
      const project = options.refuseQuotaProject;
      return send(res, 403, { error: {
        code: 403, status: 'PERMISSION_DENIED',
        message: `Caller does not have required permission to use project ${project}. Grant the caller the roles/serviceusage.serviceUsageConsumer role, or a custom role with the serviceusage.services.use permission, by visiting https://console.developers.google.com/iam-admin/iam/project?project=${project} and then retry.`,
        errors: [{ message: `Caller does not have required permission to use project ${project}.`, domain: 'global', reason: 'forbidden' }],
        details: [{ '@type': 'type.googleapis.com/google.rpc.ErrorInfo', reason: 'USER_PROJECT_DENIED', domain: 'googleapis.com',
          metadata: { consumer: `projects/${project}`, service: 'storage.googleapis.com' } }],
      } });
    }

    const upload = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(path);
    if (upload) {
      const bucket = upload[1]!;
      const ifGenerationMatch = url.searchParams.get('ifGenerationMatch');
      const type = url.searchParams.get('uploadType');
      if (req.method === 'POST' && type === 'multipart') {
        const { metadata, data } = multipart(req.headers['content-type'] ?? '', body);
        return store(res, bucket, metadata.name ?? url.searchParams.get('name')!, data, ifGenerationMatch);
      }
      if (req.method === 'POST' && type === 'resumable') {
        const id = `upload-${uploads.size + 1}`;
        const metadata = body.length ? JSON.parse(body.toString()) as { name?: string } : {};
        uploads.set(id, { bucket, name: metadata.name ?? url.searchParams.get('name')!, ifGenerationMatch });
        return send(res, 200, '', { Location: `http://${req.headers.host}/upload/storage/v1/b/${bucket}/o?uploadType=resumable&upload_id=${id}` });
      }
      const pending = uploads.get(url.searchParams.get('upload_id') ?? '');
      if (req.method === 'PUT' && pending) return store(res, pending.bucket, pending.name, body, pending.ifGenerationMatch);
      if (req.method === 'POST' && type === 'media') return store(res, bucket, url.searchParams.get('name')!, body, ifGenerationMatch);
    }
    const list = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(path);
    if (list && req.method === 'GET') {
      const prefix = url.searchParams.get('prefix') ?? '';
      const items = [...objects].filter(([key]) => key.startsWith(`${list[1]}/${prefix}`))
        .map(([key, value]) => resource(list[1]!, key.slice(list[1]!.length + 1), value));
      return send(res, 200, { kind: 'storage#objects', items });
    }
    const object = /^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/.exec(path);
    if (object) {
      const key = `${object[1]}/${object[2]}`;
      const found = objects.get(key);
      if (!found) return send(res, 404, { error: { code: 404, message: 'No such object', errors: [{ reason: 'notFound' }] } });
      if (req.method === 'DELETE') {
        objects.delete(key);
        res.writeHead(204);
        return res.end();
      }
      if (url.searchParams.get('alt') === 'media') return send(res, 200, found.bytes, { 'x-goog-generation': String(found.generation) });
      return send(res, 200, resource(object[1]!, object[2]!, found));
    }
    const bucket = /^\/storage\/v1\/b\/([^/]+)$/.exec(path);
    if (bucket) return send(res, 200, { kind: 'storage#bucket', name: bucket[1], id: bucket[1] });
    // The XML way of reading an object: GET /<bucket>/<object>
    const xml = /^\/([^/]+)\/(.+)$/.exec(path);
    if (xml && (req.method === 'GET' || req.method === 'HEAD')) {
      const found = objects.get(`${xml[1]}/${xml[2]}`);
      if (!found) return send(res, 404, '<?xml version="1.0"?><Error><Code>NoSuchKey</Code></Error>', { 'Content-Type': 'application/xml' });
      return send(res, 200, found.bytes, {
        'Content-Type': 'application/octet-stream', 'x-goog-generation': String(found.generation),
        'x-goog-metageneration': '1', 'x-goog-stored-content-length': String(found.bytes.length),
      });
    }
    entry.unhandled = true;
    send(res, 404, { error: { code: 404, message: `The stand-in does not know ${req.method} ${path}` } });
  }

  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => handle(req, res, Buffer.concat(chunks)));
  });
  // Anything that tries to leave the machine comes here as a proxy request and is refused.
  server.on('connect', (req, socket) => {
    requests.push({ phase, method: 'CONNECT', path: req.url ?? '', authorization: null, userProject: null, kind: 'outbound' });
    socket.end('HTTP/1.1 403 Forbidden\r\n\r\n');
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const port = (server.address() as AddressInfo).port;
  return {
    port, origin: `http://127.0.0.1:${port}`, objects, requests,
    phase(name: string) { phase = name; },
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/** Every entry of a zip file, inflated (a saved plan is a zip file). */
function zipEntries(bytes: Buffer) {
  const entries: { name: string; bytes: Buffer }[] = [];
  let at = bytes.lastIndexOf(Buffer.from([0x50, 0x4b, 0x05, 0x06]));
  const count = bytes.readUInt16LE(at + 10);
  at = bytes.readUInt32LE(at + 16);
  for (let index = 0; index < count; index++) {
    const method = bytes.readUInt16LE(at + 10);
    const size = bytes.readUInt32LE(at + 20);
    const nameLength = bytes.readUInt16LE(at + 28);
    const local = bytes.readUInt32LE(at + 42);
    const dataStart = local + 30 + bytes.readUInt16LE(local + 26) + bytes.readUInt16LE(local + 28);
    const raw = bytes.subarray(dataStart, dataStart + size);
    entries.push({ name: bytes.subarray(at + 46, at + 46 + nameLength).toString(), bytes: method === 8 ? inflateRawSync(raw) : raw });
    at += 46 + nameLength + bytes.readUInt16LE(at + 30) + bytes.readUInt16LE(at + 32);
  }
  return entries;
}

const { privateKey } = generateKeyPairSync('rsa', {
  modulusLength: 2048, privateKeyEncoding: { type: 'pkcs8', format: 'pem' }, publicKeyEncoding: { type: 'spki', format: 'pem' },
});
/** A made-up sign-in file whose token address is the local stand-in. */
const signInFile = (origin: string, account: string, more: Record<string, string> = {}) => JSON.stringify({
  type: 'service_account', project_id: 'example-project', private_key_id: 'made-up-key-id', private_key: privateKey,
  client_email: account, client_id: '100000000000000000000', token_uri: `${origin}/token`, ...more,
});

const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
});

/**
 * A machine where everything that could mislead OpenTofu is present: another account's sign-in
 * file in the standard gcloud place, the same file named by `GOOGLE_APPLICATION_CREDENTIALS` and
 * under `CLOUDSDK_CONFIG`, an ambient token, and a metadata server that answers.
 */
async function machine(options: { refuseQuotaProject?: string } = {}) {
  const google = await startFakeGoogle(options);
  const root = await mkdtemp(join(tmpdir(), 'soldeck-identity-test-'));
  cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 }), google.close);
  const home = join(root, 'home');
  const appData = join(home, 'AppData', 'Roaming');
  const work = join(root, 'work');
  const other = signInFile(google.origin, OTHER, { quota_project_id: 'example-other-quota' });
  for (const place of [join(appData, 'gcloud'), join(home, '.config', 'gcloud'), join(root, 'cloudsdk')]) {
    await mkdir(place, { recursive: true });
    await writeFile(join(place, 'application_default_credentials.json'), other);
  }
  await mkdir(work, { recursive: true });
  await writeFile(join(work, 'main.tf'), MODULE);
  for (const [name, value] of Object.entries({
    HOME: home, USERPROFILE: home, APPDATA: appData, LOCALAPPDATA: join(home, 'AppData', 'Local'), XDG_CONFIG_HOME: join(home, '.config'),
    HTTPS_PROXY: google.origin, HTTP_PROXY: google.origin, NO_PROXY: '127.0.0.1,localhost',
    GOOGLE_APPLICATION_CREDENTIALS: join(appData, 'gcloud', 'application_default_credentials.json'),
    CLOUDSDK_CONFIG: join(root, 'cloudsdk'), GOOGLE_OAUTH_ACCESS_TOKEN: 'made-up-token-of-the-ambient-environment',
    GOOGLE_CREDENTIALS: other, GCE_METADATA_HOST: `127.0.0.1:${google.port}`,
  })) vi.stubEnv(name, value);

  async function run(credentialsPath: string | null) {
    google.phase('init');
    const tofu = await initTofuSession({
      cwd: work, bucket: 'example-records', prefix: 'example/prefix', timeout: 120_000,
      // The address of the stand-in. Soldeck sets it in this test only; it names no identity.
      extraEnv: { GOOGLE_BACKEND_STORAGE_CUSTOM_ENDPOINT: `${google.origin}/storage/v1/` },
      describeCredentials: async () => ({ path: credentialsPath }),
      accessToken: async () => SESSION_TOKEN,
    });
    google.phase('plan');
    await tofu(['plan', '-input=false', '-no-color', '-lock-timeout=60s', '-out=saved.tfplan']);
    google.phase('apply');
    await tofu(['apply', '-input=false', '-no-color', '-lock-timeout=60s', 'saved.tfplan']);
    const saved = await readFile(join(work, '.terraform', 'terraform.tfstate'), 'utf8');
    const plan = zipEntries(await readFile(join(work, 'saved.tfplan')));
    return { saved, settings: (JSON.parse(saved) as { backend: { config: Record<string, unknown> } }).backend.config, plan };
  }
  const of = (phase: string, kind: Seen['kind']) => google.requests.filter(request => request.phase === phase && request.kind === kind);
  /** `init` in a new working folder with the given sign-in, for a plan made elsewhere. */
  async function session(credentialsPath: string | null, folder: string) {
    await mkdir(folder, { recursive: true });
    await writeFile(join(folder, 'main.tf'), MODULE);
    return initTofuSession({
      cwd: folder, bucket: 'example-records', prefix: 'example/prefix', timeout: 120_000,
      extraEnv: { GOOGLE_BACKEND_STORAGE_CUSTOM_ENDPOINT: `${google.origin}/storage/v1/` },
      describeCredentials: async () => ({ path: credentialsPath }),
      accessToken: async () => SESSION_TOKEN,
    });
  }
  return { google, root, run, of, session };
}

describe.skipIf(!tofuInstalled)('the identity OpenTofu uses for the records bucket (real tofu, local server)', () => {
  it('sign-in from a file: init, plan and apply read and write the records as the signed-in account', async () => {
    const { google, root, run, of } = await machine();
    const file = join(root, 'signed-in.json');
    await writeFile(file, signInFile(google.origin, SIGNED_IN));
    const { saved, settings, plan } = await run(file);

    for (const phase of ['init', 'plan', 'apply']) {
      const storage = of(phase, 'storage');
      expect(storage.length, `${phase} sent no request for the records`).toBeGreaterThan(0);
      expect([...new Set(storage.map(request => request.authorization))], phase).toEqual([`Bearer made-up-token-of-${SIGNED_IN}`]);
      expect(storage.filter(request => request.unhandled).map(request => `${request.method} ${request.path}`), phase).toEqual([]);
      // The only token asked for is that of the signed-in account, and nothing was looked up on the machine.
      expect([...new Set(of(phase, 'token').map(request => request.account))], phase).toEqual([SIGNED_IN]);
      expect(of(phase, 'metadata'), phase).toEqual([]);
      expect(of(phase, 'outbound'), phase).toEqual([]);
    }
    // The records were written.
    expect([...google.objects.keys()]).toEqual(['example-records/example/prefix/default.tfstate']);
    // No access token is saved: not in the backend settings of the working folder, not in the plan file.
    expect(settings.access_token).toBe('');
    expect(settings.credentials ?? null).toBeNull();
    expect(saved).not.toContain('made-up-token');
    expect(plan.map(entry => entry.name)).toContain('tfplan');
    expect(plan.filter(entry => entry.bytes.includes('made-up-token')).map(entry => entry.name)).toEqual([]);
  }, 120_000);

  it('sign-in without a file: init, plan and apply use the token Soldeck gives, and look nothing up', async () => {
    const { google, run, of } = await machine();
    const { saved, settings, plan } = await run(null);

    for (const phase of ['init', 'plan', 'apply']) {
      const storage = of(phase, 'storage');
      expect(storage.length, `${phase} sent no request for the records`).toBeGreaterThan(0);
      expect([...new Set(storage.map(request => request.authorization))], phase).toEqual([`Bearer ${SESSION_TOKEN}`]);
      expect([...new Set(storage.map(request => request.userProject))], phase).toEqual([null]);
      expect(of(phase, 'token'), phase).toEqual([]);
      expect(of(phase, 'metadata'), phase).toEqual([]);
      expect(of(phase, 'outbound'), phase).toEqual([]);
    }
    expect([...google.objects.keys()]).toEqual(['example-records/example/prefix/default.tfstate']);
    // A token that comes from the environment is saved nowhere.
    expect(settings.access_token ?? null).toBeNull();
    expect(saved).not.toContain('made-up-token');
    expect(plan.filter(entry => entry.bytes.includes('made-up-token')).map(entry => entry.name)).toEqual([]);
  }, 120_000);

  it('a sign-in file that names a quota project: the backend sends it with every request for the records', async () => {
    // This is what OpenTofu does with such a file (gcloud writes `quota_project_id`), not something
    // Soldeck asks for. It is pinned here because the comment in tofu-command.ts says so.
    const { google, root, run, of } = await machine();
    const file = join(root, 'signed-in.json');
    await writeFile(file, signInFile(google.origin, SIGNED_IN, { quota_project_id: 'example-quota-project' }));
    await run(file);
    for (const phase of ['init', 'plan', 'apply']) {
      expect([...new Set(of(phase, 'storage').map(request => request.userProject))], phase).toEqual(['example-quota-project']);
      expect([...new Set(of(phase, 'storage').map(request => request.authorization))], phase).toEqual([`Bearer made-up-token-of-${SIGNED_IN}`]);
    }
  }, 120_000);
});

describe.skipIf(!tofuInstalled)('a sign-in that changed, or that names a quota project Google refuses (real tofu, local server)', () => {
  it('a plan made with a sign-in file is not applied without one: OpenTofu stops instead of searching the machine', async () => {
    // A plan made with a file carries an empty access_token setting, which makes the backend skip the
    // token. Without a file, the backend would then have used another account found on the machine.
    const { google, root, of, session } = await machine();
    const file = join(root, 'signed-in.json');
    await writeFile(file, signInFile(google.origin, SIGNED_IN));
    const planned = join(root, 'planned');
    google.phase('plan');
    await (await session(file, planned))(['plan', '-input=false', '-no-color', '-out=saved.tfplan']);

    const applied = join(root, 'applied');
    const apply = await session(null, applied);
    await writeFile(join(applied, 'saved.tfplan'), await readFile(join(planned, 'saved.tfplan')));
    const before = JSON.stringify([...google.objects].map(([key, value]) => [key, value.generation]));
    google.phase('apply');
    const error = await apply(['apply', '-input=false', '-no-color', 'saved.tfplan']).then(() => null, failure => failure as Error);

    expect(error?.message).toBe(SIGN_IN_CHANGED_SINCE_PLAN);
    // Nobody else was asked or used: no other account's token, no machine token, no records written.
    expect(of('apply', 'storage').map(request => request.authorization).filter(auth => auth !== `Bearer ${SESSION_TOKEN}`)).toEqual([]);
    expect(of('apply', 'token')).toEqual([]);
    expect(of('apply', 'metadata')).toEqual([]);
    expect(JSON.stringify([...google.objects].map(([key, value]) => [key, value.generation]))).toBe(before);
  }, 120_000);

  it('a sign-in file whose quota project Google refuses: the message says so and names the setting', async () => {
    const { google, root, session } = await machine({ refuseQuotaProject: 'example-unusable-quota' });
    const file = join(root, 'signed-in.json');
    await writeFile(file, signInFile(google.origin, SIGNED_IN, { quota_project_id: 'example-unusable-quota' }));
    const error = await session(file, join(root, 'work-quota')).then(() => null, failure => failure as Error);
    expect(error?.message).toMatch(/^Google Cloud refused this change: Your Google account can't use example-unusable-quota for API quota/);
    expect(error?.message).toContain('quota_project_id');
    expect(error?.message).toContain('gcloud auth application-default set-quota-project');
  }, 120_000);
});

it('says when OpenTofu is not installed, so a skipped measurement is not mistaken for a passed one', () => {
  if (!tofuInstalled) console.warn('OpenTofu is not installed: the identity measurement with the real program was skipped.');
  expect(typeof tofuInstalled).toBe('boolean');
});
