/**
 * "Sign in with Google" on the computer Soldeck runs on (round 17).
 *
 * Soldeck starts the gcloud CLI for the user: `gcloud auth application-default login` opens
 * Google's sign-in page in the browser and, when the user is done, writes gcloud's Application
 * Default Credentials file. Soldeck then reads who signed in from that file
 * (gcp-user-credentials.ts). Soldeck never sees the password, and never logs or returns a token:
 * the only things taken from gcloud's output are the sign-in link (so the page can offer "Open
 * this link if your browser did not open") and gcloud's own error sentence.
 *
 * One flow at a time. It stops after five minutes, can be cancelled (the whole process tree is
 * killed), and honours `CLOUDSDK_CONFIG` from the environment: no flag ever names a gcloud
 * configuration, so a throwaway configuration directory is used exactly as set.
 */
import { spawn as nodeSpawn, type SpawnOptions } from 'node:child_process';
import { statSync } from 'node:fs';
import { createConnection } from 'node:net';
import { delimiter, isAbsolute, join } from 'node:path';
import { stopProcessTree } from './process-tree';

export type SignInFlowState = 'idle' | 'starting' | 'waiting_for_browser' | 'finishing' | 'done' | 'failed' | 'cancelled';
/** `application_default`: the sign-in Soldeck uses. `cli`: the gcloud command's own sign-in (optional). */
export type SignInKind = 'application_default' | 'cli';

