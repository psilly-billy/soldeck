/**
 * OpenTofu's state lock, taken by Soldeck itself (packages/gcp/src/tofu-state-lock.ts): which
 * commands take it, that it is created only where none exists, that Soldeck removes exactly the lock
 * its own command took once that command has ended, however it ended, and that it never removes a
 * lock somebody else holds; that one is described in a sentence that says how to release it.
 *
 * The last part runs the real `tofu` against a local stand-in for Cloud Storage, with a hard stop
 * of a running `apply`, and the documented `tofu force-unlock` step. Nothing talks to Google.
 */
import { spawn, spawnSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http';
import type { AddressInfo } from 'node:net';
import { hostname, tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { GcsStructuralArtifactStore, type StructuralArtifactStore } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';
import { assertBackendUnlocked, verifyInterruptedApply } from '../packages/gcp/src/structural-apply-recovery';
import { initTofuSession, resolveTofuBinary, stopProcessTree, type TofuExecutor } from '../apps/worker/src/tofu-command';
import { processRuns, readLockHolder } from '../packages/gcp/src/tofu-lock-holder';
import {
  acquireStateLock, describeStateLock, forgetUnreleasedStateLocks, lockTimeoutMs, releaseStateLock, StateLockHeldError,
  stateLockKey, stateRecordsKey, takesStateLock, TofuLockArgumentError, withoutTofuLock, type TofuStateLockStore,
} from '../packages/gcp/src/tofu-state-lock';

const KEY = 'example/prefix/default.tflock';
const RECORDS = 'example/prefix/default.tfstate';

afterEach(() => {
  forgetUnreleasedStateLocks();
  vi.restoreAllMocks();
});

/** An OpenTofu lock as OpenTofu 1.13.9 writes it (measured), of another program. */
const foreignLock = (who = 'OTHER-PC\\someone@OTHER-PC') => Buffer.from(JSON.stringify({
  ID: 'fa37e07a-6787-a846-bb45-ee31d6dd075b', Operation: 'OperationTypeApply', Info: '', Who: who,
  Version: '1.13.9', Created: '2026-12-09T14:01:18.8976017Z', Path: `gs://example-records/${KEY}`,
}));

describe('which commands take the lock', () => {
  it('plan, apply, destroy, import, refresh, taint, untaint and the state changes; not init, show or output', () => {
    for (const args of [['plan'], ['apply', 'x.tfplan'], ['destroy'], ['import', 'a', 'b'], ['refresh'], ['taint', 'a'], ['untaint', 'a'],
      ['state', 'rm', 'a'], ['state', 'mv', 'a', 'b'], ['state', 'push', 'f'], ['state', 'replace-provider', 'a', 'b']]) {
      expect(takesStateLock(args), args.join(' ')).toBe(true);
    }
    for (const args of [['show', '-json'], ['init'], ['output'], ['state', 'list'], ['state', 'pull'], ['plan', '-lock=false'], ['version']]) {
      expect(takesStateLock(args), args.join(' ')).toBe(false);
    }
  });

  it('runs OpenTofu with its own locking off, and reads the time to wait from -lock-timeout', () => {
    expect(withoutTofuLock(['plan', '-json', '-lock-timeout=60s', '-out=p'])).toEqual(['plan', '-lock=false', '-json', '-out=p']);
    expect(withoutTofuLock(['state', 'rm', '-lock-timeout=60s', 'a.b'])).toEqual(['state', 'rm', '-lock=false', 'a.b']);
    expect(lockTimeoutMs(['plan', '-lock-timeout=60s'])).toBe(60_000);
    expect(lockTimeoutMs(['plan', '-lock-timeout=0s'])).toBe(0);
    expect(lockTimeoutMs(['plan', '-lock-timeout=2m'])).toBe(120_000);
    expect(lockTimeoutMs(['plan'])).toBe(0);
  });
});

describe('taking and removing the lock', () => {
  it('creates the lock in OpenTofu\'s format only where none exists, and removes exactly that one', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const held = await acquireStateLock(store, { bucket: 'example-records', key: KEY, args: ['apply', 'x.tfplan'] });
    const object = await store.get(KEY);
    expect(object.kind).toBe('ok');
    const info = JSON.parse(object.kind === 'ok' ? object.value.bytes.toString() : '{}');
    expect(info).toMatchObject({ Operation: 'OperationTypeApply', Path: `gs://example-records/${KEY}`, Version: 'soldeck' });
    expect(info.Info).toMatch(/^Soldeck \(worker \d+\): OpenTofu apply$/);
    expect(info.Who).toBe(`soldeck@${hostname()}`);
    expect(Date.parse(info.Created)).not.toBeNaN();
    expect(await releaseStateLock(store, 'example-records', held)).toBe(true);
    expect((await store.exists(KEY))).toEqual({ kind: 'ok', value: false });
  });

  it('never removes a lock that replaced its own meanwhile', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const held = await acquireStateLock(store, { bucket: 'b', key: KEY, args: ['plan'] });
    // Somebody released Soldeck's lock by hand and took one of their own.
    await store.remove(KEY, held.generation);
    await store.put(KEY, foreignLock(), '0');
    await releaseStateLock(store, 'b', held);
    const left = await store.get(KEY);
    expect(left.kind === 'ok' && left.value.bytes.equals(foreignLock())).toBe(true);
  });

  it('waits for a held lock as long as -lock-timeout says, then names who holds it and how to release it', async () => {
    const store = new InMemoryStructuralArtifactStore();
    await store.put(KEY, foreignLock(), '0');
    let clock = 0;
    const waits: number[] = [];
    const error = await acquireStateLock(store, {
      bucket: 'example-records', key: KEY, args: ['plan', '-lock-timeout=5s'],
      now: () => clock, sleep: async ms => { waits.push(ms); clock += ms; },
    }).then(() => null, failure => failure as Error);
    expect(error).toBeInstanceOf(StateLockHeldError);
    expect(waits).toEqual([2_000, 2_000, 1_000]);
    const generation = (await store.get(KEY) as { value: { generation: string } }).value.generation;
    expect(error!.message).toBe('The OpenTofu backend lock is held. OpenTofu on another computer took it for an apply at 2026-12-09 14:01 UTC; '
      + `its lock ID is ${generation}. Soldeck removes a lock by itself only when it can prove that the program that took it has stopped, so another program may `
      + 'still be working on these records. If none is (no Soldeck worker and no OpenTofu run by hand is working on this Environment): '
      + 'where a change or a teardown waits for you to recover it, use "Release the lock and check again" there; otherwise delete the object '
      + `gs://example-records/${KEY} if its generation is still ${generation}. See "OpenTofu's lock on the records is held" in the troubleshooting guide.`);
    // No command line to type.
    expect(error!.message).not.toContain('tofu force-unlock');
    // The name of the computer's user is not repeated.
    expect(error!.message).not.toContain('someone');
    // The lock is untouched.
    expect((await store.get(KEY) as { value: { bytes: Buffer } }).value.bytes.equals(foreignLock())).toBe(true);
  });

  it('says "this computer" for a lock taken here, and that a Soldeck worker took it', () => {
    const lock = { generation: '7', bytes: Buffer.from(JSON.stringify({ Info: 'Soldeck (worker 1): OpenTofu plan', Operation: 'OperationTypePlan', Who: `soldeck@${hostname()}`, Created: '2026-12-09T10:00:00Z' })) };
    expect(describeStateLock(null, KEY, lock)).toMatch(/^The OpenTofu backend lock is held\. A Soldeck worker on this computer took it for a plan at 2026-12-09 10:00 UTC; its lock ID is 7\./);
    expect(describeStateLock(null, KEY, lock)).toContain(`delete the object ${KEY} in the records bucket if its generation is still 7`);
  });

  it('removes a lock of its own whose removal failed when a later command meets exactly that lock, and no other', async () => {
    let failRemove = true;
    const store = new InMemoryStructuralArtifactStore((operation) => operation === 'remove' && failRemove ? new Error('offline') : undefined);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const held = await acquireStateLock(store, { bucket: 'b', key: KEY, args: ['apply'] });
    expect(await releaseStateLock(store, 'b', held)).toBe(false);
    failRemove = false;
    // The next command of this worker: the remembered lock is removed, and a new one is taken.
    const next = await acquireStateLock(store, { bucket: 'b', key: KEY, args: ['plan'] });
    expect(next.generation).not.toBe(held.generation);
    await releaseStateLock(store, 'b', next);

    // A remembered generation that is not the one in the bucket any more is not a licence to remove another lock.
    failRemove = true;
    const third = await acquireStateLock(store, { bucket: 'b', key: KEY, args: ['apply'] });
    await releaseStateLock(store, 'b', third);
    failRemove = false;
    await store.remove(KEY, third.generation);
    await store.put(KEY, foreignLock(), '0');
    await expect(acquireStateLock(store, { bucket: 'b', key: KEY, args: ['plan'] })).rejects.toBeInstanceOf(StateLockHeldError);
    expect((await store.get(KEY) as { value: { bytes: Buffer } }).value.bytes.equals(foreignLock())).toBe(true);
  });
});

