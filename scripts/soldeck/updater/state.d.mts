import type { UpdatePhase, UpdateState } from './phase-labels.mjs';

export type { UpdatePhase, UpdateState };

/** The state as written: what the pages show, and what the supervisor needs to finish or undo the update. */
export interface UpdateRecord extends UpdateState {
  /** Whether the new version upgrades the database's schema when it starts (known from `committed` on). */
  willMigrate?: boolean;
  oldHead?: string;
  oldBranch?: string | null;
  commit?: string;
  /** The commands that restore the backup taken before the update. */
  restoreCommands?: string[];
  /** The update stopped before it changed any file (the checkout was refused as it was): only the build goes back. */
  nothingChanged?: boolean;
  /** The database had no Soldeck schema yet when the update backed it up, so there was nothing to back up. */
  databaseWasEmpty?: boolean;
  /** When a start after a failed update first answered ready: the repair reminder is no longer printed. */
  settledAt?: string;
}

export type UpdateEvent = {
  type: 'ok' | 'fail' | 'cancel' | 'crash' | 'note';
  at?: string;
  message?: string;
  patch?: Partial<UpdateRecord>;
};

export declare const UPDATE_EXIT_CODE: 75;
export declare const LAUNCHER_PROTOCOL: '1';
export declare const UPDATER_SETTING: 'SOLDECK_UPDATER';
export declare const LAUNCHER_PROTOCOL_SETTING: 'SOLDECK_LAUNCHER_PROTOCOL';
export declare const UPDATE_TARGET_SETTING: 'SOLDECK_UPDATE_TARGET';
export declare const START_PID_SETTING: 'SOLDECK_START_PID';
export declare const VERIFY_LIMIT_MS: number;
export declare const PHASES: readonly UpdatePhase[];

export declare function isActivePhase(phase: unknown): phase is UpdatePhase;
export declare function isFinalPhase(phase: unknown): phase is UpdatePhase;
export declare function isCancellablePhase(phase: unknown): phase is 'requested' | 'preparing' | 'waiting_for_work';
export declare function nextStep<T extends UpdateRecord>(state: T, event: UpdateEvent): T;
export declare function publicState(record: UpdateRecord | null | undefined): UpdateState | undefined;

export declare function updateDir(dir: string): string;
export declare function stateFile(dir: string): string;
export declare function requestFile(dir: string): string;
export declare function cancelFile(dir: string): string;
export declare function previousBuildDir(dir: string): string;
export declare function updateLogFile(dir: string): string;
export declare function stopRequestFile(dir: string, pid: number): string;
export declare function sleepSync(ms: number): void;
export declare function retryBusySync<T>(fn: () => T, attempts?: number, pauseMs?: number): T;
export declare function writeJsonAtomic(file: string, value: unknown): void;
export declare function readState(dir: string): UpdateRecord | null;
export declare function writeState(dir: string, record: UpdateRecord): void;
export declare function readRequest(dir: string): { id: string; version: string } | null;
export declare function takeRequest(dir: string): { id: string; version: string } | null;
export declare function cancelRequested(dir: string, id: string): boolean;
export declare function processAlive(pid: number): boolean;
export declare function clearStaleStopRequests(dir: string, alive?: (pid: number) => boolean): void;
export declare function clearRequests(dir: string): void;
export declare function logLine(dir: string, line: string): void;
export declare function newUpdateId(): string;
