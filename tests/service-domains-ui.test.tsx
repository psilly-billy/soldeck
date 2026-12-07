// @vitest-environment jsdom
// @vitest-environment-options {"url":"https://soldeck.example"}

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ServiceDomainsResponse } from '../packages/core/src';
import { ServiceDomainsPanel } from '../apps/web/src/components/services/service-domains';

const baseResponse: ServiceDomainsResponse = {
  mappings: [
    {
      domain: 'example.com',
      uid: 'uid-apex-1',
      serviceName: 'billing-api',
      generation: 1,
      observedGeneration: 1,
      state: 'pending',
      conditions: [
        { type: 'Ready', status: 'False', reason: 'CertificatePending', message: 'Waiting for DNS propagation.' },
      ],
      records: [
        { type: 'A', rrdata: '216.239.32.21' },
        { name: 'www', type: 'CNAME', rrdata: 'ghs.googlehosted.com.' },
      ],
    },
  ],
  observedAt: '2026-12-02T16:00:00.000Z',
  complete: true,
  capability: {
    supported: true,
    canMutate: true,
    reason: null,
    protectedEnvironmentName: 'production',
  },
  consoleUrl: 'https://console.cloud.google.com/run/domains?project=example-project',
  loadBalancerConsoleUrl: 'https://console.cloud.google.com/net-services/loadbalancing/list/loadBalancers?project=example-project',
};

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('ServiceDomainsPanel', () => {
  it('renders DNS records without synthesizing @, copies rrdata, and enforces Protected create confirmation', async () => {
    const writeText = vi.fn(async () => {});
    Object.assign(navigator, { clipboard: { writeText } });
    const posts: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input, init) => {
      if (init?.method === 'POST') {
        const body = JSON.parse(String(init.body));
        posts.push(body);
        return Response.json({
          outcome: 'accepted',
          correlationId: 'corr-1',
          mapping: { ...baseResponse.mappings[0], domain: body.domain, state: 'pending' },
        }, { status: 201 });
      }
      return Response.json(baseResponse);
    }));

    render(<ServiceDomainsPanel origin="managed" resourceId="svc-1" projectId="example-project" provisioned disconnected={false} />);
    expect(await screen.findByText('example.com')).toBeTruthy();
    expect(screen.getByText('Not returned by GCP (apex / zone root)')).toBeTruthy();
    expect(screen.getByText('216.239.32.21')).toBeTruthy();
    expect(screen.getByText(/Waiting for DNS propagation/)).toBeTruthy();

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Copy A record 216.239.32.21' }));
    });
    expect(writeText).toHaveBeenCalledWith('216.239.32.21');

    fireEvent.click(screen.getByRole('button', { name: 'Map domain' }));
    const createBtn = screen.getByRole<HTMLButtonElement>('button', { name: 'Create domain mapping' });
    expect(createBtn.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Domain name'), { target: { value: 'api.example.com' } });
    fireEvent.click(screen.getByRole('checkbox'));
    expect(createBtn.disabled).toBe(true); // Still needs Protected environment name!

    fireEvent.change(screen.getByLabelText('Type production to confirm domain mapping'), { target: { value: 'production' } });
    expect(createBtn.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(createBtn);
    });
    expect(posts[0]).toEqual({ domain: 'api.example.com', confirmed: true, confirmationText: 'production' });
    expect(await screen.findByText(/TLS certificate provisioning continues in GCP/)).toBeTruthy();
  });

  it('requires exact domain and Protected confirmation before removing a mapping and preserves service/DNS notice', async () => {
    const deletes: Array<Record<string, unknown>> = [];
    vi.stubGlobal('fetch', vi.fn(async (_input, init) => {
      if (init?.method === 'DELETE') {
        deletes.push(JSON.parse(String(init.body)));
        return Response.json({ outcome: 'accepted', correlationId: 'corr-2', domain: 'example.com', uid: 'uid-apex-1' }, { status: 202 });
      }
      return Response.json(baseResponse);
    }));

    render(<ServiceDomainsPanel origin="managed" resourceId="svc-1" projectId="example-project" provisioned disconnected={false} />);
    await screen.findByText('example.com');

    fireEvent.click(screen.getByRole('button', { name: 'Remove mapping' }));
    expect(screen.getByText(/Your Cloud Run service and DNS records at your DNS provider remain untouched/)).toBeTruthy();
    const confirmDelete = screen.getByRole<HTMLButtonElement>('button', { name: 'Confirm remove mapping' });
    expect(confirmDelete.disabled).toBe(true);

    fireEvent.change(screen.getByLabelText('Type example.com to confirm removal'), { target: { value: 'example.com' } });
    expect(confirmDelete.disabled).toBe(true);
    fireEvent.change(screen.getByLabelText('Type production to confirm domain removal'), { target: { value: 'production' } });
    expect(confirmDelete.disabled).toBe(false);

    await act(async () => {
      fireEvent.click(confirmDelete);
    });
    expect(deletes[0]).toEqual({
      expectedUid: 'uid-apex-1',
      domainConfirmation: 'example.com',
      confirmationText: 'production',
    });
    expect(await screen.findByText(/Removal requested for example.com/)).toBeTruthy();
  });

  it('keeps Console and Load Balancer links visible on error and hides mutations when not allowed or unsupported', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({ error: 'Provider unavailable.' }, { status: 502 })));

    render(<ServiceDomainsPanel origin="external" resourceId="svc-2" projectId="example-project" provisioned disconnected={false} />);
    expect(await screen.findByText('Provider unavailable.')).toBeTruthy();
    expect(screen.getByRole('link', { name: /Cloud Run Domains/ }).getAttribute('href')).toContain('run/domains?project=example-project');
    expect(screen.getByRole('link', { name: /Global Load Balancer/ }).getAttribute('href')).toContain('loadBalancers?project=example-project');
    expect(screen.queryByRole('button', { name: 'Map domain' })).toBeNull();
  });

  it('invalidates removal confirmation when a refresh replaces the mapping UID', async () => {
    let fetchCount = 0;
    const deletes: unknown[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_url: string, init?: RequestInit) => {
      if (init?.method === 'DELETE') {
        deletes.push(JSON.parse(String(init.body)));
        return Response.json({ outcome: 'accepted' }, { status: 202 });
      }
      fetchCount += 1;
      const uid = fetchCount === 1 ? 'uid-apex-1' : 'uid-apex-2';
      return Response.json({
        ...baseResponse,
        mappings: [{ ...baseResponse.mappings[0], uid }],
      });
    }));

    render(<ServiceDomainsPanel origin="managed" resourceId="svc-1" projectId="example-project" provisioned disconnected={false} />);
    await screen.findByText('example.com');

    fireEvent.click(screen.getByRole('button', { name: 'Remove mapping' }));
    fireEvent.change(screen.getByLabelText('Type example.com to confirm removal'), { target: { value: 'example.com' } });
    fireEvent.change(screen.getByLabelText('Type production to confirm domain removal'), { target: { value: 'production' } });

    await act(async () => {
      fireEvent.click(screen.getByRole('button', { name: 'Refresh' }));
    });

    expect(await screen.findByText(/changed or was replaced during refresh/i)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Confirm remove mapping' })).toBeNull();
    expect(deletes).toHaveLength(0);
  });

  it('rejects malformed mapping entries gracefully while keeping Console links visible', async () => {
    vi.stubGlobal('fetch', vi.fn(async () => Response.json({
      ...baseResponse,
      mappings: [{ domain: 'broken.example.com', serviceName: 'api', state: 'pending' }],
    })));

    render(<ServiceDomainsPanel origin="managed" resourceId="svc-1" projectId="example-project" provisioned disconnected={false} />);
    expect(await screen.findByText(/Unexpected response while loading custom domain mappings/)).toBeTruthy();
    expect(screen.getByRole('link', { name: /Cloud Run Domains/ }).getAttribute('href')).toContain('run/domains?project=example-project');
  });
});