describe('every command of a session', () => {
  /** A stand-in OpenTofu whose commands end when the test says. */
  function controlledTofu() {
    const pending: { args: readonly string[]; settle: (error?: Error) => void; lockedDuring: boolean }[] = [];
    let store: InMemoryStructuralArtifactStore;
    const execute: TofuExecutor = (args, options) => new Promise<string>((resolve, reject) => {
      const entry = { args, lockedDuring: false, settle: (error?: Error) => (error ? reject(error) : resolve('')) };
      void store.exists(KEY).then(found => { entry.lockedDuring = found.kind === 'ok' && found.value; });
      if (args[0] === 'init') return resolve('');
      pending.push(entry);
      options.signal?.addEventListener('abort', () => {
        // Like executeTofu: the process is stopped, and the promise settles once it has ended.
        setTimeout(() => entry.settle(new Error('OpenTofu apply was stopped before it finished.')), 20);
      }, { once: true });
    });
    return {
      pending,
      session: async (s: InMemoryStructuralArtifactStore, signal?: AbortSignal) => {
        store = s;
        // `tofu init` wrote the records (the stand-in does not).
        await s.put(RECORDS, Buffer.from('{}'), '0');
        return initTofuSession({
          cwd: tmpdir(), bucket: 'example-records', prefix: 'example/prefix', execute, stateLock: s, signal,
          describeCredentials: async () => ({ path: null }), accessToken: async () => 'made-up-token',
        });
      },
    };
  }

  it('holds the lock while OpenTofu runs with its own locking off, and removes it when the command succeeds, fails or is stopped', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const stop = new AbortController();
    const tofu = controlledTofu();
    const run = await tofu.session(store, stop.signal);

    const plan = run(['plan', '-lock-timeout=60s', '-out=p']);
    await vi.waitFor(() => expect(tofu.pending).toHaveLength(1));
    expect(tofu.pending[0]!.args).toEqual(['plan', '-lock=false', '-out=p']);
    await vi.waitFor(() => expect(tofu.pending[0]!.lockedDuring).toBe(true));
    tofu.pending[0]!.settle();
    await plan;
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: false });

    const failing = run(['apply', '-lock-timeout=60s', 'p']).catch(error => error as Error);
    await vi.waitFor(() => expect(tofu.pending).toHaveLength(2));
    tofu.pending[1]!.settle(new Error('OpenTofu apply failed: Error: made up'));
    expect((await failing as Error).message).toContain('made up');
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: false });

    // Stopped hard while it ran: the lock stays until the process has ended, then it goes.
    const stopped = run(['apply', '-lock-timeout=60s', 'p']).catch(error => error as Error);
    await vi.waitFor(() => expect(tofu.pending).toHaveLength(3));
    stop.abort();
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: true });
    expect((await stopped as Error).message).toBe('OpenTofu apply was stopped before it finished.');
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: false });
  });

  it('keeps the lock while the command has not ended', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const tofu = controlledTofu();
    const run = await tofu.session(store);
    void run(['apply', 'p']);
    await vi.waitFor(() => expect(tofu.pending).toHaveLength(1));
    await new Promise(resolve => setTimeout(resolve, 50));
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: true });
  });

  it('does not start OpenTofu while somebody else holds the lock, and leaves that lock alone', async () => {
    const store = new InMemoryStructuralArtifactStore();
    await store.put(KEY, foreignLock(), '0');
    const tofu = controlledTofu();
    const run = await tofu.session(store);
    await expect(run(['plan', '-lock-timeout=0s'])).rejects.toThrow(/^The OpenTofu backend lock is held\. OpenTofu on another computer/);
    expect(tofu.pending).toHaveLength(0);
    expect((await store.get(KEY) as { value: { bytes: Buffer } }).value.bytes.equals(foreignLock())).toBe(true);
  });

  it('leaves commands that do not take the lock as they are', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const seen: (readonly string[])[] = [];
    const run = await initTofuSession({
      cwd: tmpdir(), bucket: 'b', prefix: 'example/prefix', stateLock: store,
      execute: async args => { seen.push(args); return ''; },
      describeCredentials: async () => ({ path: null }), accessToken: async () => 't',
    });
    await run(['show', '-json', 'p']);
    await run(['plan', '-lock=false']);
    expect(seen.slice(1)).toEqual([['show', '-json', 'p'], ['plan', '-lock=false']]);
  });
});

