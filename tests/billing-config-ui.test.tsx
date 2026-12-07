// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { BillingConfigForm } from '../apps/web/src/components/workspace/billing-config-form';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('BillingConfigForm', () => {
  it('saves config via PUT without querying BigQuery and supports Clear via DELETE', async () => {
    const calls: Array<{ url: string; method?: string; body?: unknown }> = [];
    vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
      calls.push({ url, method: init?.method, body: init?.body ? JSON.parse(String(init.body)) : undefined });
      return Response.json({
        cloudTargetId: 'target-1',
        config: init?.method === 'DELETE'
          ? null
          : { billingProjectId: 'billing-proj', datasetId: 'billing_ds', tableName: 'gcp_billing_export_v1_01', revision: 'rev-2', updatedAt: '', updatedBy: 'admin' },
      });
    }));

    const onUpdated = vi.fn();
    const onSuggestRefresh = vi.fn();
    const { rerender } = render(
      <BillingConfigForm
        targetId="target-1"
        config={null}
        disconnected={false}
        onUpdated={onUpdated}
        onSuggestRefresh={onSuggestRefresh}
      />,
    );

    fireEvent.change(screen.getByLabelText('Billing export project ID'), { target: { value: 'billing-proj' } });
    fireEvent.change(screen.getByLabelText('BigQuery dataset ID'), { target: { value: 'billing_ds' } });
    fireEvent.change(screen.getByLabelText('Export table name'), { target: { value: 'gcp_billing_export_v1_01' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Save export config' }));
    });

    expect(calls[0]).toEqual({
      url: '/api/cloud-targets/target-1/billing-config',
      method: 'PUT',
      body: { billingProjectId: 'billing-proj', datasetId: 'billing_ds', tableName: 'gcp_billing_export_v1_01' },
    });
    expect(await screen.findByText(/No BigQuery query was executed yet/)).toBeTruthy();

    rerender(
      <BillingConfigForm
        targetId="target-1"
        config={{ billingProjectId: 'billing-proj', datasetId: 'billing_ds', tableName: 'gcp_billing_export_v1_01', revision: 'rev-2', updatedAt: '', updatedBy: 'admin' }}
        disconnected={false}
        onUpdated={onUpdated}
        onSuggestRefresh={onSuggestRefresh}
      />,
    );

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Clear config' }));
    });
    expect(calls[1]).toEqual({ url: '/api/cloud-targets/target-1/billing-config', method: 'DELETE', body: undefined });
  });
});