export const ADC_LOGIN_COMMAND = 'gcloud auth application-default login';
export const CLI_LOGIN_COMMAND = 'gcloud auth login';
export const GCLOUD_INSTALL_URL = 'https://cloud.google.com/sdk/docs/install';
export const SIGN_IN_TIMEOUT_MS = 5 * 60_000;
const COMMAND_TIMEOUT_MS = 60_000;
/** Only links to Google's own sign-in pages are passed to the page. */
const SIGN_IN_URL_PATTERN = /https:\/\/accounts\.google\.com\/[^\s"'<>\]]+/;
const MAX_OUTPUT = 64 * 1024;
/** gcloud waits for Google's reply on this local port (it tries the next ones only where the port is taken). */
export const SIGN_IN_REPLY_PORT = 8085;
export const REPLY_PORT_BUSY_MESSAGE = `An earlier Google sign-in on this computer is still waiting for its reply on port ${SIGN_IN_REPLY_PORT}, `
  + "so Google's answer would go to it and this sign-in would never finish. Close that sign-in (or end the program listening "
  + `on port ${SIGN_IN_REPLY_PORT}; in PowerShell: Get-NetTCPConnection -LocalPort ${SIGN_IN_REPLY_PORT} -State Listen), then try again.`;

export interface SignInFlowStatus {
  state: SignInFlowState;
  kind: SignInKind | null;
  /** One plain sentence about where the flow is. */
  message: string;
  /** Google's sign-in link, once gcloud printed it. */
  url: string | null;
  /** The Google account that signed in, once known. */
  account: string | null;
  /** True when gcloud is not installed (or not on PATH). */
  gcloudMissing: boolean;
  /** The command to run by hand when Soldeck cannot start gcloud. */
  fallbackCommand: string;
  installUrl: string;
  /**
   * After the Application Default sign-in: the gcloud command itself has no signed-in account.
   * Soldeck does not need it; the page offers `gcloud auth login` for people who also use gcloud.
   */
  offerCliLogin: boolean;
  startedAt: string | null;
  finishedAt: string | null;
}

/** The parts of a child process the flow uses (a real `ChildProcess` fits). */
export interface ChildLike {
  readonly pid?: number;
  readonly stdout: NodeJS.ReadableStream | null;
  readonly stderr: NodeJS.ReadableStream | null;
  on(event: 'spawn', listener: () => void): unknown;
  on(event: 'error', listener: (error: Error) => void): unknown;
  on(event: 'close', listener: (code: number | null, signal: NodeJS.Signals | null) => void): unknown;
  kill(signal?: NodeJS.Signals): boolean;
}

export type SpawnLike = (command: string, args: readonly string[], options: SpawnOptions) => ChildLike;

export interface GcloudSignInDependencies {
  spawn?: SpawnLike;
  env?: NodeJS.ProcessEnv;
  platform?: NodeJS.Platform;
  /** Finds the gcloud executable (default: PATH, with PATHEXT on Windows). Null when missing. */
  findGcloud?: () => string | null;
  /** Kills the child and everything it started (default: `taskkill /T /F` on Windows, the process group elsewhere). */
  killTree?: (child: ChildLike) => void;
  /** Who the Application Default Credentials belong to now (after gcloud finished), or null. */
  readAdcAccount: () => Promise<string | null>;
  /** Called once with the new account: drop cached credentials and sessions, confirm the account. */
  onSignedIn?: (account: string) => Promise<void>;
  /**
   * True when something already waits for a sign-in reply on this computer (default: on Windows,
   * whether anything listens on 127.0.0.1:8085). On Windows a second gcloud binds the same port
   * without an error, and Google's reply then reaches the old one, so the new sign-in never finishes.
   */
  replyPortBusy?: () => Promise<boolean>;
  timeoutMs?: number;
  now?: () => Date;
}

interface CommandResult {
  ok: boolean;
  code: number | null;
  stdout: string;
  stderr: string;
  missing: boolean;
}

function isFile(path: string): boolean {
  try {
    return statSync(path).isFile();
  } catch {
    return false;
  }
}

/** gcloud on PATH: `gcloud.cmd` on Windows, `gcloud` elsewhere. */
export function findGcloudExecutable(env: NodeJS.ProcessEnv = process.env, platform: NodeJS.Platform = process.platform): string | null {
  const windows = platform === 'win32';
  const names = windows
    ? (env.PATHEXT ?? '.COM;.EXE;.BAT;.CMD').split(';').filter(Boolean).map(ext => `gcloud${ext.toLowerCase()}`)
    : ['gcloud'];
  // Prefer gcloud.cmd: it is what the Cloud SDK installs on Windows.
  if (windows) names.sort((a, b) => Number(b === 'gcloud.cmd') - Number(a === 'gcloud.cmd'));
  const path = env.PATH ?? env.Path ?? '';
  for (const dir of path.split(windows ? ';' : delimiter).filter(Boolean)) {
    for (const name of names) {
      const candidate = join(dir.replace(/^"|"$/g, ''), name);
      if (isAbsolute(candidate) && isFile(candidate)) return candidate;
    }
  }
  return null;
}

function defaultKillTree(platform: NodeJS.Platform) {
  return (child: ChildLike) => {
    if (!child.pid) {
      child.kill();
      return;
    }
    if (platform === 'win32') {
      // taskkill by its full path, with a time limit, and PowerShell when taskkill cannot run.
      stopProcessTree({ pid: child.pid, kill: () => child.kill() }, 'win32');
      return;
    }
    try {
      // The child leads its own process group (spawned detached): kill the group.
      process.kill(-child.pid, 'SIGTERM');
    } catch {
      child.kill('SIGTERM');
    }
  };
}

/** gcloud's own error sentence ("ERROR: (gcloud.auth...) There was a problem..."), without the command prefix. */
export function gcloudErrorSentence(output: string): string | null {
  const line = output.split(/\r?\n/).reverse().find(entry => /^ERROR:/.test(entry.trim()));
  if (!line) return null;
  const sentence = line.trim().replace(/^ERROR:\s*(\([^)]*\)\s*)?/, '').trim();
  return sentence ? sentence.slice(0, 300) : null;
}

/** True when something on this computer accepts connections on 127.0.0.1:`port`. */
export function localPortListening(port: number, timeoutMs = 1000): Promise<boolean> {
  return new Promise(resolve => {
    const socket = createConnection({ host: '127.0.0.1', port });
    const done = (listening: boolean) => {
      socket.destroy();
      resolve(listening);
    };
    socket.setTimeout(timeoutMs, () => done(false));
    socket.once('connect', () => done(true));
    socket.once('error', () => done(false));
  });
}

/** The first Google sign-in link in gcloud's output, or null. */
export function signInUrlFrom(output: string): string | null {
  return SIGN_IN_URL_PATTERN.exec(output)?.[0] ?? null;
}

const IDLE_MESSAGE = 'Not signing in.';

export class GcloudSignIn {
  private readonly spawnImpl: SpawnLike;
  private readonly env: NodeJS.ProcessEnv;
  private readonly platform: NodeJS.Platform;
  private readonly findGcloud: () => string | null;
  private readonly killTree: (child: ChildLike) => void;
  private readonly timeoutMs: number;
  private readonly now: () => Date;
  private current: SignInFlowStatus;
  private child: ChildLike | null = null;
  private timer: ReturnType<typeof setTimeout> | null = null;
  /** Bumped by every new flow, cancel and timeout, so late events of an old process are ignored. */
  private generation = 0;
  private finished: Promise<void> = Promise.resolve();
  /** Stops gcloud when Soldeck exits, so no sign-in is left waiting on the reply port. */
  private readonly onProcessExit = () => this.stopChild();

