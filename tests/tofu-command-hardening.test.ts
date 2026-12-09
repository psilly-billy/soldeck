/**
 * What an OpenTofu command may carry, how long it may run, how it is stopped, and what is left
 * behind: the secrets and personal details a message must lose, the cut to the message limit, the
 * locale variables that reach OpenTofu, a cancel between two commands, the stop of the whole
 * process tree when taskkill cannot do it, the time limit every command has, and the working
 * folders a crashed worker left behind.
 */
import { spawn, spawnSync } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  createPrivateWorkFolder, executeTofu, initTofuSession, LEFTOVER_WORK_FOLDER_AGE_MS, limitMessage, mapTofuCommandError,
  redactSensitiveText, REDACTION_INPUT_LIMIT, removeLeftoverWorkFolders, stopProcessTree, TOFU_COMMAND_TIMEOUT_MS, TOFU_ERROR_MESSAGE_LIMIT,
  tofuCommandEnvironment,
} from '../apps/worker/src/tofu-command';

/** No lone UTF-16 surrogate (what String.prototype.isWellFormed checks; the type library here does not know it). */
function wellFormed(text: string) {
  for (let index = 0; index < text.length; index++) {
    const unit = text.charCodeAt(index);
    if (unit >= 0xd800 && unit <= 0xdbff) {
      const next = text.charCodeAt(index + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return false;
      index++;
    } else if (unit >= 0xdc00 && unit <= 0xdfff) {
      return false;
    }
  }
  return true;
}

let folder: string;
const leftovers: number[] = [];

const alive = (pid: number) => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

beforeEach(async () => {
  folder = await mkdtemp(join(tmpdir(), 'soldeck-tofu-hardening-'));
});

afterEach(async () => {
  vi.unstubAllEnvs();
  vi.useRealTimers();
  for (const pid of leftovers.splice(0)) {
    try {
      if (process.platform === 'win32') spawnSync('taskkill', ['/pid', String(pid), '/T', '/F'], { stdio: 'ignore', windowsHide: true });
      else process.kill(pid, 'SIGKILL');
    } catch {
      // Already gone.
    }
  }
  await rm(folder, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
});

describe('a message from OpenTofu', () => {
  it('loses every secret, whatever way it is written', () => {
    const cases: [string, string[]][] = [
      // Inside escaped JSON (Go's %q, or a JSON body inside a message).
      [String.raw`error: "{\"client_secret\":\"GOCSPX-made-up-secret\",\"access_token\":\"opaque-made-up-value\"}"`,
        ['GOCSPX-made-up-secret', 'opaque-made-up-value']],
      // A signed URL written in lower case.
      ['https://storage.googleapis.com/b/o?signature=deadbeef1234&googleaccessid=signer-made-up', ['deadbeef1234', 'signer-made-up']],
      // A refresh token after a colon, an access token after an underscore.
      ['token:1//0gMadeUpRefreshTokenXYZ123', ['0gMadeUpRefreshTokenXYZ123']],
      ['token_ya29.made-up-access-token', ['made-up-access-token']],
      // Private keys whose header has a digit or a word after KEY.
      ['-----BEGIN PKCS8 PRIVATE KEY-----\nMIIEvAIBADANmadeup\n-----END PKCS8 PRIVATE KEY-----', ['MIIEvAIBADANmadeup']],
      ['-----BEGIN PGP PRIVATE KEY BLOCK-----\nlQOYBmadeup\n-----END PGP PRIVATE KEY BLOCK-----', ['lQOYBmadeup']],
      // The password of a proxy (the proxy settings reach OpenTofu).
      ['proxyconnect tcp: http://alice:MadeUpProxyPass99@proxy.example.test:3128 refused', ['MadeUpProxyPass99', 'alice']],
    ];
    for (const [text, secrets] of cases) {
      const out = redactSensitiveText(text);
      for (const secret of secrets) expect(out, text).not.toContain(secret);
      expect(out, text).toContain('[redacted]');
    }
    // The worker log (paths kept) still loses every one of them.
    for (const [text, secrets] of cases) {
      for (const secret of secrets) expect(redactSensitiveText(text, { keepPaths: true }), text).not.toContain(secret);
    }
  });

  it('loses the email address of a person, and keeps that of a service account', () => {
    const out = redactSensitiveText('googleapi: Error 403: other-admin@corp.example.com does not have storage.objects.get access. '
      + 'Permission iam.serviceAccounts.actAs denied on service account runner@example-project.iam.gserviceaccount.com');
    expect(out).not.toContain('other-admin@corp.example.com');
    expect(out).toContain('[email address] does not have storage.objects.get access.');
    expect(out).toContain('runner@example-project.iam.gserviceaccount.com');
    // Nothing else that has an @ is mistaken for an address.
    expect(redactSensitiveText('registry.opentofu.org/hashicorp/google@7.21.0 and node@22')).toBe('registry.opentofu.org/hashicorp/google@7.21.0 and node@22');
  });

  it('loses an address that is URL-encoded or not written in ASCII, and the user named in a lock', () => {
    const cases: [string, string, string][] = [
      ['principal user%3Ajane.doe%40example.com is not allowed', 'jane.doe', 'principal user%3A[email address] is not allowed'],
      ['caller JANE%40EXAMPLE.COM', 'JANE', 'caller [email address]'],
      ['jané@example.com and 简@example.com', 'jan', '[email address] and [email address]'],
      ['Lock Info: Who: jane@LAPTOP-AB12 Created: 2026-12-09', 'jane', 'Lock Info: Who: [local user] Created: 2026-12-09'],
    ];
    for (const [text, name, expected] of cases) {
      const out = redactSensitiveText(text);
      expect(out, text).not.toContain(name);
      expect(out, text).toBe(expected);
    }
  });

  it('keeps what a user needs to read: a rule about a password, a Git address, a group, the path of a Google request', () => {
    for (const text of [
      'Error: Invalid value for password: must be at least 8 characters long',
      'Password validation failed: password: too short.',
      'private_key: field is required for a service account key',
      'Error: Failed to download module "x" from git@github.com:example/modules.git',
      'Error: error loading module: git::ssh://git@github.com/example/modules.git?ref=v1.2.0',
      'Error: Request `Create IAM Members roles/run.invoker group:platform-team@example.com for project "example-project"` returned error',
      'googleapi: Error 404: Requested entity was not found. Details: uri: "/v2/projects/example-project/locations/europe-west1/jobs/migrate"',
      'Error: Cloud SQL: /sql/v1beta4/projects/example-project/instances/main returned 409',
    ]) expect(redactSensitiveText(text), text).toBe(text);
  });

  it('loses a password written as a value, also inside escaped JSON with a space or a comma in it', () => {
    const cases: [string, string][] = [
      ['password=MadeUpPassword1 rest', 'MadeUpPassword1'],
      ['{"password": "made up, password"}', 'made up, password'],
      [String.raw`body: "{\"password\":\"made up, second-part\"}"`, 'second-part'],
      [String.raw`body: "{\"client_secret\":\"made up, second-secret\"}"`, 'second-secret'],
      ['private_key = "-made-up-key-material"', 'made-up-key-material'],
    ];
    for (const [text, secret] of cases) {
      for (const keepPaths of [false, true]) {
        const out = redactSensitiveText(text, { keepPaths });
        expect(out, text).not.toContain(secret);
        expect(out, text).toContain('[redacted]');
      }
    }
  });

  it('is cut before it is redacted when it is longer than the limit, and never throws', () => {
    // One unbroken run of millions of letters makes the regular-expression engine overflow its stack.
    const long = `Error: ${'a'.repeat(8_000_000)}`;
    const started = performance.now();
    const out = redactSensitiveText(long);
    expect(performance.now() - started).toBeLessThan(2_000);
    expect(out.length).toBeLessThanOrEqual(REDACTION_INPUT_LIMIT + 10);
    expect(out.endsWith(' [cut]')).toBe(true);
    expect(() => mapTofuCommandError(['apply'], Object.assign(new Error('x'), { code: 1, stderr: long, stdout: '' }))).not.toThrow();
    // A token that the cut would split is dropped whole, not kept in part.
    const jwt = `eyJ${'h'.repeat(20)}.${'p'.repeat(20)}.${'s'.repeat(20)}`;
    const split = `${'word '.repeat(Math.floor((REDACTION_INPUT_LIMIT - 30) / 5))}${jwt} after`;
    expect(split.indexOf(jwt)).toBeLessThan(REDACTION_INPUT_LIMIT);
    expect(split.indexOf(jwt) + jwt.length).toBeGreaterThan(REDACTION_INPUT_LIMIT);
    const cut = redactSensitiveText(split);
    expect(cut).not.toContain('eyJ');
    expect(cut.endsWith('word [cut]')).toBe(true);
  });

  it('loses a local path with spaces, with forward slashes, or right after a colon', () => {
    const cases: [string, string][] = [
      ['exec C:/Program Files/OpenTofu/tofu.exe failed', 'Files/OpenTofu'],
      ['open:/home/jane/.config/gcloud/adc.json', 'jane'],
      ['read /Users/Jane Doe/.terraform.d/plugins/google', 'Doe'],
    ];
    for (const [text, rest] of cases) {
      const out = redactSensitiveText(text);
      expect(out, text).not.toContain(rest);
      expect(out, text).toContain('[local path]');
    }
    // What Google names and an address are not paths.
    const google = 'resource \'projects/example-project/locations/us-central1/services/web\' at https://run.googleapis.com/v2/x and gs://bucket/a/b';
    expect(redactSensitiveText(google)).toBe(google);
  });

  it('is redacted quickly, also when it is hostile', () => {
    for (const input of [
      ' /a'.repeat(300_000), '/' + 'a b/'.repeat(250_000), ' /' + 'a '.repeat(500_000), 'a@'.repeat(500_000),
      'x' + 'a'.repeat(1_000_000), ' /' + 'a/'.repeat(500_000),
      'x@' + 'a.'.repeat(500_000), 'C:/' + 'a b/'.repeat(250_000), '-----BEGIN ' + '1'.repeat(1_000_000),
      // A private-key header or footer without PRIVATE KEY at its end.
      '-----BEGIN ' + ' PRIVATE KEY'.repeat(80_000), '-----BEGIN PRIVATE KEY-----x-----END ' + ' PRIVATE KEY'.repeat(80_000) + '!',
      // An address whose domain is a long run of dashes or dots, also URL-encoded.
      'x@' + '-'.repeat(1_000_000) + 'a', 'x@' + '.'.repeat(1_000_000) + 'a', 'x%40' + '-'.repeat(1_000_000) + 'a',
      // Many token starts without a dot.
      '-eyJaaaaaaaa'.repeat(80_000), '_eyJaaaaaaaa'.repeat(80_000),
      // A value of a secret word that never ends.
      'password: "' + 'b'.repeat(1_000_000), String.raw`password=\"` + 'b'.repeat(1_000_000),
    ]) {
      const started = performance.now();
      redactSensitiveText(input);
      expect(performance.now() - started, input.slice(0, 12)).toBeLessThan(2_000);
    }
  }, 30_000);

  it('is cut to the limit without breaking a marker or a character', () => {
    const marker = limitMessage(`${'x'.repeat(994)} [redacted] and more`);
    expect(marker.length).toBeLessThanOrEqual(TOFU_ERROR_MESSAGE_LIMIT);
    expect(marker).not.toMatch(/\[(r|re|red|reda|redac|redact|redacte)$/);
    expect(marker.endsWith('x ')).toBe(true);
    const pair = limitMessage(`${'a'.repeat(999)}\u{1F6A8}after`);
    expect(wellFormed(pair)).toBe(true);
    expect(pair).toBe('a'.repeat(999));
    expect(limitMessage('short')).toBe('short');
    // A whole marker at the end stays.
    expect(limitMessage(`${'x'.repeat(990)}[redacted]tail`)).toBe(`${'x'.repeat(990)}[redacted]`);

    // The same in a failed command.
    const error = mapTofuCommandError(['plan'], Object.assign(new Error('failed'), {
      code: 1, stderr: `Error: ${'b'.repeat(999 - 'OpenTofu plan failed: Error: '.length)}\u{1F6A8}tail`,
    }));
    expect(error.message.length).toBeLessThanOrEqual(TOFU_ERROR_MESSAGE_LIMIT);
    expect(wellFormed(error.message)).toBe(true);
  });
});

describe('the locale variables that reach OpenTofu', () => {
  it('are the locale variables by name, not every variable that starts with LC_', () => {
    const source = { LC_API_KEY: 'made-up-secret-1', lc_token: 'made-up-secret-2', LC_MESSAGES: 'C', LC_ALL: 'C.UTF-8', LC_TIME: 'C' };
    for (const platform of ['win32', 'linux', 'darwin'] as const) {
      const env = tofuCommandEnvironment({}, source, platform);
      expect(env.LC_API_KEY, platform).toBeUndefined();
      expect(env.lc_token, platform).toBeUndefined();
      expect(env.LC_MESSAGES, platform).toBe('C');
      expect(env.LC_ALL, platform).toBe('C.UTF-8');
      expect(env.LC_TIME, platform).toBe('C');
    }
  });
});

describe('a cancelled run', () => {
  it('asks for no token and no sign-in once it is cancelled, and gives both the signal', async () => {
    const controller = new AbortController();
    const minted: (AbortSignal | undefined)[] = [];
    const described: (AbortSignal | undefined)[] = [];
    const execute = vi.fn(async () => '');
    const run = await initTofuSession({
      cwd: folder, bucket: 'b', prefix: 'p', signal: controller.signal, execute,
      describeCredentials: async signal => { described.push(signal); return { path: null }; },
      accessToken: async signal => { minted.push(signal); return 'made-up-token'; },
    });
    expect(described).toEqual([controller.signal]);
    expect(minted).toEqual([controller.signal]);

    controller.abort();
    await expect(run(['plan'])).rejects.toThrow('OpenTofu plan was stopped before it finished.');
    expect(minted).toHaveLength(1);
    expect(execute).toHaveBeenCalledTimes(1);

    // Cancelled before it began: not even the sign-in is read.
    const describe = vi.fn(async () => ({ path: null }));
    await expect(initTofuSession({
      cwd: folder, bucket: 'b', prefix: 'p', signal: AbortSignal.abort(), execute, describeCredentials: describe, accessToken: async () => 't',
    })).rejects.toThrow('OpenTofu init was stopped before it finished.');
    expect(describe).not.toHaveBeenCalled();
  });
});

describe('a command that runs too long', () => {
  it('has a time limit even when the caller sets none, and the sentence says how long', async () => {
    expect(TOFU_COMMAND_TIMEOUT_MS).toBe(90 * 60_000);
    vi.useFakeTimers();
    vi.stubEnv('SOLDECK_TOFU_BIN', process.execPath);
    await writeFile(join(folder, 'apply'), 'setInterval(() => {}, 1000);');
    const outcome = executeTofu(['apply'], { cwd: folder, env: {} }).then(() => null, error => error as Error);
    await vi.advanceTimersByTimeAsync(TOFU_COMMAND_TIMEOUT_MS);
    vi.useRealTimers();
    expect((await outcome)?.message).toBe('OpenTofu apply timed out: it ran longer than 90 minutes and was stopped, '
      + 'together with the programs it started. Check the resource in the Google Cloud console, then try again.');
  }, 30_000);

  it.runIf(process.platform === 'win32')('is stopped with everything it started also when taskkill cannot run (Windows)', async () => {
    const script = [
      "const { spawn } = require('node:child_process');",
      "const { writeFileSync } = require('node:fs');",
      // Detached: Node would otherwise end its own children with it (a job object), which OpenTofu's provider is not part of.
      "const child = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', detached: true, windowsHide: true });",
      "writeFileSync('grandchild.pid', String(child.pid));",
      'setInterval(() => {}, 1000);',
    ].join('\n');
    await writeFile(join(folder, 'parent.js'), script);
    const parent = spawn(process.execPath, [join(folder, 'parent.js')], { cwd: folder, stdio: 'ignore', windowsHide: true });
    leftovers.push(parent.pid!);
    await expect.poll(() => readFile(join(folder, 'grandchild.pid'), 'utf8').catch(() => ''), { timeout: 10_000 }).not.toBe('');
    const grandchild = Number(await readFile(join(folder, 'grandchild.pid'), 'utf8'));
    leftovers.push(grandchild);
    expect(alive(grandchild)).toBe(true);

    // taskkill is missing; everything else is the real system.
    stopProcessTree(parent, 'win32', (file, args, timeoutMs) => file.toLowerCase().endsWith('taskkill.exe')
      ? { status: null }
      : spawnSync(file, args, { stdio: 'ignore', windowsHide: true, timeout: timeoutMs }));
    await expect.poll(() => alive(parent.pid!), { timeout: 10_000 }).toBe(false);
    await expect.poll(() => alive(grandchild), { timeout: 10_000 }).toBe(false);
  }, 60_000);
});

describe('working folders left behind', () => {
  it('are removed when older than a day; newer ones and other folders stay', async () => {
    const now = Date.now();
    const old = join(folder, 'soldeck-tofu-old1');
    const recent = join(folder, 'soldeck-tofu-new1');
    const other = join(folder, 'something-else');
    for (const path of [old, recent, other]) {
      await mkdir(path);
      await writeFile(join(path, 'terraform.tfvars.json'), '{}');
    }
    const longAgo = new Date(now - LEFTOVER_WORK_FOLDER_AGE_MS - 60_000);
    await utimes(old, longAgo, longAgo);
    await utimes(other, longAgo, longAgo);

    expect(await removeLeftoverWorkFolders(folder, 'soldeck-tofu-', LEFTOVER_WORK_FOLDER_AGE_MS, now)).toEqual(['soldeck-tofu-old1']);
    expect((await readdir(folder)).sort()).toEqual(['soldeck-tofu-new1', 'something-else']);
    // A folder that cannot be read is no failure.
    expect(await removeLeftoverWorkFolders(join(folder, 'missing'), 'soldeck-tofu-')).toEqual([]);
  });

  it('are looked for when a new working folder is made', async () => {
    const parent = join(folder, 'work');
    await mkdir(join(parent, 'soldeck-sweep-left1'), { recursive: true });
    const longAgo = new Date(Date.now() - LEFTOVER_WORK_FOLDER_AGE_MS - 60_000);
    await utimes(join(parent, 'soldeck-sweep-left1'), longAgo, longAgo);
    vi.spyOn(console, 'warn').mockImplementation(() => {});
    const created = await createPrivateWorkFolder(parent, 'soldeck-sweep-');
    await expect.poll(async () => (await readdir(parent)).sort()).toEqual([created.split(/[\\/]/).pop()]);
  });
});