describe('recovery that finds a lock', () => {
  it('says who holds it, since when and how to release it, instead of a bare "held"', async () => {
    const store = new InMemoryStructuralArtifactStore();
    await store.put(KEY, foreignLock(), '0');
    const error = await assertBackendUnlocked(store, 'example/prefix').then(() => null, failure => failure as Error);
    expect(error?.message).toMatch(/^The OpenTofu backend lock is held\. OpenTofu on another computer took it for an apply at 2026-12-09 14:01 UTC; its lock ID is 1\. /);
    expect(error?.message).toContain('"Release the lock and check again"');
    // And the reason of an interrupted apply carries the same sentence.
    const reason = await verifyInterruptedApply(store, 'example/prefix',
      { phase: 'apply_started', planDigest: 'a'.repeat(64), changeId: 'c', runId: 'r', preApplyState: null },
      { format_version: '1.2', planned_values: {} }, async () => ({ persistedState: {}, refreshedState: {} }));
    expect(reason).toBe(error?.message);
  });

  it('names the lock object with its bucket, gs://<bucket>/<path>, when the store knows its bucket', async () => {
    const inner = new InMemoryStructuralArtifactStore();
    await inner.put(KEY, foreignLock(), '0');
    const store = Object.assign(Object.create(inner) as InMemoryStructuralArtifactStore, { location: 'gs://example-records' });
    const error = await assertBackendUnlocked(store, 'example/prefix').then(() => null, failure => failure as Error);
    expect(error?.message).toContain(`delete the object gs://example-records/${KEY} if its generation is still 1`);
  });
});

// --- The real `tofu` against a local stand-in for Cloud Storage ---

const tofuInstalled = (() => {
  try {
    return spawnSync(resolveTofuBinary().file, ['version'], { windowsHide: true, stdio: 'ignore' }).status === 0;
  } catch {
    return false;
  }
})();