  constructor(private readonly dependencies: GcloudSignInDependencies) {
    this.spawnImpl = dependencies.spawn ?? (nodeSpawn as unknown as SpawnLike);
    this.env = dependencies.env ?? process.env;
    this.platform = dependencies.platform ?? process.platform;
    this.findGcloud = dependencies.findGcloud ?? (() => findGcloudExecutable(this.env, this.platform));
    this.killTree = dependencies.killTree ?? defaultKillTree(this.platform);
    this.timeoutMs = dependencies.timeoutMs ?? SIGN_IN_TIMEOUT_MS;
    this.now = dependencies.now ?? (() => new Date());
    this.current = this.blank();
  }

  private blank(): SignInFlowStatus {
    return {
      state: 'idle', kind: null, message: IDLE_MESSAGE, url: null, account: null, gcloudMissing: false,
      fallbackCommand: ADC_LOGIN_COMMAND, installUrl: GCLOUD_INSTALL_URL, offerCliLogin: false,
      startedAt: null, finishedAt: null,
    };
  }

  status(): SignInFlowStatus {
    return { ...this.current };
  }

  /** True while gcloud runs or the new sign-in is being read. */
  get running(): boolean {
    return ['starting', 'waiting_for_browser', 'finishing'].includes(this.current.state);
  }

  /** Resolves when the running flow has settled (tests). */
  settled(): Promise<void> {
    return this.finished;
  }

  private update(generation: number, patch: Partial<SignInFlowStatus>) {
    if (generation !== this.generation) return;
    this.current = { ...this.current, ...patch };
  }

  private finish(generation: number, patch: Partial<SignInFlowStatus>) {
    if (generation !== this.generation) return;
    process.off('exit', this.onProcessExit);
    if (this.timer) clearTimeout(this.timer);
    this.timer = null;
    this.child = null;
    // The sign-in link is of no use once the flow is over: do not keep handing it out.
    this.current = { ...this.current, ...patch, url: null, finishedAt: this.now().toISOString() };
  }

  private spawnGcloud(file: string, args: readonly string[]): ChildLike {
    // gcloud.cmd is a batch file: Node runs .cmd/.bat only through the shell. The arguments are fixed
    // strings (never user input), so the shell sees nothing it could interpret.
    const viaShell = this.platform === 'win32' && /\.(cmd|bat)$/i.test(file);
    return this.spawnImpl(viaShell ? `"${file}"` : file, args, {
      env: this.env,
      shell: viaShell,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
      // Its own process group elsewhere, so cancelling kills gcloud and everything it started.
      detached: this.platform !== 'win32',
    });
  }

  /**
   * `start`, after checking that no earlier sign-in still waits for Google's reply on this
   * computer: that one would get the reply, and this one would wait until it times out.
   */
  async startChecked(kind: SignInKind = 'application_default'): Promise<SignInFlowStatus> {
    if (this.running) return this.status();
    const busy = await (this.dependencies.replyPortBusy
      ?? (() => this.platform === 'win32' ? localPortListening(SIGN_IN_REPLY_PORT) : Promise.resolve(false)))()
      .catch(() => false);
    if (this.running) return this.status();
    if (!busy) return this.start(kind);
    const generation = ++this.generation;
    this.current = {
      ...this.blank(), kind, state: 'starting', fallbackCommand: kind === 'cli' ? CLI_LOGIN_COMMAND : ADC_LOGIN_COMMAND,
      startedAt: this.now().toISOString(),
    };
    this.finish(generation, { state: 'failed', message: REPLY_PORT_BUSY_MESSAGE });
    return this.status();
  }

