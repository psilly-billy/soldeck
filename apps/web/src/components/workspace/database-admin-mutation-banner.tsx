'use client';

import type { StructuralChange } from '@soldeck/core';
import { ADMIN_RECOVERY_CODES, type AdminMutationRecord } from '../../../../../packages/core/src/database-admin';
import { describeAdminMutation } from './database-manage-model';
import { InlineAlert } from './primitives';
import { StructuralRecoveryControls } from './structural-recovery-controls';
import { MutationRecoveryControls } from './database-mutation-recovery';

export function AdminMutationBanner({
  mutations,
  reconcilingId,
  onReconcile,
  projectId,
  instanceName,
  environmentName,
  protectionTier,
  structuralChanges = [],
  onRefreshWorkspace,
}: {
  mutations: readonly AdminMutationRecord[];
  reconcilingId: string | null;
  onReconcile: (mutationId: string, body?: Record<string, unknown>) => void;
  projectId?: string;
  instanceName?: string;
  environmentName?: string;
  protectionTier?: 'standard' | 'protected' | null;
  structuralChanges?: readonly StructuralChange[];
  onRefreshWorkspace?: () => Promise<void>;
}) {
  const notable = mutations.filter(
    (item, index) =>
      // A change stopped by a busy read of Google Cloud stays visible until the same change is tried again.
      (item.status === 'failed' && item.recoveryCode === ADMIN_RECOVERY_CODES.GOOGLE_READ_BUSY &&
        mutations.findIndex(other => other.kind === item.kind && other.name === item.name) === index) ||
      item.status === 'running' ||
      item.status === 'recovery_required' ||
      item.cleanupState === 'pending' ||
      item.cleanupState === 'failed' ||
      (item.status === 'succeeded' && item.secretRollout !== 'not_applicable'),
  ).slice(0, 3);

  if (notable.length === 0) return null;

  return (
    <div className="grid gap-2">
      {notable.map(item => {
        const display = describeAdminMutation(item);
        const linkedRecoveryChange = structuralChanges.find(
          change =>
            change.status === 'recovery_required' &&
            (change.id === item.rolloutChangeId || change.id === item.cutoverPlanChangeId),
        );
        const tone = display.needsRecovery || display.failedOnBusyRead || item.rolloutChangeStatus === 'failed' || Boolean(linkedRecoveryChange)
          ? 'warning'
          : display.pending
            ? 'info'
            : display.cleanupWarning
              ? 'warning'
              : 'success';
        return (
          <InlineAlert
            key={item.id}
            tone={tone}
            title={`${display.title} · ${display.stageLabel}`}
          >
            <div className="grid gap-1.5 text-xs">
              {display.pending && (
                <p>
                  This change is still running in the background. Soldeck is checking Cloud SQL and will refresh automatically.
                </p>
              )}
              {display.failedOnBusyRead && display.failureNote && <p>{display.failureNote}</p>}
              {display.rolloutNote && <p>{display.rolloutNote}</p>}
              {display.cleanupWarning && <p>{display.cleanupWarning}</p>}
              {linkedRecoveryChange && environmentName && onRefreshWorkspace && (
                <div className="grid gap-1.5 rounded-md border border-border bg-background/60 p-2">
                  <p className="font-medium text-foreground">
                    The update for the apps that use this password stopped partway. Recover it below before it can be retried.
                  </p>
                  <StructuralRecoveryControls
                    change={linkedRecoveryChange}
                    environmentName={environmentName}
                    protectionTier={protectionTier === 'protected' ? 'protected' : 'standard'}
                    onRecovered={onRefreshWorkspace}
                  />
                </div>
              )}
              {display.recoveryNote && (
                <div className="grid gap-1.5">
                  <p>{display.recoveryNote}</p>
                  <details className="text-[11px] text-muted-foreground">
                    <summary className="cursor-pointer select-none">Technical details</summary>
                    <p className="mt-1 break-all">
                      Change ID <code className="font-mono text-foreground">{item.id}</code>
                      {item.recoveryCode && <> · Recovery code <code className="font-mono text-foreground">{item.recoveryCode}</code></>}
                      {item.cutoverPlanDigest && <> · Preview fingerprint <code className="font-mono text-foreground">{item.cutoverPlanDigest}</code></>}
                    </p>
                  </details>
                  <MutationRecoveryControls
                    item={item}
                    display={display}
                    projectId={projectId}
                    instanceName={instanceName}
                    environmentName={environmentName}
                    protectionTier={protectionTier}
                    reconciling={reconcilingId === item.id}
                    onReconcile={onReconcile}
                  />
                </div>
              )}
            </div>
          </InlineAlert>
        );
      })}
    </div>
  );
}
