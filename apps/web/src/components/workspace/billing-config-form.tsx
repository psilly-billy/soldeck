'use client';

import { useEffect, useState, type FormEvent } from 'react';
import { LoaderCircle, Save, Trash2 } from 'lucide-react';
import type { BillingExportConfig, CloudTargetBilling } from '@soldeck/core';
import { Button } from '@/components/ui/button';
import { GatedButton } from '@/components/ui/gated-button';
import { Input } from '@/components/ui/input';
import { InlineAlert, Panel } from './primitives';
import { billingRequestJson } from './billing-model';

export function BillingConfigForm({
  targetId,
  config,
  disconnected,
  onUpdated,
  onSuggestRefresh,
}: {
  targetId: string;
  config: BillingExportConfig | null;
  disconnected: boolean;
  onUpdated: (billing: CloudTargetBilling) => void;
  onSuggestRefresh: () => void;
}) {
  const [billingProjectId, setBillingProjectId] = useState(config?.billingProjectId ?? '');
  const [datasetId, setDatasetId] = useState(config?.datasetId ?? '');
  const [tableName, setTableName] = useState(config?.tableName ?? '');
  const [saving, setSaving] = useState(false);
  const [clearing, setClearing] = useState(false);
  const [error, setError] = useState('');
  const [savedNotice, setSavedNotice] = useState(false);

  useEffect(() => {
    setBillingProjectId(config?.billingProjectId ?? '');
    setDatasetId(config?.datasetId ?? '');
    setTableName(config?.tableName ?? '');
    setError('');
  }, [targetId, config?.revision, config?.billingProjectId, config?.datasetId, config?.tableName]);

  useEffect(() => {
    setSavedNotice(false);
  }, [targetId]);

  const busy = saving || clearing;
  const disabled = disconnected || busy;
  // The export settings live in Soldeck only, so only a disconnected project blocks them.
  const blockedReason = disconnected ? 'Reconnect this GCP project from Projects to change the billing export settings.' : null;

  async function handleSave(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    if (disabled) return;
    setSaving(true);
    setError('');
    setSavedNotice(false);
    try {
      const updated = await billingRequestJson<CloudTargetBilling>(
        `/api/cloud-targets/${encodeURIComponent(targetId)}/billing-config`,
        {
          method: 'PUT',
          body: JSON.stringify({
            billingProjectId: billingProjectId.trim(),
            datasetId: datasetId.trim(),
            tableName: tableName.trim(),
          }),
        },
      );
      onUpdated(updated);
      setSavedNotice(true);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not save BigQuery billing export configuration.');
    } finally {
      setSaving(false);
    }
  }

  async function handleClear() {
    if (disabled || !config) return;
    setClearing(true);
    setError('');
    setSavedNotice(false);
    try {
      const updated = await billingRequestJson<CloudTargetBilling>(
        `/api/cloud-targets/${encodeURIComponent(targetId)}/billing-config`,
        { method: 'DELETE' },
      );
      onUpdated(updated);
    } catch (err) {
      setError(err instanceof Error ? err.message : 'Could not clear billing export configuration.');
    } finally {
      setClearing(false);
    }
  }

  return (
    <Panel className="grid gap-4 p-5">
      <div className="grid gap-1">
        <h3 className="text-sm font-semibold text-foreground">BigQuery billing export table</h3>
        <p className="text-xs text-muted-foreground">
          Optional. Saving stores the table reference without querying BigQuery; click Refresh actual costs afterward to query spend.
        </p>
      </div>

      {blockedReason && <p className="text-xs text-muted-foreground">{blockedReason}</p>}

      <form onSubmit={event => void handleSave(event)} className="grid gap-3 text-xs sm:grid-cols-3">
        <label className="grid gap-1 font-medium text-foreground">
          <span>Billing export project ID</span>
          <Input
            aria-label="Billing export project ID"
            placeholder="my-billing-project"
            value={billingProjectId}
            disabled={disabled}
            className="font-mono text-xs"
            onChange={event => setBillingProjectId(event.target.value)}
          />
        </label>
        <label className="grid gap-1 font-medium text-foreground">
          <span>BigQuery dataset ID</span>
          <Input
            aria-label="BigQuery dataset ID"
            placeholder="billing_export"
            value={datasetId}
            disabled={disabled}
            className="font-mono text-xs"
            onChange={event => setDatasetId(event.target.value)}
          />
        </label>
        <label className="grid gap-1 font-medium text-foreground">
          <span>Export table name</span>
          <Input
            aria-label="Export table name"
            placeholder="gcp_billing_export_v1_XXXXXX"
            value={tableName}
            disabled={disabled}
            className="font-mono text-xs"
            onChange={event => setTableName(event.target.value)}
          />
        </label>

        <div className="flex flex-wrap items-center gap-2 sm:col-span-3">
          <GatedButton
            type="submit"
            size="sm"
            reason={blockedReason}
            disabled={disabled || !billingProjectId.trim() || !datasetId.trim() || !tableName.trim()}
          >
            {saving ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Save className="size-3.5" aria-hidden="true" />}
            Save export config
          </GatedButton>
          {config && (
            <GatedButton type="button" size="sm" variant="outline" reason={blockedReason} disabled={disabled} onClick={() => void handleClear()}>
              {clearing ? <LoaderCircle className="size-3.5 animate-spin" aria-hidden="true" /> : <Trash2 className="size-3.5" aria-hidden="true" />}
              Clear config
            </GatedButton>
          )}
        </div>
      </form>

      {savedNotice && (
        <InlineAlert tone="success" title="Export configuration saved">
          <div className="flex flex-wrap items-center gap-3">
            <span>Table reference saved. No BigQuery query was executed yet.</span>
            <Button type="button" size="xs" variant="outline" onClick={onSuggestRefresh}>
              Refresh actual costs
            </Button>
          </div>
        </InlineAlert>
      )}

      {error && <InlineAlert tone="danger" title="Configuration error">{error}</InlineAlert>}
    </Panel>
  );
}
