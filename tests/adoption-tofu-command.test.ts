import { existsSync, statSync } from 'node:fs';
import { writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { OwnershipChange } from '../packages/core/src/resource-adoption';
import { TOFU_BINARY_SCRIPT_REFUSAL, tofuStartFailureMessage } from '../packages/core/src/tofu-binary';
import { adoptedServiceAddress, adoptedServiceProviderId, adoptedServiceStatePrefix } from '../apps/worker/src/adoption-plan';
import { writtenGeneration } from '../packages/gcp/src/structural-artifact-store';
import { InMemoryStructuralArtifactStore } from '../packages/gcp/src/fakes/structural-artifact-store';

const mocks = vi.hoisted(() => ({
  execFile: vi.fn(),
  spawnSync: vi.fn(),
  getUserAccessToken: vi.fn(),
  describeCredentials: vi.fn(),
  readCloudRunService: vi.fn(),
}));

vi.mock('node:child_process', () => ({ execFile: mocks.execFile, spawnSync: mocks.spawnSync }));
vi.mock('../packages/gcp/src/gcp-user-credentials', () => ({
  getUserAccessToken: mocks.getUserAccessToken,
  describeCredentials: mocks.describeCredentials,
}));
vi.mock('../apps/worker/src/gcp-adoption-reader', () => ({
  readCloudRunService: mocks.readCloudRunService,
  describeLiveService: vi.fn(),
}));

import { GcpResourceAdoptionAdapter, OwnershipFailure } from '../apps/worker/src/resource-adoption-adapter';
import {
  copyPrivateFile, createPrivateWorkFolder, executeTofu, initTofuSession, mapTofuCommandError, redactSensitiveText, resolveTofuBinary,
  stopProcessTree, TOFU_ERROR_MESSAGE_LIMIT, tofuCommandEnvironment, tofuCommandIdentity, writePrivateFile, type PrivateFileSystem,
  NO_SIGN_IN_FILE,
} from '../apps/worker/src/tofu-command';
import { checkTofu } from '../scripts/soldeck/checks';
import { defaultProviderCacheDir } from '../apps/worker/src/tofu-provider-cache';

const repositoryRoot = fileURLToPath(new URL('../', import.meta.url));
const identity = { projectId: 'example-project', region: 'us-central1', nativeName: 'web' };

const adoptChange: OwnershipChange = {
  id: 'change-adopt-1',
  organizationId: 'org-1',
  cloudTargetId: 'target-1',
  environmentId: 'env-1',
  externalResourceId: 'ext-1',
  managedResourceId: 'res-1',
  action: 'adopt',
  status: 'planning',
  identity,
  createdAt: '2026-01-01T00:00:00.000Z',
  preview: null, previewDigest: null, expiresAt: null, completedAt: null, errorMessage: null,
};

const releaseChange: OwnershipChange = { ...adoptChange, id: 'change-release-1', action: 'release', status: 'executing' };

const validAdoptionPlanJson = JSON.stringify({
  format_version: '1.2',
  resource_changes: [{
    address: adoptedServiceAddress,
    mode: 'managed',
    type: 'google_cloud_run_v2_service',
    provider_name: 'registry.opentofu.org/hashicorp/google',
    change: {
      actions: ['no-op'],
      importing: { id: adoptedServiceProviderId(identity) },
      after: { project: identity.projectId, location: identity.region, name: identity.nativeName },
    },
  }],
});

const validLiveService = {
  identityVerified: true,
  fingerprint: 'fp-initial',
  spec: {
    name: identity.nativeName, port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 10,
    ingress: 'public', computeDriver: 'cloud_run',
  },
  dependencies: [],
  limitations: [],
};

interface RecordedCall {
  file: string;
  args: string[];
  cwd: string;
  env: Record<string, string | undefined>;
  options: Record<string, unknown>;
}

type Callback = (error: (Error & { code?: unknown }) | null, stdout?: string, stderr?: string) => void;
type Answer = { stdout?: string; stderr?: string; error?: Error & { code?: unknown } } | 'never';

/** Stands in for the OpenTofu program: records every start and answers as `answer` says (success by default). */
function tofuStandIn(answer: (call: RecordedCall) => Answer | undefined = () => undefined) {
  const calls: RecordedCall[] = [];
  const children: { pid: number | undefined; kill: ReturnType<typeof vi.fn> }[] = [];
  mocks.execFile.mockImplementation((file: string, args: string[], options: Record<string, unknown>, callback: Callback) => {
    const call: RecordedCall = {
      file, args: [...args], cwd: options.cwd as string, env: { ...(options.env as Record<string, string>) }, options,
    };
    calls.push(call);
    const child = { pid: undefined as number | undefined, kill: vi.fn(() => callback(Object.assign(new Error('killed'), { killed: true, code: null }), '', '')) };
    children.push(child);
    const reply = answer(call);
    if (reply === 'never') return child;
    if (reply?.error) {
      callback(reply.error, reply.stdout ?? '', reply.stderr ?? '');
    } else if (reply) {
      callback(null, reply.stdout ?? '', reply.stderr ?? '');
    } else if (args[0] === 'plan') {
      void writeFile(join(call.cwd, 'adopt.tfplan'), 'binary-plan').then(() => callback(null, '', ''), error => callback(error as Error));
    } else {
      callback(null, args[0] === 'show' ? validAdoptionPlanJson : '', '');
    }
    return child;
  });
  return { calls, children };
}

function failed(stderr: string, stdout = ''): Answer {
  return { error: Object.assign(new Error('Command failed'), { code: 1 }), stderr, stdout };
}

function seedAdoptedState(store: InMemoryStructuralArtifactStore, change: OwnershipChange) {
  const prefix = adoptedServiceStatePrefix(change.organizationId, change.environmentId!, change.managedResourceId);
  return store.putImmutable(`${prefix}/default.tfstate`, Buffer.from(JSON.stringify({
    version: 4, lineage: 'lin-1', serial: 1,
    resources: [{
      mode: 'managed', type: 'google_cloud_run_v2_service', name: 'adopted',
      provider: 'provider["registry.opentofu.org/hashicorp/google"]',
      instances: [{ attributes: { id: adoptedServiceProviderId(change.identity) } }],
    }],
  })));
}

const newAdapter = () => new GcpResourceAdoptionAdapter('soldeck-state', new InMemoryStructuralArtifactStore());

beforeEach(() => {
  for (const mock of Object.values(mocks)) mock.mockReset();
  mocks.readCloudRunService.mockResolvedValue(validLiveService);
  mocks.describeCredentials.mockResolvedValue({ source: 'gcloud_file', path: '/example/adc.json', fileType: 'authorized_user', quotaProject: null });
  let tokenSeq = 0;
  mocks.getUserAccessToken.mockImplementation(async () => `adoption-token-${++tokenSeq}`);
});

afterEach(() => {
  vi.unstubAllEnvs();
  vi.restoreAllMocks();
});

describe('the environment OpenTofu gets', () => {
  /** Every variable of the worker that must stay behind, and why. */
  const mustNotPass: Record<string, string> = {
    DATABASE_URL: 'postgres://soldeck:secret@127.0.0.1:5439/soldeck',
    PGPASSWORD: 'secret',
    SOLDECK_GITHUB_TOKEN: 'ghp_example',
    SOLDECK_GITHUB_APP_PRIVATE_KEY: 'private-key',
    SOLDECK_GITHUB_APP_CLIENT_SECRET: 'client-secret',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    NODE_OPTIONS: '--inspect',
    // The Google provider reads these two: with them it would send a quota project.
    USER_PROJECT_OVERRIDE: 'true',
    GOOGLE_BILLING_PROJECT: 'example-billing-project',
    GOOGLE_CLOUD_QUOTA_PROJECT: 'example-quota-project',
    GCE_METADATA_HOST: '203.0.113.9',
    TF_CLI_CONFIG_FILE: '/example/tofu.rc',
    TF_PLUGIN_CACHE_DIR: '/example/plugin-cache',
    TF_CLI_ARGS: '-no-color',
    TF_CLI_ARGS_plan: '-lock=false',
    TF_VAR_unrelated: 'ambient-tf-var',
    TF_LOG: 'TRACE',
    TOFU_CLI_ARGS: '-lock=false',
    GOOGLE_CREDENTIALS: 'ambient-google-credentials',
    GOOGLE_APPLICATION_CREDENTIALS: '/ambient/adc.json',
    GOOGLE_CLOUD_PROJECT: 'ambient-google-project',
    GOOGLE_STORAGE_CUSTOM_ENDPOINT: 'http://203.0.113.9/',
    GCLOUD_PROJECT: 'ambient-gcloud-project',
    CLOUDSDK_CONFIG: '/ambient/gcloud',
    CLOUDSDK_AUTH_ACCESS_TOKEN: 'ambient-cloudsdk-token',
    SOLDECK_TEST_OTHER: 'anything-else',
  };

  it('passes to OpenTofu only what a program needs to run and what Soldeck sets, on every command', async () => {
    for (const [name, value] of Object.entries(mustNotPass)) vi.stubEnv(name, value);
    vi.stubEnv('GOOGLE_OAUTH_ACCESS_TOKEN', 'ambient-leaked-token');
    vi.stubEnv('GOOGLE_BACKEND_CREDENTIALS', 'ambient-backend-credentials');
    vi.stubEnv('TF_VAR_project_id', 'ambient-wrong-project');
    vi.stubEnv('HTTPS_PROXY', 'http://proxy.example.com:3128');
    const { calls } = tofuStandIn();

    await newAdapter().plan(adoptChange);

    expect(calls.map(call => call.args[0])).toEqual(['init', 'plan', 'show']);
    for (const call of calls) {
      for (const name of Object.keys(mustNotPass)) {
        // `init` gets Soldeck's own provider cache in place of the worker's.
        if (name === 'TF_PLUGIN_CACHE_DIR' && call.args[0] === 'init') continue;
        expect(call.env, `${name} reached tofu ${call.args[0]}`).not.toHaveProperty(name);
      }
      expect(call.env.TF_PLUGIN_CACHE_DIR).toBe(call.args[0] === 'init' ? defaultProviderCacheDir() : undefined);
      expect(call.env.PATH ?? call.env.Path).toBeTruthy();
      expect(call.env.HTTPS_PROXY).toBe('http://proxy.example.com:3128');
      expect(call.env.TF_IN_AUTOMATION).toBe('1');
      expect(call.env.TF_VAR_project_id).toBe(identity.projectId);
      expect(call.env.TF_VAR_region).toBe(identity.region);
      expect(call.env.TF_VAR_service_name).toBe(identity.nativeName);
      expect(call.env.GOOGLE_OAUTH_ACCESS_TOKEN).not.toBe('ambient-leaked-token');
      expect(call.env.GOOGLE_BACKEND_CREDENTIALS).toBe('/example/adc.json');
      expect(call.options.windowsHide).toBe(true);
      expect(call.options.maxBuffer).toBe(32 * 1024 * 1024);
    }
  });

  it('builds the environment itself: a caller of executeTofu cannot hand over the worker environment', async () => {
    vi.stubEnv('DATABASE_URL', 'postgres://soldeck:secret@127.0.0.1:5439/soldeck');
    const { calls } = tofuStandIn();
    await executeTofu(['version'], { cwd: tmpdir(), env: { TF_VAR_project_id: 'example-project' } });
    expect(calls[0].env.DATABASE_URL).toBeUndefined();
    expect(calls[0].env.TF_VAR_project_id).toBe('example-project');
    expect(calls[0].env.TF_IN_AUTOMATION).toBe('1');
  });

  const ambient = {
    Path: 'C:\\Windows', SystemRoot: 'C:\\Windows', Temp: 'C:\\Temp', UserProfile: 'C:\\Users\\example', AppData: 'C:\\Users\\example\\AppData\\Roaming',
    Https_Proxy: 'http://proxy', no_proxy: 'localhost', LC_ALL: 'C', lc_messages: 'C',
    Google_Application_Credentials: 'C:\\adc.json', google_oauth_access_token: 'token', Tf_Var_lower: 'x', tofu_cli_args: '-lock=false',
    Database_Url: 'postgres://x', User_Project_Override: 'true', Gce_Metadata_Host: '203.0.113.9', Node_Options: '--inspect',
  };

  it('compares names without regard to case on Windows', () => {
    expect(Object.keys(tofuCommandEnvironment({ TF_VAR_region: 'us-central1' }, ambient, 'win32')).sort()).toEqual([
      'AppData', 'Https_Proxy', 'LC_ALL', 'Path', 'SystemRoot', 'TF_IN_AUTOMATION', 'TF_VAR_region', 'Temp', 'UserProfile', 'lc_messages', 'no_proxy',
    ]);
  });

  it('compares names exactly on every other system', () => {
    // `Path`, `Temp` and `Https_Proxy` are not the names a program reads there, so they are not passed.
    expect(Object.keys(tofuCommandEnvironment({}, { ...ambient, PATH: '/usr/bin', HOME: '/home/example', https_proxy: 'http://proxy' }, 'linux')).sort()).toEqual([
      'HOME', 'LC_ALL', 'PATH', 'TF_IN_AUTOMATION', 'https_proxy', 'no_proxy',
    ]);
  });
});

describe('the identity OpenTofu uses', () => {
  it('names the sign-in file for the records bucket on every command and gives the token after init only', async () => {
    const { calls } = tofuStandIn();
    await newAdapter().plan(adoptChange);

    expect(calls.map(call => call.args[0])).toEqual(['init', 'plan', 'show']);
    expect(calls[0].args).toContain('-backend-config=access_token=');
    expect(calls[0].env.GOOGLE_OAUTH_ACCESS_TOKEN).toBeUndefined();
    for (const call of calls) {
      expect(call.env.GOOGLE_BACKEND_CREDENTIALS).toBe('/example/adc.json');
      // OpenTofu is never left to find credentials itself.
      expect(call.env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
    }
    expect(calls[1].env.GOOGLE_OAUTH_ACCESS_TOKEN).toBe('adoption-token-1');
    expect(calls[2].env.GOOGLE_OAUTH_ACCESS_TOKEN).toBe('adoption-token-2');
    expect(mocks.getUserAccessToken).toHaveBeenCalledTimes(2);
    expect(mocks.getUserAccessToken).toHaveBeenNthCalledWith(1, { minValidityMs: 45 * 60_000 });
  });

  it('gives the token to every command, init included, when the sign-in has no file', async () => {
    mocks.describeCredentials.mockResolvedValue({ source: 'metadata_server', path: null, fileType: null, quotaProject: null });
    const { calls } = tofuStandIn();
    await newAdapter().plan(adoptChange);

    expect(calls.map(call => call.env.GOOGLE_OAUTH_ACCESS_TOKEN)).toEqual(['adoption-token-1', 'adoption-token-2', 'adoption-token-3']);
    for (const call of calls) {
      // Never read while the token is used; it stops the backend instead of letting it search the machine.
      expect(call.env.GOOGLE_BACKEND_CREDENTIALS).toBe(NO_SIGN_IN_FILE);
      expect(call.env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
      // A saved empty `access_token` would make the backend ignore the token and search the machine.
      expect(call.args.some(arg => arg.startsWith('-backend-config=access_token'))).toBe(false);
    }
  });

  it('never puts a token in an argument, whatever the sign-in', async () => {
    for (const path of ['/example/adc.json', null]) {
      mocks.describeCredentials.mockResolvedValue({ source: path ? 'gcloud_file' : 'metadata_server', path, fileType: null, quotaProject: null });
      const { calls } = tofuStandIn();
      await newAdapter().plan(adoptChange);
      for (const call of calls) expect(call.args.join(' ')).not.toMatch(/adoption-token/);
    }
  });

  it('lets no caller variable replace the identity', async () => {
    const { calls } = tofuStandIn();
    const run = await initTofuSession({
      cwd: tmpdir(), bucket: 'soldeck-state', prefix: 'example/prefix',
      extraEnv: {
        GOOGLE_BACKEND_CREDENTIALS: '/other/file.json', GOOGLE_OAUTH_ACCESS_TOKEN: 'caller-token',
        GOOGLE_CREDENTIALS: '/other/file.json', GOOGLE_APPLICATION_CREDENTIALS: '/other/file.json', TF_VAR_region: 'us-central1',
      },
      describeCredentials: async () => ({ path: '/example/adc.json' }), accessToken: async () => 'minted-token',
    });
    await run(['plan']);
    expect(calls[0].env.GOOGLE_OAUTH_ACCESS_TOKEN).toBeUndefined();
    expect(calls[1].env.GOOGLE_OAUTH_ACCESS_TOKEN).toBe('minted-token');
    for (const call of calls) {
      expect(call.env.GOOGLE_BACKEND_CREDENTIALS).toBe('/example/adc.json');
      expect(call.env.GOOGLE_CREDENTIALS).toBeUndefined();
      expect(call.env.GOOGLE_APPLICATION_CREDENTIALS).toBeUndefined();
      expect(call.env.TF_VAR_region).toBe('us-central1');
    }
  });

  it('describes both cases in one place', () => {
    expect(tofuCommandIdentity('/example/adc.json')).toEqual({
      initArgs: ['-backend-config=access_token='], env: { GOOGLE_BACKEND_CREDENTIALS: '/example/adc.json' }, tokenAtInit: false,
    });
    expect(tofuCommandIdentity(null)).toEqual({ initArgs: [], env: { GOOGLE_BACKEND_CREDENTIALS: NO_SIGN_IN_FILE }, tokenAtInit: true });
  });
});

describe('what a failed OpenTofu command says', () => {
  it('keeps Google\'s reason, names the step and removes every token, on plan and on state rm', async () => {
    mocks.getUserAccessToken.mockResolvedValue('secret-adoption-token-xyz');
    tofuStandIn(call => call.args[0] === 'init' ? undefined : failed([
      '\u001b[31m╷',
      '│ Error: Error reading Cloud Run v2 Service: googleapi: Error 403: Permission \'run.services.get\' denied on resource \'projects/example-project/locations/us-central1/services/web\' (or resource may not exist)., forbidden',
      '│ debug token=secret-adoption-token-xyz ya29.leaked-raw-token Bearer leaked-bearer-token GOOGLE_OAUTH_ACCESS_TOKEN="env-leaked"',
      '╵\u001b[0m',
    ].join('\n')));

    const store = new InMemoryStructuralArtifactStore();
    const adapter = new GcpResourceAdoptionAdapter('soldeck-state', store);
    const planError = await adapter.plan(adoptChange).then(() => new Error('The plan was not refused.'), error => error as Error);
    expect(planError).toBeInstanceOf(OwnershipFailure);
    expect(planError.message).toContain('Your Google account doesn\'t have run.services.get on projects/example-project/locations/us-central1/services/web');
    expect(planError.message).toContain('OpenTofu plan failed:');
    for (const secret of ['secret-adoption-token-xyz', 'ya29.leaked-raw-token', 'leaked-bearer-token', 'env-leaked']) {
      expect(planError.message).not.toContain(secret);
    }

    const generation = writtenGeneration(await seedAdoptedState(store, releaseChange));
    tofuStandIn(call => call.args[0] === 'init' ? undefined : failed(
      'Error: Failed to persist state: googleapi: Error 403: user@example.com does not have storage.objects.create access to the Google Cloud Storage bucket., forbidden secret-adoption-token-xyz'));
    const releaseError = await adapter.mutate(releaseChange, {
      fingerprint: validLiveService.fingerprint, stateVersion: `lin-1/1/${generation}`, bundleDigest: null,
    }).then(() => new Error('The release was not refused.'), error => error as Error);
    expect(releaseError).toBeInstanceOf(OwnershipFailure);
    expect(releaseError.message).toContain('storage.objects.create');
    expect(releaseError.message).toContain('OpenTofu state rm failed:');
    expect(releaseError.message).not.toContain('secret-adoption-token-xyz');
  });

  it('carries no local path, no refresh token and no signed-URL parameter', async () => {
    let workingFolder = '';
    tofuStandIn(call => {
      if (call.args[0] === 'init') return undefined;
      workingFolder = call.cwd;
      return failed([
        'Error: Failed to install provider',
        '',
        `Error while installing hashicorp/google v7.21.0: open ${join(call.cwd, '.terraform', 'providers', 'x')}: Access is denied.`,
        'also C:\\Users\\Jane Doe\\AppData\\Local\\Temp\\soldeck-adopted-service-ab12\\.terraform\\providers\\x and D:/work/example/main.tf',
        `and ${join(homedir(), '.config', 'gcloud', 'application_default_credentials.json')} and /home/jane/.terraform.d/plugins/x and ~/secrets/key.json`,
        'access_token=1//0gRefreshTokenLooksLikeThis refresh 1//0gAnotherRefreshToken-abc_def',
        'https://storage.googleapis.com/example-bucket/object?X-Goog-Algorithm=GOOG4-RSA-SHA256&X-Goog-Credential=sa%40example.iam&X-Goog-Signature=abcdef0123',
      ].join('\n'));
    });

    const error = await newAdapter().plan(adoptChange).then(() => new Error('not refused'), failure => failure as Error);
    expect(error.message).toContain('OpenTofu plan failed: Error: Failed to install provider');
    expect(error.message).toContain('Access is denied.');
    expect(error.message).toContain('[local path]');
    for (const secret of [workingFolder, tmpdir(), homedir(), 'Jane Doe', 'Jane', 'jane', 'AppData', 'soldeck-adopted-service', 'D:/work',
      '.terraform.d', 'key.json', '0gRefreshTokenLooksLikeThis', '0gAnotherRefreshToken', 'abcdef0123', 'sa%40example.iam']) {
      expect(error.message, `"${secret}" is in the message`).not.toContain(secret);
    }
    // What Google names is kept: a resource name and an address are not local paths.
    expect(redactSensitiveText('Permission denied on resource \'projects/example-project/locations/us-central1/services/web\'. See https://console.cloud.google.com/apis/api/run.googleapis.com/overview?project=example-project'))
      .toBe('Permission denied on resource \'projects/example-project/locations/us-central1/services/web\'. See https://console.cloud.google.com/apis/api/run.googleapis.com/overview?project=example-project');
  });

  it('removes a folder it knows whole, also when a name in it has a space and whichever way the slashes point', () => {
    // A folder Soldeck knows (the working folder, the temporary and the home folder) is removed by
    // its own text, so nothing after a space is left behind.
    const windowsFolder = 'C:\\Program Data\\My Work\\soldeck tofu 12';
    const otherFolder = '/srv/soldeck work/run 1';
    const text = [
      `open ${windowsFolder}\\main.tf: Access is denied.`,
      'working folder C:/Program Data/My Work/soldeck tofu 12;',
      `and ${otherFolder}/.terraform/providers/x: permission denied`,
    ].join(' ');
    expect(redactSensitiveText(text, { folders: [windowsFolder, otherFolder] }))
      .toBe('open [local path]: Access is denied. working folder [local path]; and [local path]: permission denied');
    // The general patterns remove a folder name with a space too, when more of the path follows it.
    expect(redactSensitiveText(text)).not.toMatch(/Program Data|My Work|soldeck work/);
  });

  it('knows the working folder of the command that failed', async () => {
    const workingFolder = '/srv/soldeck work/run 1';
    tofuStandIn(() => failed(`Error: open ${workingFolder}/.terraform/providers/x: permission denied`));
    const error = await executeTofu(['plan', '-input=false'], { cwd: workingFolder, env: {} })
      .then(() => new Error('not refused'), failure => failure as Error);
    expect(error.message).toContain('Error: open [local path]: permission denied');
    expect(error.message).not.toMatch(/soldeck work|run 1/);
  });

  it('is never longer than the limit, however much OpenTofu printed', async () => {
    tofuStandIn(call => call.args[0] === 'init' ? undefined : failed(
      `Error: googleapi: Error 403: Permission 'run.services.get' denied on resource 'projects/example-project/locations/us-central1/services/web' (or resource may not exist)., forbidden\n${'provider output '.repeat(20_000)}`));
    const error = await newAdapter().plan(adoptChange).then(() => new Error('not refused'), failure => failure as Error);
    expect(error.message).toContain('Your Google account doesn\'t have run.services.get');
    expect(error.message).toContain('OpenTofu plan failed:');
    expect(error.message.length).toBeLessThanOrEqual(TOFU_ERROR_MESSAGE_LIMIT);
    expect(error.message.length).toBeGreaterThan(TOFU_ERROR_MESSAGE_LIMIT - 20);
    expect(TOFU_ERROR_MESSAGE_LIMIT).toBeLessThanOrEqual(1_000);
    // The same limit holds without a Google reason and for the main runner, which calls the same function.
    expect(mapTofuCommandError(['apply'], Object.assign(new Error('x'), { code: 1, stderr: `Error: ${'y'.repeat(50_000)}` })).message.length)
      .toBeLessThanOrEqual(TOFU_ERROR_MESSAGE_LIMIT);
  });

  it('says a timeout is a timeout and stops the command', async () => {
    mocks.describeCredentials.mockResolvedValue({ source: 'metadata_server', path: null, fileType: null, quotaProject: null });
    vi.useFakeTimers();
    try {
      const { children } = tofuStandIn(() => 'never');
      const outcome = executeTofu(['plan'], { cwd: tmpdir(), env: {}, timeout: 5 * 60_000 }).then(() => null, error => error as Error);
      await vi.advanceTimersByTimeAsync(5 * 60_000 - 1);
      expect(children[0].kill).not.toHaveBeenCalled();
      await vi.advanceTimersByTimeAsync(1);
      expect((await outcome)?.message).toBe('Soldeck stopped preparing the change preview after 5 minutes: it took too long. The programs it started were stopped too. Check the resource in the Google Cloud console, then try again.');
      expect(children[0].kill).toHaveBeenCalledTimes(1);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives the adoption commands five minutes each', async () => {
    const { calls } = tofuStandIn();
    const spy = vi.spyOn(globalThis, 'setTimeout');
    await newAdapter().plan(adoptChange);
    expect(calls).toHaveLength(3);
    expect(spy.mock.calls.filter(([, delay]) => delay === 5 * 60_000)).toHaveLength(3);
  });
});

describe('stopping a command', () => {
  it('stops init too when the run is cancelled', async () => {
    const stop = new AbortController();
    const { calls, children } = tofuStandIn(() => 'never');
    const session = initTofuSession({
      cwd: tmpdir(), bucket: 'soldeck-state', prefix: 'example/prefix', signal: stop.signal,
      describeCredentials: async () => ({ path: '/example/adc.json' }), accessToken: async () => 'minted-token',
    }).then(() => null, error => error as Error);
    await vi.waitFor(() => expect(calls).toHaveLength(1));
    expect(calls[0].args[0]).toBe('init');
    expect(children[0].kill).not.toHaveBeenCalled();

    stop.abort();
    expect((await session)?.message).toBe('OpenTofu init was stopped before it finished.');
    expect(children[0].kill).toHaveBeenCalledTimes(1);
  });

  it('does not start a command for a run that is already cancelled', async () => {
    const { calls } = tofuStandIn();
    await expect(executeTofu(['apply'], { cwd: tmpdir(), env: {}, signal: AbortSignal.abort() }))
      .rejects.toThrow('OpenTofu apply was stopped before it finished.');
    expect(calls).toHaveLength(0);
  });

  it('stops the whole process tree on Windows and the program itself elsewhere', () => {
    const child = { pid: 4242, kill: vi.fn() };
    const taskkill = vi.fn((_file: string, _args: string[], _timeoutMs: number) => ({ status: 0 }));
    const windows = String.raw`C:\Windows`;
    stopProcessTree(child, 'win32', taskkill, windows);
    // From the Windows folder (a PATH without it does not matter), with a time limit.
    expect(taskkill).toHaveBeenCalledWith(String.raw`C:\Windows\System32\taskkill.exe`, ['/pid', '4242', '/T', '/F'], 10_000);
    expect(child.kill).not.toHaveBeenCalled();

    // taskkill failed or is missing: PowerShell stops the tree, then the program itself is ended.
    const run = vi.fn((file: string, _args: string[], _timeoutMs: number) => ({ status: file.endsWith('taskkill.exe') ? null : 0 }));
    stopProcessTree(child, 'win32', run, windows);
    expect(run.mock.calls.map(([file]) => file)).toEqual([
      String.raw`C:\Windows\System32\taskkill.exe`, String.raw`C:\Windows\System32\WindowsPowerShell\v1.0\powershell.exe`,
    ]);
    expect(child.kill).toHaveBeenCalledTimes(1);
    // Neither can run at all: the plain stop still happens.
    stopProcessTree(child, 'win32', () => { throw new Error('spawnSync failed'); }, windows);
    expect(child.kill).toHaveBeenCalledTimes(2);

    vi.useFakeTimers();
    try {
      const other = { pid: 4243, kill: vi.fn(), exitCode: null, signalCode: null };
      stopProcessTree(other, 'linux', taskkill);
      expect(other.kill.mock.calls).toEqual([['SIGTERM']]);
      expect(taskkill).toHaveBeenCalledTimes(1);
      // Still running after the grace period: SIGKILL.
      vi.advanceTimersByTime(10_000);
      expect(other.kill.mock.calls).toEqual([['SIGTERM'], ['SIGKILL']]);
      const polite = { pid: 4244, kill: vi.fn(), exitCode: 0, signalCode: null };
      stopProcessTree(polite, 'darwin', taskkill);
      vi.advanceTimersByTime(10_000);
      expect(polite.kill.mock.calls).toEqual([['SIGTERM']]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('gives taskkill and PowerShell a time limit of their own, so a stop that hangs cannot block the worker', () => {
    mocks.spawnSync.mockImplementation((file: string) => ({ status: String(file).endsWith('taskkill.exe') ? null : 0 }));
    stopProcessTree({ pid: 4245, kill: vi.fn() }, 'win32', undefined, String.raw`C:\Windows`);
    expect(mocks.spawnSync.mock.calls.map(([file, , options]) => [String(file).split('\\').pop(), (options as { timeout?: number }).timeout]))
      .toEqual([['taskkill.exe', 10_000], ['powershell.exe', 30_000]]);
  });

  it('mints the token of a command with the cancel signal of that command', async () => {
    tofuStandIn();
    const stop = new AbortController();
    const run = await initTofuSession({
      cwd: tmpdir(), bucket: 'soldeck-state', prefix: 'example/prefix', signal: stop.signal,
      describeCredentials: async () => ({ path: null }),
    });
    await run(['plan']);
    // Every token was asked for with the signal, so a cancel also stops a token request that hangs.
    expect(mocks.getUserAccessToken.mock.calls.length).toBeGreaterThanOrEqual(2);
    for (const [options] of mocks.getUserAccessToken.mock.calls) expect((options as { signal?: AbortSignal }).signal).toBe(stop.signal);
  });

  it('stops the plan of a preview that is cancelled while it runs', async () => {
    const stop = new AbortController();
    const { calls, children } = tofuStandIn(call => call.args[0] === 'plan' ? 'never' : undefined);
    const outcome = newAdapter().plan(adoptChange, stop.signal).then(() => null, error => error as Error);
    await vi.waitFor(() => expect(calls.map(call => call.args[0])).toContain('plan'));
    stop.abort();
    // Without the signal the plan would run until its own time limit; the test would time out.
    expect((await outcome)?.message).toMatch(/OpenTofu plan was stopped before it finished/);
    expect(children[calls.findIndex(call => call.args[0] === 'plan')]!.kill).toHaveBeenCalledTimes(1);
  }, 10_000);

  it('runs the preview\'s plan under Soldeck\'s lock in the records bucket, and removes that lock afterwards', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const prefix = adoptedServiceStatePrefix(adoptChange.organizationId, adoptChange.environmentId!, adoptChange.managedResourceId);
    const lockKey = `${prefix}/default.tflock`;
    // `tofu init` wrote the records (the stand-in does not).
    await store.putImmutable(`${prefix}/default.tfstate`, Buffer.from(JSON.stringify({ version: 4, lineage: 'example', serial: 1, resources: [] })));
    const objects = (store as unknown as { objects: Map<string, unknown> }).objects;
    let lockedDuringPlan = false;
    const { calls } = tofuStandIn(call => {
      if (call.args[0] === 'plan') lockedDuringPlan = objects.has(lockKey);
      return undefined;
    });
    await new GcpResourceAdoptionAdapter('soldeck-state', store).plan(adoptChange);
    const plan = calls.find(call => call.args[0] === 'plan')!;
    expect(plan.args).toContain('-lock=false');
    expect(plan.args.some(arg => arg.startsWith('-lock-timeout'))).toBe(false);
    expect(lockedDuringPlan).toBe(true);
    expect(objects.has(lockKey)).toBe(false);
  });

  it('names this install in its lock, so a lock a stopped worker of this install left is recognised as its own', async () => {
    const store = new InMemoryStructuralArtifactStore();
    const prefix = adoptedServiceStatePrefix(adoptChange.organizationId, adoptChange.environmentId!, adoptChange.managedResourceId);
    const lockKey = `${prefix}/default.tflock`;
    await store.putImmutable(`${prefix}/default.tfstate`, Buffer.from(JSON.stringify({ version: 4, lineage: 'example', serial: 1, resources: [] })));
    const objects = (store as unknown as { objects: Map<string, { bytes: Buffer }> }).objects;
    let lockInfo = '';
    tofuStandIn(call => {
      if (call.args[0] === 'plan') lockInfo = JSON.parse(objects.get(lockKey)!.bytes.toString()).Info;
      return undefined;
    });
    const install = '6f1c2b8e-4d3a-4c55-9a1e-0b7d2c3e4f50';
    await new GcpResourceAdoptionAdapter('soldeck-state', store, async () => install).plan(adoptChange);
    expect(lockInfo).toContain(`install ${install}`);
  });

  it('saves no plan for a preview that was cancelled after OpenTofu finished', async () => {
    const stop = new AbortController();
    const store = new InMemoryStructuralArtifactStore();
    tofuStandIn(call => {
      // The user cancels while OpenTofu shows the plan; the command itself still ends normally.
      if (call.args[0] === 'show') {
        stop.abort();
        return { stdout: validAdoptionPlanJson };
      }
      return undefined;
    });
    const outcome = await new GcpResourceAdoptionAdapter('soldeck-state', store).plan(adoptChange, stop.signal)
      .then(() => null, error => error as Error);
    expect(outcome?.message).toBe('The preview was cancelled before it finished.');
    const keys = await store.list('');
    expect(keys.kind === 'ok' ? keys.value.filter(key => key.endsWith('.tfplan')) : keys).toEqual([]);
  });
});

describe('SOLDECK_TOFU_BIN', () => {
  const quoted = process.platform === 'win32' ? ' "C:\\Program Files\\OpenTofu\\tofu.exe" ' : ' "/opt/open tofu/bin/tofu" ';
  const unquoted = quoted.trim().slice(1, -1);
  const cases: [string, string | undefined, string][] = [
    ['unset', undefined, 'tofu'],
    ['empty', '', 'tofu'],
    ['blank', '   ', 'tofu'],
    ['surrounding spaces', `  ${unquoted}  `, unquoted],
    ['surrounding double quotes', quoted, unquoted],
    ['surrounding single quotes', `'${unquoted}'`, unquoted],
    ['a bare name, found on PATH', 'tofu-1.10', 'tofu-1.10'],
    ['a relative path, from the repository root', 'bin/tofu', resolve(repositoryRoot, 'bin/tofu')],
    ['a relative path that starts with a dot', './tools/tofu', resolve(repositoryRoot, 'tools/tofu')],
  ];

  it.each(cases)('%s: the worker and the start-up check start the same program', async (_name, value, expected) => {
    if (value !== undefined) vi.stubEnv('SOLDECK_TOFU_BIN', value);
    const { calls } = tofuStandIn();
    await newAdapter().plan(adoptChange);
    expect(calls.map(call => call.file)).toEqual([expected, expected, expected]);

    const started: string[] = [];
    const check = await checkTofu(value === undefined ? {} : { SOLDECK_TOFU_BIN: value }, async file => {
      started.push(file);
      return { ok: true, stdout: 'OpenTofu v1.10.6' };
    });
    expect(started).toEqual([expected]);
    expect(check.status).toBe('pass');
  });

  it('resolves a relative path against the repository root on both kinds of system', () => {
    expect(resolveTofuBinary({ SOLDECK_TOFU_BIN: 'tools\\tofu.exe' }, { platform: 'win32', repositoryRoot: 'C:\\soldeck' }))
      .toEqual({ file: 'C:\\soldeck\\tools\\tofu.exe', configured: true });
    expect(resolveTofuBinary({ SOLDECK_TOFU_BIN: 'tools/tofu' }, { platform: 'linux', repositoryRoot: '/srv/soldeck' }))
      .toEqual({ file: '/srv/soldeck/tools/tofu', configured: true });
    expect(resolveTofuBinary({ SOLDECK_TOFU_BIN: '/usr/local/bin/tofu' }, { platform: 'linux', repositoryRoot: '/srv/soldeck' }).file)
      .toBe('/usr/local/bin/tofu');
  });

  it.each(['C:\\tools\\tofu.cmd', '"C:\\tools\\tofu.BAT"', 'tofu.cmd'])('refuses %s in the worker and in the start-up check, naming the setting', async value => {
    vi.stubEnv('SOLDECK_TOFU_BIN', value);
    const { calls } = tofuStandIn();
    const error = await newAdapter().plan(adoptChange).then(() => new Error('not refused'), failure => failure as Error);
    expect(error.message).toBe(TOFU_BINARY_SCRIPT_REFUSAL);
    expect(error.message).toContain('SOLDECK_TOFU_BIN');
    expect(calls).toHaveLength(0);

    const start = vi.fn();
    const check = await checkTofu({ SOLDECK_TOFU_BIN: value }, start);
    expect(check).toMatchObject({ status: 'warn', detail: TOFU_BINARY_SCRIPT_REFUSAL });
    expect(start).not.toHaveBeenCalled();
  });

  it.each(['ENOENT', 'EACCES', 'EINVAL', 'EPERM', 'UNKNOWN'])('reports a program that cannot be started (%s) as that, never as a Google problem', async code => {
    const startFailure = () => ({ error: Object.assign(new Error(`spawn tofu ${code}`), { code, syscall: 'spawn tofu' }) });

    // Without the setting.
    tofuStandIn(startFailure);
    const plain = await newAdapter().plan(adoptChange).then(() => new Error('not refused'), failure => failure as Error);
    expect(plain.message).toBe(tofuStartFailureMessage({ configured: false }, code));
    expect(plain.message).not.toMatch(/Google account|APIs that are on/);
    if (code === 'ENOENT') expect(plain.message).toBe('The OpenTofu CLI is unavailable on this worker.');

    // With the setting: the sentence names it, and it is the sentence of the start-up check.
    vi.stubEnv('SOLDECK_TOFU_BIN', '/opt/opentofu/bin/tofu');
    tofuStandIn(startFailure);
    const configured = await newAdapter().plan(adoptChange).then(() => new Error('not refused'), failure => failure as Error);
    expect(configured.message).toBe(tofuStartFailureMessage({ configured: true }, code));
    expect(configured.message).toContain('SOLDECK_TOFU_BIN');
    expect(configured.message).not.toContain('/opt/opentofu');
    expect(configured.message).not.toMatch(/Google account|APIs that are on/);

    const check = await checkTofu({ SOLDECK_TOFU_BIN: '/opt/opentofu/bin/tofu' }, async () => ({ ok: false, stdout: '', startError: code }));
    expect(check).toMatchObject({ status: 'warn', detail: configured.message });
  });

  it('reports a start that Node itself refuses as a start failure too', async () => {
    // Node throws at once for some files (a .cmd on Windows) and for an argument it cannot pass on.
    mocks.execFile.mockImplementation(() => { throw Object.assign(new Error('spawn EINVAL'), { code: 'EINVAL' }); });
    await expect(executeTofu(['plan'], { cwd: tmpdir(), env: {} })).rejects.toThrow(tofuStartFailureMessage({ configured: false }, 'EINVAL'));

    vi.stubEnv('SOLDECK_TOFU_BIN', '/opt/opentofu/bin/tofu');
    mocks.execFile.mockImplementation(() => { throw new TypeError('The argument \'args[1]\' must be a string without null bytes.'); });
    const error = await executeTofu(['plan'], { cwd: tmpdir(), env: {} }).then(() => new Error('not refused'), failure => failure as Error);
    expect(error.message).toBe(tofuStartFailureMessage({ configured: true }, 'UNKNOWN'));
    expect(error.message).not.toMatch(/Google account|APIs that are on|null bytes/);
  });

  it('keeps the sentence about Google for a program that ran and failed without a word', () => {
    expect(mapTofuCommandError(['plan'], Object.assign(new Error('Command failed'), { code: 1, stderr: '', stdout: '' })).message)
      .toBe('OpenTofu plan failed. Check what your Google account can do in this project, the APIs that are on, and the resource configuration.');
  });
});

describe('the working folder', () => {
  function recordingFileSystem() {
    const asked: unknown[][] = [];
    const fs: PrivateFileSystem = {
      mkdir: async (...args) => { asked.push(['mkdir', ...args]); },
      mkdtemp: async prefix => { asked.push(['mkdtemp', prefix]); return `${prefix}abc123`; },
      chmod: async (...args) => { asked.push(['chmod', ...args]); },
      writeFile: async (path, _data, options) => { asked.push(['writeFile', path, options]); },
      copyFile: async (...args) => { asked.push(['copyFile', ...args]); },
    };
    return { asked, fs };
  }

  it('of an ownership change is a new folder for this user only, with private files, and is removed afterwards', async () => {
    const seen: { cwd: string; folder: number; module: number }[] = [];
    tofuStandIn(call => {
      seen.push({ cwd: call.cwd, folder: statSync(call.cwd).mode & 0o777, module: statSync(join(call.cwd, 'main.tf')).mode & 0o777 });
      return undefined;
    });
    await newAdapter().plan(adoptChange);

    expect(seen).toHaveLength(3);
    const [{ cwd }] = seen;
    expect(new Set(seen.map(entry => entry.cwd))).toEqual(new Set([cwd]));
    expect(dirname(cwd)).toBe(tmpdir());
    expect(basename(cwd)).toMatch(/^soldeck-adopted-service-.+/);
    // Windows keeps its own permissions (the user's temporary folder is private there); elsewhere the modes are set.
    if (process.platform !== 'win32') {
      for (const entry of seen) expect(entry).toMatchObject({ folder: 0o700, module: 0o600 });
    }
    expect(existsSync(cwd)).toBe(false);
  });

  it('is created for this user only', async () => {
    const { asked, fs } = recordingFileSystem();
    const folder = await createPrivateWorkFolder('/work', 'soldeck-tofu-', fs);
    expect(folder).toBe(`${join('/work', 'soldeck-tofu-')}abc123`);
    expect(asked).toEqual([
      ['mkdir', '/work', { recursive: true, mode: 0o700 }],
      ['mkdtemp', join('/work', 'soldeck-tofu-')],
      ['chmod', folder, 0o700],
    ]);
  });

  it('holds files only this user can read, written or copied', async () => {
    const { asked, fs } = recordingFileSystem();
    await writePrivateFile('/work/run/adopt.tfplan', 'plan', fs);
    await copyPrivateFile('/module/main.tf', '/work/run/main.tf', fs);
    expect(asked).toEqual([
      ['writeFile', '/work/run/adopt.tfplan', { mode: 0o600 }],
      ['chmod', '/work/run/adopt.tfplan', 0o600],
      ['copyFile', '/module/main.tf', '/work/run/main.tf'],
      ['chmod', '/work/run/main.tf', 0o600],
    ]);
  });
});