/** Cloud Storage as the gcs backend and Soldeck use it: objects with generations, conditional writes and deletes. */
async function startFakeStorage() {
  const objects = new Map<string, { bytes: Buffer; generation: number }>();
  const uploads = new Map<string, { bucket: string; name: string; ifGenerationMatch: string | null }>();
  let generation = 1000;
  const send = (res: ServerResponse, status: number, body: unknown, headers: Record<string, string> = {}) => {
    const bytes = Buffer.isBuffer(body) ? body : Buffer.from(typeof body === 'string' ? body : JSON.stringify(body));
    res.writeHead(status, { 'Content-Type': 'application/json', 'Content-Length': bytes.length, ...headers });
    res.end(bytes);
  };
  const resource = (bucket: string, name: string, entry: { bytes: Buffer; generation: number }) => ({
    kind: 'storage#object', name, bucket, generation: String(entry.generation), metageneration: '1', size: String(entry.bytes.length),
    timeCreated: '2026-01-01T00:00:00.000Z', updated: '2026-01-01T00:00:00.000Z',
  });
  const precondition = (key: string, match: string | null) => match !== null && String(objects.get(key)?.generation ?? 0) !== match;
  const store = (res: ServerResponse, bucket: string, name: string, bytes: Buffer, match: string | null) => {
    const key = `${bucket}/${name}`;
    if (precondition(key, match)) return send(res, 412, { error: { code: 412, message: 'Precondition Failed' } });
    const entry = { bytes, generation: ++generation };
    objects.set(key, entry);
    return send(res, 200, resource(bucket, name, entry));
  };
  const multipart = (contentType: string, body: Buffer) => {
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
    return { name: (JSON.parse(parts[0]?.toString() || '{}') as { name?: string }).name, data: parts[1] ?? Buffer.alloc(0) };
  };
  const handle = (req: IncomingMessage, res: ServerResponse, body: Buffer) => {
    const url = new URL(req.url ?? '/', 'http://local');
    const path = decodeURIComponent(url.pathname);
    const match = url.searchParams.get('ifGenerationMatch');
    const upload = /^\/upload\/storage\/v1\/b\/([^/]+)\/o$/.exec(path);
    if (upload) {
      const type = url.searchParams.get('uploadType');
      if (req.method === 'POST' && type === 'multipart') {
        const { name, data } = multipart(req.headers['content-type'] ?? '', body);
        return store(res, upload[1]!, name ?? url.searchParams.get('name')!, data, match);
      }
      if (req.method === 'POST' && type === 'media') return store(res, upload[1]!, url.searchParams.get('name')!, body, match);
      if (req.method === 'POST' && type === 'resumable') {
        const id = `upload-${uploads.size + 1}`;
        const metadata = body.length ? JSON.parse(body.toString()) as { name?: string } : {};
        uploads.set(id, { bucket: upload[1]!, name: metadata.name ?? url.searchParams.get('name')!, ifGenerationMatch: match });
        return send(res, 200, '', { Location: `http://${req.headers.host}/upload/storage/v1/b/${upload[1]}/o?uploadType=resumable&upload_id=${id}` });
      }
      const pending = uploads.get(url.searchParams.get('upload_id') ?? '');
      if (req.method === 'PUT' && pending) return store(res, pending.bucket, pending.name, body, pending.ifGenerationMatch);
    }
    const list = /^\/storage\/v1\/b\/([^/]+)\/o$/.exec(path);
    if (list && req.method === 'GET') {
      const prefix = url.searchParams.get('prefix') ?? '';
      return send(res, 200, { kind: 'storage#objects', items: [...objects].filter(([key]) => key.startsWith(`${list[1]}/${prefix}`))
        .map(([key, value]) => resource(list[1]!, key.slice(list[1]!.length + 1), value)) });
    }
    const object = /^\/storage\/v1\/b\/([^/]+)\/o\/(.+)$/.exec(path);
    if (object) {
      const key = `${object[1]}/${object[2]}`;
      const found = objects.get(key);
      if (!found) return send(res, 404, { error: { code: 404, message: 'No such object' } });
      if (req.method === 'DELETE') {
        if (precondition(key, match)) return send(res, 412, { error: { code: 412, message: 'Precondition Failed' } });
        objects.delete(key);
        res.writeHead(204);
        return res.end();
      }
      if (url.searchParams.get('alt') === 'media') {
        if (precondition(key, match)) return send(res, 412, { error: { code: 412, message: 'Precondition Failed' } });
        return send(res, 200, found.bytes, { 'x-goog-generation': String(found.generation) });
      }
      return send(res, 200, resource(object[1]!, object[2]!, found));
    }
    const xml = /^\/([^/]+)\/(.+)$/.exec(path);
    if (xml && (req.method === 'GET' || req.method === 'HEAD')) {
      const found = objects.get(`${xml[1]}/${xml[2]}`);
      if (!found) return send(res, 404, 'NoSuchKey', { 'Content-Type': 'application/xml' });
      return send(res, 200, found.bytes, { 'x-goog-generation': String(found.generation), 'Content-Type': 'application/octet-stream' });
    }
    return send(res, 404, { error: { code: 404, message: `The stand-in does not know ${req.method} ${path}` } });
  };
  const server = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on('data', chunk => chunks.push(chunk as Buffer));
    req.on('end', () => handle(req, res, Buffer.concat(chunks)));
  });
  await new Promise<void>(resolve => server.listen(0, '127.0.0.1', resolve));
  const origin = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  return {
    origin, objects,
    close: () => new Promise<void>(resolve => { server.closeAllConnections(); server.close(() => resolve()); }),
  };
}

/** A module whose apply runs for ten minutes, so it can be stopped in the middle. */
const SLOW_MODULE = `terraform {
  backend "gcs" {}
}

resource "terraform_data" "slow" {
  input = "lock test"
  provisioner "local-exec" {
    command = "${process.platform === 'win32' ? 'ping -n 600 127.0.0.1 > NUL' : 'sleep 600'}"
  }
}
`;