  /**
   * Starts the browser sign-in. While a flow is running, returns that flow (one at a time). When
   * gcloud is missing or cannot start, the flow fails at once with the copy-paste command.
   */
  start(kind: SignInKind = 'application_default'): SignInFlowStatus {
    if (this.running) return this.status();
    const generation = ++this.generation;
    const command = kind === 'cli' ? CLI_LOGIN_COMMAND : ADC_LOGIN_COMMAND;
    this.current = {
      ...this.blank(), kind, state: 'starting', fallbackCommand: command,
      message: 'Starting Google sign-in…', startedAt: this.now().toISOString(),
    };

    const gcloud = this.findGcloud();
    if (!gcloud) {
      this.finish(generation, {
        state: 'failed', gcloudMissing: true,
        message: 'The gcloud command is not installed on this computer, or it is not on the PATH. Install the Google Cloud CLI, then try again.',
      });
      return this.status();
    }

    let child: ChildLike;
    try {
      child = this.spawnGcloud(gcloud, kind === 'cli' ? ['auth', 'login'] : ['auth', 'application-default', 'login']);
    } catch {
      this.finish(generation, { state: 'failed', message: `Soldeck could not start gcloud. Run ${command} in a terminal on this computer instead.` });
      return this.status();
    }
    this.child = child;
    // A real gcloud only (tests pass their own spawn).
    if (!this.dependencies.spawn) process.once('exit', this.onProcessExit);
    let output = '';
    let resolveFinished!: () => void;
    this.finished = new Promise(resolve => { resolveFinished = resolve; });

    const onOutput = (chunk: Buffer | string) => {
      if (output.length < MAX_OUTPUT) output += String(chunk);
      const url = this.current.url ?? signInUrlFrom(output);
      if (url && generation === this.generation && this.running && this.current.state !== 'finishing') {
        this.update(generation, {
          url, state: 'waiting_for_browser',
          message: 'Waiting for you to finish signing in in your browser…',
        });
      }
    };
    child.stdout?.on('data', onOutput);
    child.stderr?.on('data', onOutput);
    child.on('spawn', () => {
      if (this.current.state === 'starting') {
        this.update(generation, { state: 'waiting_for_browser', message: 'Waiting for you to finish signing in in your browser…' });
      }
    });
    child.on('error', error => {
      const missing = (error as NodeJS.ErrnoException).code === 'ENOENT';
      this.finish(generation, {
        state: 'failed', gcloudMissing: missing,
        message: missing
          ? 'The gcloud command is not installed on this computer, or it is not on the PATH. Install the Google Cloud CLI, then try again.'
          : `Soldeck could not start gcloud. Run ${command} in a terminal on this computer instead.`,
      });
      resolveFinished();
    });
    child.on('close', code => {
      // The process is gone: a later timeout or cancel must not kill whatever reuses its id.
      if (this.child === child) this.child = null;
      void this.completed(generation, kind, code, output).finally(resolveFinished);
    });

    this.timer = setTimeout(() => {
      if (generation !== this.generation || !this.running) return;
      this.stopChild();
      this.finish(generation, {
        state: 'failed',
        message: 'Signing in took longer than 5 minutes, so Soldeck stopped waiting. Try again.',
      });
      this.generation++;
      resolveFinished();
    }, this.timeoutMs);
    this.timer.unref?.();
    return this.status();
  }

  private async completed(generation: number, kind: SignInKind, code: number | null, output: string) {
    if (generation !== this.generation || !this.running) return;
    if (code !== 0) {
      const command = kind === 'cli' ? CLI_LOGIN_COMMAND : ADC_LOGIN_COMMAND;
      const reason = gcloudErrorSentence(output);
      this.finish(generation, {
        state: 'failed',
        message: reason
          ? `Google sign-in did not finish: ${reason}`
          : `Google sign-in did not finish. Try again, or run ${command} in a terminal on this computer.`,
      });
      return;
    }
    this.update(generation, { state: 'finishing', message: 'Signed in. Reading your Google account…' });
    if (kind === 'cli') {
      const account = await this.cliAccount().catch(() => null);
      this.finish(generation, {
        state: 'done', account,
        message: account ? `The gcloud command is signed in as ${account} too.` : 'The gcloud command is signed in too.',
      });
      return;
    }
    let account: string | null = null;
    try {
      account = await this.dependencies.readAdcAccount();
    } catch {
      account = null;
    }
    // Cancelled or timed out while the account was read: do not start a session the user backed out of.
    if (generation !== this.generation) return;
    if (!account) {
      this.finish(generation, {
        state: 'failed',
        message: `gcloud finished, but Soldeck could not read the new sign-in. Run ${ADC_LOGIN_COMMAND} in a terminal on this computer, then reload this page.`,
      });
      return;
    }
    try {
      await this.dependencies.onSignedIn?.(account);
    } catch (error) {
      this.finish(generation, {
        state: 'failed', account,
        message: error instanceof Error && error.message ? error.message : 'Signed in to Google, but Soldeck could not start the session. Reload the page.',
      });
      return;
    }
    const cliAccount = await this.cliAccount().catch(() => 'unknown');
    this.finish(generation, {
      state: 'done', account, offerCliLogin: cliAccount === null,
      message: `Signed in as ${account}.`,
    });
  }

