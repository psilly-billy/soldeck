/**
 * What a review of the OpenTofu command code found after the first fixes:
 * - a caller's variable could still name an identity to OpenTofu (another spelling on Windows,
 *   or a variable the list did not know) or change one of Soldeck's own `TF_*` settings;
 * - a sign-in file given as a relative path worked for Soldeck and failed for OpenTofu, which
 *   runs in another folder;
 * - Google's reason for refusing the records bucket was replaced by a fixed sentence;
 * - the service page read a stored ownership preview without hiding what the account cannot reach.
 */
import { randomUUID } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { isAbsolute, join, relative } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OwnershipChange } from '../packages/core/src/resource-adoption';
import { StateLocationError } from '../packages/core/src/state-location';
import { UserCredentials } from '../apps/worker/src/gcp-user-credentials';
import { GcpResourceAdoptionAdapter, OwnershipFailure } from '../apps/worker/src/resource-adoption-adapter';
import { executeTofu, initTofuSession } from '../apps/worker/src/tofu-command';

let folder: string;

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'soldeck-identity-hardening-'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  await rm(folder, { recursive: true, force: true });
});

describe('a variable handed to an OpenTofu command by its caller', () => {
  it('cannot name an identity under any spelling, nor change a TF_ setting, but can pass input values', async () => {
    // Node stands in for OpenTofu and prints the environment it was started with.
    vi.stubEnv('SOLDECK_TOFU_BIN', process.execPath);
    await writeFile(join(folder, 'init'), 'process.stdout.write(JSON.stringify(process.env));');
    await writeFile(join(folder, 'plan'), 'process.stdout.write(JSON.stringify(process.env));');
    const seen: Record<string, string>[] = [];
    const run = await initTofuSession({
      cwd: folder,
      bucket: 'b',
      prefix: 'p',
      describeCredentials: async () => ({ path: '/real/adc.json' }),
      accessToken: async () => 'real-token',
      extraEnv: {
        google_application_credentials: '/other/adc.json',
        Google_Oauth_Access_Token: 'other-token',
        GOOGLE_IMPERSONATE_SERVICE_ACCOUNT: 'other@example.iam.gserviceaccount.com',
        GOOGLE_API_KEY: 'other-key',
        GCE_METADATA_HOST: '127.0.0.1:1',
        USER_PROJECT_OVERRIDE: 'true',
        TF_CLI_ARGS: '-lock=false',
        tf_in_automation: '0',
        TF_VAR_project_id: 'example-project',
      },
      execute: async (args, options) => {
        const out = await executeTofu([args[0]!], options);
        seen.push(JSON.parse(out) as Record<string, string>);
        return out;
      },
    });
    await run(['plan']);
    expect(seen).toHaveLength(2);
    for (const env of seen) {
      const values = Object.values(env);
      const upper = Object.fromEntries(Object.entries(env).map(([name, value]) => [name.toUpperCase(), value]));
      expect(values).not.toContain('/other/adc.json');
      expect(values).not.toContain('other-token');
      expect(upper.GOOGLE_IMPERSONATE_SERVICE_ACCOUNT).toBeUndefined();
      expect(upper.GOOGLE_API_KEY).toBeUndefined();
      expect(upper.GCE_METADATA_HOST).toBeUndefined();
      expect(upper.USER_PROJECT_OVERRIDE).toBeUndefined();
      expect(upper.TF_CLI_ARGS).toBeUndefined();
      expect(upper.TF_IN_AUTOMATION).not.toBe('0');
      expect(upper.TF_VAR_PROJECT_ID).toBe('example-project');
    }
  });
});

describe('a sign-in file given as a relative path', () => {
  const file = JSON.stringify({ type: 'authorized_user', client_id: 'c', client_secret: 's', refresh_token: 'r' });

  it('is described by its absolute path, because OpenTofu runs in another folder', async () => {
    await writeFile(join(folder, 'adc.json'), file);
    const explicit = new UserCredentials({ env: { GOOGLE_APPLICATION_CREDENTIALS: relative(process.cwd(), join(folder, 'adc.json')) } });
    const described = await explicit.describe();
    expect(described.path).toBe(join(folder, 'adc.json'));
    expect(isAbsolute(described.path!)).toBe(true);
  });

  it('holds for the gcloud settings folder too', async () => {
    await mkdir(join(folder, 'gcloud'));
    await writeFile(join(folder, 'gcloud', 'application_default_credentials.json'), file);
    const configured = new UserCredentials({ env: { CLOUDSDK_CONFIG: relative(process.cwd(), join(folder, 'gcloud')) } });
    expect(configured.wellKnownFile()).toBe(join(folder, 'gcloud', 'application_default_credentials.json'));
    expect(isAbsolute((await configured.describe()).path!)).toBe(true);
  });
});

describe('a records bucket Google refuses to create', () => {
  it('is shown with Google\'s reason, not as an unforeseen error', async () => {
    const reason = "This project's records bucket is not created yet. Your Google account doesn't have storage.buckets.create on example-project.";
    const adapter = new GcpResourceAdoptionAdapter(async () => {
      throw new StateLocationError('failed', reason);
    });
    const change: OwnershipChange = {
      id: randomUUID(), organizationId: randomUUID(), cloudTargetId: randomUUID(), environmentId: randomUUID(),
      externalResourceId: randomUUID(), managedResourceId: randomUUID(), action: 'adopt', status: 'planning',
      identity: { projectId: 'example-project', region: 'europe-west1', nativeName: 'web' },
      createdAt: new Date().toISOString(), preview: null, previewDigest: null, expiresAt: null, completedAt: null, errorMessage: null,
    };
    const error = await adapter.inspect(change, { fingerprint: 'fp', stateVersion: null, bundleDigest: null }).then(() => null, e => e as Error);
    expect(error).toBeInstanceOf(OwnershipFailure);
    expect(error?.message).toBe(reason);
  });
});

describe('the service page', () => {
  it('passes a stored ownership preview through the reader filter before showing it', async () => {
    const source = await readFile(new URL('../apps/web/src/app/services/[origin]/[id]/page.tsx', import.meta.url), 'utf8');
    const start = source.indexOf('const findActiveOwnershipChange');
    const loader = source.slice(start, source.indexOf("if (origin === 'managed')", start));
    expect(start).toBeGreaterThan(0);
    expect(loader).toContain('FROM resource_ownership_changes');
    expect(loader).toMatch(/dependenciesForReader\(pool, auth\.actor\.organizationId, hidden, change\.preview\.dependencies\)/);
    // Nothing else in the page reads that table directly.
    expect(source.split('FROM resource_ownership_changes')).toHaveLength(2);
  });
});