describe.skipIf(!tofuInstalled)('a hard stop of a real OpenTofu apply (local stand-in for Cloud Storage)', () => {
  const cleanups: (() => Promise<unknown>)[] = [];
  afterEach(async () => {
    for (const cleanup of cleanups.splice(0).reverse()) await cleanup().catch(() => {});
  });

  async function setUp() {
    const storage = await startFakeStorage();
    const root = await mkdtemp(join(tmpdir(), 'soldeck-lock-test-'));
    cleanups.push(() => rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 }), storage.close);
    let count = 0;
    const session = async (options: { stateLock?: null; signal?: AbortSignal } = {}) => {
      const cwd = join(root, `work-${++count}`);
      await mkdir(cwd, { recursive: true });
      await writeFile(join(cwd, 'main.tf'), SLOW_MODULE);
      return {
        cwd,
        run: await initTofuSession({
          cwd, bucket: 'example-records', prefix: 'example/prefix', timeout: 120_000,
          // The records bucket as the worker reaches it (here: the stand-in), unless the test leaves the lock to OpenTofu.
          stateLock: options.stateLock === null ? null
            : new GcsStructuralArtifactStore('example-records', async () => 'made-up-token', fetch, { origin: storage.origin, retryDelaysMs: [] }),
          ...(options.signal ? { signal: options.signal } : {}),
          extraEnv: { GOOGLE_BACKEND_STORAGE_CUSTOM_ENDPOINT: `${storage.origin}/storage/v1/` },
          describeCredentials: async () => ({ path: null }), accessToken: async () => 'made-up-token',
        }),
      };
    };
    const lockObject = () => storage.objects.get(`example-records/${KEY}`);
    return { storage, session, lockObject };
  }

  /** Plans the slow module, starts its apply and stops it hard once the apply is under way. */
  async function stoppedApply(session: Awaited<ReturnType<typeof setUp>>['session'], options: { stateLock?: null } = {}, watch?: () => unknown) {
    const stop = new AbortController();
    const { run } = await session({ ...options, signal: stop.signal });
    await run(['plan', '-input=false', '-no-color', '-lock-timeout=60s', '-out=saved.tfplan']);
    const apply = run(['apply', '-input=false', '-no-color', '-lock-timeout=60s', 'saved.tfplan']).then(() => null, error => error as Error);
    // The provisioner is running: the lock is there (taken by Soldeck, or by OpenTofu itself).
    await vi.waitFor(() => expect(watch?.() ?? true).toBeTruthy(), { timeout: 30_000, interval: 200 });
    await new Promise(resolve => setTimeout(resolve, 3_000));
    stop.abort();
    return apply;
  }

  it('leaves no lock behind: Soldeck removes the lock of its stopped apply once OpenTofu has ended, and the next plan runs', async () => {
    const { session, lockObject } = await setUp();
    const error = await stoppedApply(session, {}, lockObject);
    expect(error?.message).toBe('OpenTofu apply was stopped before it finished.');
    expect(lockObject()).toBeUndefined();
    const { run } = await session();
    await expect(run(['plan', '-input=false', '-no-color', '-lock-timeout=0s', '-out=again.tfplan'])).resolves.toBeDefined();
    expect(lockObject()).toBeUndefined();
  }, 120_000);

  it('does not remove a lock OpenTofu took itself; it names it, and the documented force-unlock releases it', async () => {
    const { session, lockObject } = await setUp();
    // OpenTofu takes the lock itself (as before this change, or as OpenTofu run by hand does) and is stopped hard.
    const error = await stoppedApply(session, { stateLock: null }, lockObject);
    expect(error?.message).toBe('OpenTofu apply was stopped before it finished.');
    const left = lockObject();
    expect(left, 'a hard stop leaves the lock OpenTofu took').toBeDefined();
    expect(JSON.parse(left!.bytes.toString()).Info).toBe('');

    // Soldeck cannot tell whose it is, so it does not start and does not touch it.
    const { run } = await session();
    const held = await run(['plan', '-input=false', '-no-color', '-lock-timeout=0s', '-out=p.tfplan']).then(() => null, failure => failure as Error);
    expect(held?.message).toMatch(new RegExp(`^The OpenTofu backend lock is held\\. OpenTofu on this computer took it for an apply at .+; its lock ID is ${left!.generation}\\.`));
    expect(held?.message).toContain(`if its generation is still ${left!.generation}`);
    expect(lockObject()).toBe(left);

    // The documented step, with the ID from the message, releases exactly that lock.
    const manual = await session({ stateLock: null });
    await manual.run(['force-unlock', '-force', String(left!.generation)]);
    expect(lockObject()).toBeUndefined();
    await expect(run(['plan', '-input=false', '-no-color', '-lock-timeout=0s', '-out=p.tfplan'])).resolves.toBeDefined();
  }, 180_000);
});