  private stopChild() {
    const child = this.child;
    this.child = null;
    if (!child) return;
    try {
      this.killTree(child);
    } catch {
      // Already gone.
    }
  }

  /** Stops the running flow (kills gcloud and its children). Idle or finished flows are left as they are. */
  cancel(): SignInFlowStatus {
    if (!this.running) return this.status();
    const generation = this.generation;
    this.stopChild();
    this.finish(generation, { state: 'cancelled', message: 'Sign-in cancelled.' });
    this.generation++;
    return this.status();
  }

  /** Runs one short gcloud command (never a sign-in) and collects its output. */
  private run(args: readonly string[]): Promise<CommandResult> {
    const gcloud = this.findGcloud();
    if (!gcloud) return Promise.resolve({ ok: false, code: null, stdout: '', stderr: '', missing: true });
    return new Promise(resolve => {
      let stdout = '';
      let stderr = '';
      let done = false;
      const settle = (result: CommandResult) => {
        if (done) return;
        done = true;
        clearTimeout(timer);
        resolve(result);
      };
      let child: ChildLike;
      try {
        child = this.spawnGcloud(gcloud, args);
      } catch {
        resolve({ ok: false, code: null, stdout: '', stderr: '', missing: false });
        return;
      }
      const timer = setTimeout(() => {
        try { this.killTree(child); } catch { /* gone */ }
        settle({ ok: false, code: null, stdout, stderr, missing: false });
      }, COMMAND_TIMEOUT_MS);
      timer.unref?.();
      child.stdout?.on('data', chunk => { if (stdout.length < MAX_OUTPUT) stdout += String(chunk); });
      child.stderr?.on('data', chunk => { if (stderr.length < MAX_OUTPUT) stderr += String(chunk); });
      child.on('error', error => settle({
        ok: false, code: null, stdout, stderr, missing: (error as NodeJS.ErrnoException).code === 'ENOENT',
      }));
      child.on('close', code => settle({ ok: code === 0, code, stdout, stderr, missing: false }));
    });
  }

  /** The gcloud command's own active account (`gcloud auth list`), or null when it has none. */
  async cliAccount(): Promise<string | null> {
    const result = await this.run(['auth', 'list', '--filter=status:ACTIVE', '--format=json']);
    if (!result.ok) throw new Error('gcloud auth list failed.');
    const parsed = JSON.parse(result.stdout || '[]') as unknown;
    const active = Array.isArray(parsed)
      ? parsed.find(entry => entry && typeof entry === 'object' && (entry as { status?: unknown }).status === 'ACTIVE') as { account?: unknown } | undefined
      : undefined;
    return typeof active?.account === 'string' && active.account ? active.account : null;
  }

  /**
   * `gcloud auth application-default revoke --quiet`: Google forgets the sign-in Soldeck uses, on
   * this computer, for every tool that uses it. Refused while a sign-in is running.
   */
  async revoke(): Promise<{ revoked: boolean; message: string }> {
    if (this.running) throw new SignInRunningError();
    const result = await this.run(['auth', 'application-default', 'revoke', '--quiet']);
    if (result.missing) {
      return { revoked: false, message: 'The gcloud command is not installed on this computer, so Soldeck could not revoke the sign-in.' };
    }
    if (result.ok) return { revoked: true, message: 'Google access on this computer was revoked.' };
    const reason = gcloudErrorSentence(`${result.stdout}\n${result.stderr}`);
    return {
      revoked: false,
      message: reason ? `gcloud could not revoke the sign-in: ${reason}` : 'gcloud could not revoke the sign-in. Run gcloud auth application-default revoke in a terminal.',
    };
  }
}

export class SignInRunningError extends Error {
  readonly status = 409;
  readonly code = 'sign_in_running';

  constructor() {
    super('A Google sign-in is still running. Finish or cancel it first.');
    this.name = 'SignInRunningError';
  }
}
