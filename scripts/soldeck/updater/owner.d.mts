export interface SupervisorNote { pid: number; startedAt: string | null; bootAt: number; notedAt: number }
export interface OwnerDeps { alive?: (pid: number) => boolean; startTime?: (pid: number) => string | null; boot?: () => number }
export declare const BOOT_TOLERANCE_S: number;
export declare function supervisorsDir(dir: string): string;
export declare function processAlive(pid: number): boolean;
export declare function bootTime(): number;
export declare function processStartTime(pid: number, platform?: NodeJS.Platform, env?: Record<string, string | undefined>): string | null;
export declare function notedBefore(a: { pid: number; notedAt?: number }, b: { pid: number; notedAt?: number }): boolean;
export declare function otherLiveSupervisors(dir: string, deps?: OwnerDeps & { self?: number }): { pid: number; notedAt: number }[];
export declare function noteSupervisor(dir: string, deps?: { pid?: number; startTime?: (pid: number) => string | null; boot?: () => number; now?: number }):
  { note: SupervisorNote; forget: () => void };
export declare function olderLiveSupervisors(dir: string, note: SupervisorNote, deps?: OwnerDeps): { pid: number; notedAt: number }[];