describe.skipIf(!tofuInstalled)('a worker stopped hard in the middle of a real OpenTofu apply (local stand-in for Cloud Storage)', () => {
  const INSTALL = '6f1c2b8e-4d3a-4c55-9a1e-0b7d2c3e4f50';
  const repository = join(import.meta.dirname, '..');
  const url = (path: string) => pathToFileURL(join(repository, path)).href;
  /** The worker: takes Soldeck's lock and runs plan and apply of the slow module, as the runner does. */
  const WORKER = `import { initTofuSession } from ${JSON.stringify(url('apps/worker/src/tofu-command.ts'))};
import { GcsStructuralArtifactStore } from ${JSON.stringify(url('packages/gcp/src/structural-artifact-store.ts'))};
const [origin, cwd, installId] = process.argv.slice(2);
const store = new GcsStructuralArtifactStore('example-records', async () => 'made-up-token', fetch, { origin, retryDelaysMs: [] });
const run = await initTofuSession({
  cwd, bucket: 'example-records', prefix: 'example/prefix', timeout: 600000, stateLock: store, installId,
  extraEnv: { GOOGLE_BACKEND_STORAGE_CUSTOM_ENDPOINT: origin + '/storage/v1/' },
  describeCredentials: async () => ({ path: null }), accessToken: async () => 'made-up-token',
});
await run(['plan', '-input=false', '-no-color', '-lock-timeout=60s', '-out=saved.tfplan']);
await run(['apply', '-input=false', '-no-color', '-lock-timeout=60s', 'saved.tfplan']);
`;

  it('keeps the lock while the OpenTofu it started still runs, and removes it once that has ended; the next plan then runs', async () => {
    const storage = await startFakeStorage();
    const root = await mkdtemp(join(tmpdir(), 'soldeck-stopped-worker-'));
    const holders = join(root, 'holders');
    const cwd = join(root, 'work');
    let tofuPid: number | undefined;
    try {
      await mkdir(cwd, { recursive: true });
      // The provisioner runs outside the working folder and ends by itself: on Windows it outlives OpenTofu and would keep the folder busy.
      const elsewhere = JSON.stringify(tmpdir().replaceAll('\\', '/'));
      await writeFile(join(cwd, 'main.tf'), SLOW_MODULE
        .replace('provisioner "local-exec" {', `provisioner "local-exec" {\n    working_dir = ${elsewhere}`)
        .replace('-n 600', '-n 120').replace('sleep 600', 'sleep 120'));
      await writeFile(join(root, 'worker.mts'), WORKER);
      const worker = spawn(process.execPath, ['--import', 'tsx', join(root, 'worker.mts'), storage.origin, cwd, INSTALL], {
        cwd: repository, env: { ...process.env, SOLDECK_LOCK_HOLDER_DIR: holders }, stdio: 'ignore', windowsHide: true,
      });
      const exited = new Promise(resolve => worker.once('exit', resolve));
      const lockObject = () => storage.objects.get(`example-records/${KEY}`);
      // The apply is under way: Soldeck's lock is there, and the OpenTofu process is recorded on this computer.
      await vi.waitFor(() => {
        const lock = lockObject();
        expect(lock && JSON.parse(lock.bytes.toString()).Operation).toBe('OperationTypeApply');
        expect(readLockHolder(KEY, String(lock!.generation), holders)?.stage).toBe('running');
      }, { timeout: 90_000, interval: 250 });
      await new Promise(resolve => setTimeout(resolve, 3_000));
      // A hard stop of the worker alone (Task Manager, kill -9): OpenTofu, which it started, is not stopped with it.
      worker.kill('SIGKILL');
      await exited;
      const lock = lockObject()!;
      expect(lock, 'the stopped worker could not remove its lock').toBeDefined();
      expect(JSON.parse(lock.bytes.toString()).Info).toBe(`Soldeck (worker ${worker.pid}, install ${INSTALL}): OpenTofu apply`);
      tofuPid = readLockHolder(KEY, String(lock.generation), holders)!.tofuPids[0]!;
      const store = new GcsStructuralArtifactStore('example-records', async () => 'made-up-token', fetch, { origin: storage.origin, retryDelaysMs: [] });
      const check = () => assertBackendUnlocked(store, 'example/prefix', { installId: INSTALL, computer: { holderDirectory: holders } });
      if (processRuns(tofuPid)) {
        // OpenTofu still runs (and could still write the records): the lock stays.
        await expect(check()).rejects.toThrow(/^The OpenTofu backend lock is held\. A Soldeck worker on this computer took it for an apply/);
        expect(lockObject()).toBe(lock);
        if (process.platform === 'win32') stopProcessTree({ pid: tofuPid, kill: () => true });
        else process.kill(tofuPid, 'SIGKILL');
        await vi.waitFor(() => expect(processRuns(tofuPid!)).toBe(false), { timeout: 30_000, interval: 200 });
      }
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      await expect(check()).resolves.toBeUndefined();
      expect(lockObject()).toBeUndefined();
      // The next command works without anybody touching the bucket.
      const run = await initTofuSession({
        cwd, bucket: 'example-records', prefix: 'example/prefix', timeout: 120_000, stateLock: store, installId: INSTALL,
        extraEnv: { GOOGLE_BACKEND_STORAGE_CUSTOM_ENDPOINT: `${storage.origin}/storage/v1/` },
        describeCredentials: async () => ({ path: null }), accessToken: async () => 'made-up-token',
      });
      await expect(run(['plan', '-input=false', '-no-color', '-lock-timeout=0s', '-out=again.tfplan'])).resolves.toBeDefined();
    } finally {
      if (tofuPid && processRuns(tofuPid)) {
        if (process.platform === 'win32') stopProcessTree({ pid: tofuPid, kill: () => true });
        else process.kill(tofuPid, 'SIGKILL');
      }
      await storage.close();
      await rm(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 300 });
    }
  }, 240_000);
});

