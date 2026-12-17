import type { InstallResult, PnpmCommand } from './install.mjs';
import type { RollbackDeps } from './rollback.mjs';
import type { UpdateRecord } from './state.mjs';

export interface SupervisorOptions {
  rootDir: string;
  args?: string[];
  env?: Record<string, string | undefined>;
  platform?: NodeJS.Platform;
  html?: string;
  startCommand?: (args: string[]) => { command: string; args: string[] };
  pnpm?: PnpmCommand | null;
  deps?: RollbackDeps & {
    applyRelease?: (input: { rootDir: string; commit: string; oldHead: string; oldBranch: string | null; version?: string; log?: (line: string) => void }) => Promise<void>;
    waitUntilFolderFree?: (rootDir: string) => Promise<{ pid: number; name: string }[]>;
    runInstall?: (input: { rootDir: string; offline?: boolean; pnpm?: PnpmCommand | null; signal?: AbortSignal }) => Promise<InstallResult>;
    rollback?: (input: { rootDir: string; record: UpdateRecord; pnpm?: PnpmCommand | null; log?: (line: string) => void; deps?: RollbackDeps }) =>
      Promise<{ ok: true } | { ok: false; step: string; detail: string }>;
    /** owner.mjs: the start time of a process, and whether it runs (tests). */
    processStartTime?: (pid: number) => string | null;
    processAlive?: (pid: number) => boolean;
    bootTime?: () => number;
  };
  out?: { log(line: string): void; error(line: string): void };
  verifyLimitMs?: number;
  waitAfterFailure?: boolean;
}

export declare function argsWithoutOpen(args: string[]): string[];

export declare class Supervisor {
  constructor(options: SupervisorOptions);
  record: UpdateRecord | null;
  onSignal(signal: string, forward: boolean): void;
  abandon(): void;
  /** Removes this supervisor's note in .local/update/supervisors (it ends without run() returning). */
  forget(): void;
  run(): Promise<{ code: number | null; signal?: NodeJS.Signals | null }>;
}
export declare function runSupervisor(options: SupervisorOptions): Promise<{ code: number | null; signal?: NodeJS.Signals | null }>;
