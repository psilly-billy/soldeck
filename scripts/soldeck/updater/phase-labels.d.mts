export type UpdatePhase =
  | 'requested'
  | 'preparing'
  | 'waiting_for_work'
  | 'backing_up'
  | 'stopping'
  | 'swapping'
  | 'installing'
  | 'starting_new'
  | 'committed'
  | 'verifying'
  | 'done'
  | 'cancelled'
  | 'failed_before_stop'
  | 'rolling_back'
  | 'rolled_back'
  | 'failed_after_migration'
  | 'needs_manual_repair';

export interface UpdateState {
  id: string;
  phase: UpdatePhase;
  from: string;
  to: string;
  startedAt: string;
  updatedAt: string;
  message?: string;
  waitingFor?: string[];
  backupFile?: string;
  repair?: string[];
  finishedAt?: string;
}

export interface PhaseStep {
  readonly id: string;
  readonly label: string;
  readonly phases: readonly UpdatePhase[];
}

export declare const PHASE_LABELS: Readonly<Record<UpdatePhase, string>>;
export declare const PHASE_STEPS: readonly PhaseStep[];
export declare function isActivePhase(phase: unknown): phase is UpdatePhase;
export declare function isFinalPhase(phase: unknown): phase is UpdatePhase;
export declare function isCancellablePhase(phase: unknown): phase is 'requested' | 'preparing' | 'waiting_for_work';