describe('arguments read the way OpenTofu reads them', () => {
  it('reads every spelling of the lock options, and refuses forms it cannot read', () => {
    expect(lockTimeoutMs(['plan', '-lock-timeout=1m30s'])).toBe(90_000);
    expect(lockTimeoutMs(['plan', '-lock-timeout=1.5s'])).toBe(1_500);
    expect(lockTimeoutMs(['plan', '-lock-timeout=300ms'])).toBe(300);
    expect(lockTimeoutMs(['plan', '--lock-timeout=60s'])).toBe(60_000);
    expect(lockTimeoutMs(['plan', '-lock-timeout', '60s', '-out=p'])).toBe(60_000);
    expect(lockTimeoutMs(['plan', '-lock-timeout=0'])).toBe(0);
    expect(lockTimeoutMs(['plan', '-lock-timeout=10s', '-lock-timeout=20s'])).toBe(20_000);
    for (const args of [['plan', '-lock-timeout=60'], ['plan', '-lock-timeout=forever'], ['plan', '-lock-timeout']]) {
      expect(() => lockTimeoutMs(args), args.join(' ')).toThrow(TofuLockArgumentError);
    }
    expect(takesStateLock(['apply', '--lock=false'])).toBe(false);
    expect(takesStateLock(['apply', '-lock=0'])).toBe(false);
    expect(takesStateLock(['apply', '-lock=FALSE'])).toBe(false);
    expect(takesStateLock(['apply', '-lock=false', '-lock'])).toBe(true);
    expect(() => takesStateLock(['apply', '-lock=nope'])).toThrow(TofuLockArgumentError);
    expect(() => takesStateLock(['-chdir=elsewhere', 'apply'])).toThrow(TofuLockArgumentError);
    expect(withoutTofuLock(['apply', '--lock=true', '-lock', '-lock-timeout', '60s', '--lock-timeout=1m', 'p']))
      .toEqual(['apply', '-lock=false', 'p']);
  });

  it('names the lock object as OpenTofu\'s gcs backend does', () => {
    expect(stateLockKey('soldeck/org/env')).toBe('soldeck/org/env/default.tflock');
    expect(stateLockKey('/soldeck/leading')).toBe('soldeck/leading/default.tflock');
    expect(stateLockKey('ends/with/')).toBe('ends/with/default.tflock');
    expect(stateLockKey('a//b')).toBe('a//b/default.tflock');
    expect(stateRecordsKey('/soldeck/leading')).toBe('soldeck/leading/default.tfstate');
  });

  it('does not run a command whose lock options it cannot read', async () => {
    const store = new InMemoryStructuralArtifactStore();
    await store.put(RECORDS, Buffer.from('{}'), '0');
    const calls: (readonly string[])[] = [];
    const run = await initTofuSession({
      cwd: tmpdir(), bucket: 'example-records', prefix: 'example/prefix', stateLock: store,
      execute: async args => { calls.push(args); return ''; },
      describeCredentials: async () => ({ path: null }), accessToken: async () => 'made-up-token',
    });
    await expect(run(['plan', '-lock-timeout=a while'])).rejects.toThrow(/OpenTofu would not read "-lock-timeout=a while"/);
    expect(calls.map(args => args[0])).toEqual(['init']);
  });
});

describe('a lock whose fate was not known', () => {
  /** An in-memory store whose answers can be lost. */
  function flakyStore() {
    const inner = new InMemoryStructuralArtifactStore();
    const faults = { loseCreateAnswer: false, failReads: 0, failRemove: false };
    const store: TofuStateLockStore & StructuralArtifactStore = Object.assign(Object.create(inner) as InMemoryStructuralArtifactStore, {
      put: async (key: string, bytes: Buffer, match: string) => {
        const result = await inner.put(key, bytes, match);
        return faults.loseCreateAnswer ? { kind: 'storage_error' as const, error: new Error('The answer to the upload was lost.') } : result;
      },
      get: async (key: string) => {
        if (faults.failReads > 0) {
          faults.failReads--;
          return { kind: 'storage_error' as const, error: new Error('GCS object read returned HTTP 404.') };
        }
        return inner.get(key);
      },
      remove: async (key: string, match: string) =>
        faults.failRemove ? { kind: 'storage_error' as const, error: new Error('connection lost') } : inner.remove(key, match),
    });
    return { store, inner, faults };
  }

  it('the check before a plan or apply removes a lock of this worker whose removal failed, by its generation', async () => {
    const { store, faults } = flakyStore();
    const held = await acquireStateLock(store, { bucket: 'example-records', key: KEY, args: ['apply'] });
    faults.failRemove = true;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    expect(await releaseStateLock(store, 'example-records', held)).toBe(false);
    faults.failRemove = false;
    await expect(assertBackendUnlocked(store, 'example/prefix')).resolves.toBeUndefined();
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: false });
  });

  it('the check leaves a lock alone that replaced the one whose removal failed', async () => {
    const { store, inner, faults } = flakyStore();
    const held = await acquireStateLock(store, { bucket: 'example-records', key: KEY, args: ['apply'] });
    faults.failRemove = true;
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    await releaseStateLock(store, 'example-records', held);
    faults.failRemove = false;
    // Somebody released it by hand (force-unlock), and OpenTofu run by hand took a new one.
    await inner.remove(KEY, held.generation);
    await inner.put(KEY, Buffer.from(JSON.stringify({ Operation: 'OperationTypeApply', Who: 'someone@elsewhere' })), '0');
    await expect(assertBackendUnlocked(store, 'example/prefix')).rejects.toThrow(/^The OpenTofu backend lock is held\. OpenTofu on another computer/);
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: true });
  });

  it('a lock whose create answer was lost is read back and held by the command', async () => {
    const { store, faults } = flakyStore();
    faults.loseCreateAnswer = true;
    const held = await acquireStateLock(store, { bucket: 'example-records', key: KEY, args: ['apply'] });
    faults.loseCreateAnswer = false;
    expect(held.generation).toMatch(/^\d+$/);
    expect(await releaseStateLock(store, 'example-records', held)).toBe(true);
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: false });
  });

  it('a lock whose create answer was lost and could not be read back is remembered and removed by the next check', async () => {
    const { store, faults } = flakyStore();
    faults.loseCreateAnswer = true;
    faults.failReads = 1;
    await expect(acquireStateLock(store, { bucket: 'example-records', key: KEY, args: ['apply'] })).rejects.toThrow('The answer to the upload was lost.');
    faults.loseCreateAnswer = false;
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: true });
    await expect(assertBackendUnlocked(store, 'example/prefix')).resolves.toBeUndefined();
    expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: false });
  });

  it('a lock released while it was being read does not fail the command that waits for it', async () => {
    const { store, inner, faults } = flakyStore();
    const other = await inner.put(KEY, Buffer.from(JSON.stringify({ Operation: 'OperationTypeApply', Who: 'someone@elsewhere' })), '0');
    // The holder removes its lock between the two requests of the read.
    const get = store.get.bind(store);
    let first = true;
    store.get = async key => {
      if (first && other.kind === 'ok') {
        first = false;
        await inner.remove(KEY, other.value);
        faults.failReads = 1;
      }
      return get(key);
    };
    const held = await acquireStateLock(store, { bucket: 'example-records', key: KEY, args: ['apply', '-lock-timeout=60s'], sleep: async () => {} });
    expect(held.generation).toMatch(/^\d+$/);
  });
});

