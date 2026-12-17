export interface PnpmCommand { command: string; args: string[] }
export interface InstallResult { ok: boolean; code?: number | null; detail?: string }
export declare const INSTALL_TIMEOUT_MS: number;
export declare function pnpmCommand(env?: Record<string, string | undefined>, platform?: NodeJS.Platform, execPath?: string): PnpmCommand | null;
export declare function killTree(pid: number | undefined, platform?: NodeJS.Platform): void;
export declare function runInstall(input: {
  rootDir: string; offline?: boolean; pnpm?: PnpmCommand | null; env?: Record<string, string | undefined>; timeoutMs?: number; signal?: AbortSignal; logDir?: string;
}): Promise<InstallResult>;
export declare function runPnpm(input: {
  cwd: string; args: string[]; label: string; pnpm?: PnpmCommand | null; env?: Record<string, string | undefined>; timeoutMs?: number; signal?: AbortSignal; logDir?: string;
}): Promise<InstallResult>;
export declare function installEnv(env: Record<string, string | undefined>): Record<string, string | undefined>;
export declare function programsRunningFrom(rootDir: string, platform?: NodeJS.Platform, env?: Record<string, string | undefined>): Promise<{ pid: number; name: string }[]>;
export declare function waitUntilFolderFree(rootDir: string, options?: {
  timeoutMs?: number; list?: (rootDir: string) => { pid: number; name: string }[] | Promise<{ pid: number; name: string }[]>; pauseMs?: number;
}): Promise<{ pid: number; name: string }[]>;
