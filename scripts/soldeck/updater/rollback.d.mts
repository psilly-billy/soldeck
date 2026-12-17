import type { InstallResult, PnpmCommand } from './install.mjs';
import type { UpdateRecord } from './state.mjs';

export interface RollbackDeps {
  restoreCheckout?: (input: { rootDir: string; oldHead: string; oldBranch: string | null; log?: (line: string) => void }) => Promise<void>;
  runInstall?: (input: { rootDir: string; offline?: boolean; pnpm?: PnpmCommand | null }) => Promise<InstallResult>;
  /** The commit HEAD is on (git rev-parse HEAD). */
  readHead?: (rootDir: string) => Promise<string>;
}
export declare function webBuildDir(rootDir: string): string;
export declare function moveBuildAside(rootDir: string): boolean;
export declare function restoreBuild(rootDir: string): boolean;
export declare function forgetSavedBuild(rootDir: string): void;
export declare function rollback(input: {
  rootDir: string; record: UpdateRecord; pnpm?: PnpmCommand | null; log?: (line: string) => void; deps?: RollbackDeps;
}): Promise<{ ok: true } | { ok: false; step: string; detail: string }>;
export declare function manualRollbackCommands(record: UpdateRecord): string[];
export declare function restoreAfterMigrationCommands(record: UpdateRecord): string[];
