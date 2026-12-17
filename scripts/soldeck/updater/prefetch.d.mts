import type { PnpmCommand } from './install.mjs';

export declare const PREFETCH_TIMEOUT_MS: number;
export declare const PREFETCH_FILES: readonly string[];
export declare function prefetchDir(rootDir: string): string;
export declare function storeDirFrom(workspaceYaml: string | null | undefined, rootDir: string): string | null;
export interface PrefetchResult { ok: boolean; code?: number | null; detail?: string }
export declare function prefetchPackages(input: {
  rootDir: string; commit: string; pnpm?: PnpmCommand | null; env?: Record<string, string | undefined>; timeoutMs?: number; signal?: AbortSignal;
  log?: (line: string) => void;
}): Promise<PrefetchResult>;