describe('records that do not exist yet', () => {
  it('leaves the lock to OpenTofu while the records object does not exist, because OpenTofu then takes its own whatever -lock says', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const calls: { args: readonly string[]; locked: boolean }[] = [];
    const run = await initTofuSession({
      cwd: tmpdir(), bucket: 'example-records', prefix: 'example/prefix', stateLock: store,
      execute: async args => {
        const lock = await store.exists(KEY);
        calls.push({ args, locked: lock.kind === 'ok' && lock.value });
        return '';
      },
      describeCredentials: async () => ({ path: null }), accessToken: async () => 'made-up-token',
    });
    await run(['apply', '-lock-timeout=60s', 'p']);
    expect(calls.at(-1)).toEqual({ args: ['apply', '-lock-timeout=60s', 'p'], locked: false });
    await store.put(RECORDS, Buffer.from('{}'), '0');
    await run(['apply', '-lock-timeout=60s', 'p']);
    expect(calls.at(-1)).toEqual({ args: ['apply', '-lock=false', 'p'], locked: true });
  });
});

describe('text from somebody else\'s lock', () => {
  it('takes only a short word from Operation, and only digits as the lock ID', () => {
    const lock = (operation: string, generation = '42') => ({ generation, bytes: Buffer.from(JSON.stringify({ Operation: operation, Who: 'x@elsewhere' })) });
    const long = describeStateLock('b', KEY, lock('A'.repeat(50_000)));
    expect(long.length).toBeLessThan(1_000);
    expect(long).toContain('took it for a command at');
    expect(describeStateLock('b', KEY, lock('OperationTypeApply'))).toContain('took it for an apply at');
    expect(describeStateLock('b', KEY, lock('apply; see https://example.com/?token=secret'))).toContain('took it for a command at');
    expect(describeStateLock('b', KEY, lock('OperationTypeApply', '42 or anything'))).toContain('its lock ID is unknown');
    expect(describeStateLock('b', KEY, { generation: '7', bytes: Buffer.alloc(100_000, 'a') })).toContain('OpenTofu on an unknown computer took it for a command');
  });
});

describe('the real store against a local stand-in for Cloud Storage', () => {
  it('removes its lock only with the generation condition: a lock that replaced it stays', async () => {
    const storage = await startFakeStorage();
    try {
      const requests: { method: string; url: string }[] = [];
      const recording: typeof fetch = (input, init) => {
        requests.push({ method: init?.method ?? 'GET', url: String(input) });
        return fetch(input, init);
      };
      const store = new GcsStructuralArtifactStore('example-records', async () => 'made-up-token', recording, { origin: storage.origin, retryDelaysMs: [] });
      const held = await acquireStateLock(store, { bucket: 'example-records', key: KEY, args: ['apply'] });
      // `tofu force-unlock`, then OpenTofu run by hand takes a new lock.
      storage.objects.delete(`example-records/${KEY}`);
      const other = await store.put(KEY, Buffer.from('{"Operation":"OperationTypeApply"}'), '0');
      expect(other.kind).toBe('ok');
      expect(await releaseStateLock(store, 'example-records', held)).toBe(true);
      expect(await store.exists(KEY)).toEqual({ kind: 'ok', value: true });
      const removal = requests.find(request => request.method === 'DELETE')!;
      expect(new URL(removal.url).searchParams.get('ifGenerationMatch')).toBe(held.generation);
    } finally {
      await storage.close();
    }
  });

  it('a new store for the same bucket (the worker makes one per command) still removes a lock whose removal failed', async () => {
    const storage = await startFakeStorage();
    try {
      let failDelete = true;
      const flaky: typeof fetch = (input, init) =>
        init?.method === 'DELETE' && failDelete ? Promise.reject(new TypeError('fetch failed')) : fetch(input, init);
      const store = () => new GcsStructuralArtifactStore('example-records', async () => 'made-up-token', flaky, { origin: storage.origin, retryDelaysMs: [] });
      const held = await acquireStateLock(store(), { bucket: 'example-records', key: KEY, args: ['apply'] });
      vi.spyOn(console, 'warn').mockImplementation(() => {});
      expect(await releaseStateLock(store(), 'example-records', held)).toBe(false);
      failDelete = false;
      await expect(assertBackendUnlocked(store(), 'example/prefix')).resolves.toBeUndefined();
      expect(storage.objects.has(`example-records/${KEY}`)).toBe(false);
    } finally {
      await storage.close();
    }
  });
});
