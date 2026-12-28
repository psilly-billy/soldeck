// @vitest-environment jsdom
/**
 * Domains on the load balancer: typed in a service's settings ("Edit configuration"), and shown on
 * the service page with the address to point each domain at and how far its certificate is.
 */
import { afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import type { ReactNode } from 'react';
import type { WorkspaceValue } from '../apps/web/src/components/workspace/workspace-context';
import type { WorkspaceResource } from '../apps/web/src/components/workspace/model';

const workspaceState: { current: WorkspaceValue } = { current: null as unknown as WorkspaceValue };

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspaceState.current,
}));
vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => <a href={href} {...props}>{children}</a>,
}));

import { ResourceFormSheet } from '../apps/web/src/components/workspace/resource-form-sheet';
import { ProjectAccessProvider, resetProjectAccessCache } from '../apps/web/src/components/project-access';
import { LoadBalancerDomainsPanel } from '../apps/web/src/components/services/load-balancer-domains';
import { buildSpec, formDomains, initialValues, validate } from '../apps/web/src/components/workspace/resource-form-model';
import { LOAD_BALANCER_PERMISSION } from '../packages/core/src/gcp-permissions';
import { accessAnswer, allBut, deniedReason } from './project-access-fixtures';

const specOf = (name: string, spec: Record<string, unknown> = {}) => ({
  name, port: 8080, cpuPreset: '1', memoryPreset: '512Mi', minInstances: 0, maxInstances: 3, computeDriver: 'cloud_run', ingress: 'public', ...spec,
});

/** What the signed-in account may do in the project: everything unless `granted` says otherwise. */
function access(granted?: string[]) {
  vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) =>
    String(input).includes('/access') ? Response.json(accessAnswer({ granted, projectId: 'p' })) : Response.json({})));
}

function renderForm(spec: Record<string, unknown>) {
  const site = {
    id: 'svc-site', organizationId: 'org-1', environmentId: 'env-1', resourceType: 'service', name: 'site', computeDriver: 'cloud_run',
    consoleUrl: null, status: 'healthy', spec: specOf('site', spec), createdAt: '2026-12-01T00:00:00.000Z', updatedAt: '2026-12-01T00:00:00.000Z',
  } as unknown as WorkspaceResource['managed'] & object;
  const resource: WorkspaceResource = {
    key: 'managed:svc-site', id: 'svc-site', origin: 'managed', kind: 'service', name: 'site', region: 'us-central1',
    status: 'healthy', statusLabel: 'Live', tone: 'success', provisioned: true, busy: false, lastError: null, consoleUrl: null,
    managed: site, updatedAt: '2026-12-01T00:00:00.000Z',
  };
  const saveResource = vi.fn(async (_kind: string, _spec: Record<string, unknown>) => {});
  workspaceState.current = {
    target: { id: 'target-1', organizationId: 'org-1', projectId: 'p', displayName: 'P', defaultRegion: 'us-central1', status: 'healthy', diagnostics: [] },
    environment: { id: 'env-1', organizationId: 'org-1', applicationId: 'app-1', cloudTargetId: 'target-1', name: 'dev', protectionTier: 'standard' },
    protectedEnvironment: false, managed: [site], external: [], locked: false, lockReason: null, saveResource, closeForm: vi.fn(),
    liveDatabaseStates: {}, form: { kind: 'service', resource },
  } as unknown as WorkspaceValue;
  render(<ProjectAccessProvider cloudTargetId="target-1" project="P"><ResourceFormSheet /></ProjectAccessProvider>);
  return saveResource;
}

function submit() {
  fireEvent.submit(screen.getByRole('button', { name: /Create Service|Save changes/ }).closest('form')!);
}

beforeEach(() => {
  if (!HTMLElement.prototype.scrollTo) HTMLElement.prototype.scrollTo = () => {};
});

afterEach(() => {
  cleanup();
  resetProjectAccessCache();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
  vi.useRealTimers();
});

describe('the form model', () => {
  test('reads the domains one per line or separated by commas and spaces, lowercase, each once', () => {
    expect(formDomains(' WWW.example.com\nexample.com, www.example.com  api.example.com\n')).toEqual(['www.example.com', 'example.com', 'api.example.com']);
    expect(formDomains(' \n ')).toEqual([]);
  });

  test('always sends the domains, so clearing the field removes them, and the zone only with a domain', () => {
    const values = initialValues(undefined, specOf('site', { domains: ['example.com', 'www.example.com'], dnsZone: 'example-zone' }));
    expect(values).toMatchObject({ domains: 'example.com\nwww.example.com', dnsZone: 'example-zone' });
    expect(buildSpec('service', values)).toMatchObject({ domains: ['example.com', 'www.example.com'], dnsZone: 'example-zone' });
    const cleared = buildSpec('service', { ...values, domains: '' });
    expect(cleared.domains).toEqual([]);
    expect(cleared).not.toHaveProperty('dnsZone');
    // An Internal service can have none: the load balancer could not reach it.
    const internal = buildSpec('service', { ...values, exposure: 'internal' });
    expect(internal.domains).toEqual([]);
    expect(internal).not.toHaveProperty('dnsZone');
  });

  test('names the first problem before anything leaves the browser', () => {
    const values = initialValues(undefined, specOf('site'));
    expect(validate('service', { ...values, domains: 'example.com' })).toBeNull();
    expect(validate('service', { ...values, domains: 'https://example.com' })).toContain('"https://example.com" is not a domain name Soldeck can use.');
    expect(validate('service', { ...values, domains: 'a.com b.com c.com d.com e.com f.com' })).toBe('List up to 5 domains for this service.');
    expect(validate('service', { ...values, domains: 'example.com', dnsZone: 'example.com' })).toContain('Enter the name of a Cloud DNS zone in this project');
    expect(validate('service', { ...values, domains: 'example.com', dnsZone: 'example-com' })).toBeNull();
  });
});

describe('Settings: the domains of a service', () => {
  beforeEach(() => access());

  test('says what the first domain costs, offers the zone only once a domain is typed, and sends both', async () => {
    const saveResource = renderForm({});
    const field = await screen.findByTestId('service-domains') as HTMLTextAreaElement;
    await waitFor(() => expect(field.disabled).toBe(false));
    expect(field.closest('label')!.textContent).toContain('costs about $18 a month for the whole project however many domains use it');
    expect(screen.queryByTestId('service-dns-zone')).toBeNull();
    fireEvent.change(field, { target: { value: 'Example.com\nwww.example.com' } });
    fireEvent.change(screen.getByTestId('service-dns-zone'), { target: { value: 'example-zone' } });
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0][1]).toMatchObject({ domains: ['example.com', 'www.example.com'], dnsZone: 'example-zone' });
  });

  test('keeps the domains on an unrelated edit, and an Internal service says why it can have none', async () => {
    const saveResource = renderForm({ domains: ['example.com'] });
    fireEvent.change(screen.getByLabelText(/^Maximum instances/), { target: { value: '5' } });
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0][1]).toMatchObject({ domains: ['example.com'], maxInstances: 5 });

    const reach = screen.getByRole('group', { name: 'Who can reach it' });
    fireEvent.click(within(reach).getByRole('radio', { name: /^Internal/ }));
    expect(screen.queryByTestId('service-domains')).toBeNull();
    expect(screen.getByTestId('domains-internal').textContent).toContain('An Internal service cannot have a domain');
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(2));
    expect(saveResource.mock.calls[1][1]).toMatchObject({ domains: [] });
  });

  test('is disabled with the exact permission sentence when the account may not create a load balancer', async () => {
    access(allBut(LOAD_BALANCER_PERMISSION));
    renderForm({});
    await waitFor(() => expect(screen.getByTestId('domains-denied').textContent).toBe(deniedReason(LOAD_BALANCER_PERMISSION, 'P')));
    expect((screen.getByTestId('service-domains') as HTMLTextAreaElement).disabled).toBe(true);
  });

  test('stays usable without that permission for a service that has a domain, so one can be removed', async () => {
    access(allBut(LOAD_BALANCER_PERMISSION));
    const saveResource = renderForm({ domains: ['example.com'] });
    const field = await screen.findByTestId('service-domains') as HTMLTextAreaElement;
    await waitFor(() => expect(field.disabled).toBe(false));
    expect(screen.queryByTestId('domains-denied')).toBeNull();
    fireEvent.change(field, { target: { value: '' } });
    submit();
    await waitFor(() => expect(saveResource).toHaveBeenCalledTimes(1));
    expect(saveResource.mock.calls[0][1]).toMatchObject({ domains: [] });
  });
});

describe('the service page panel', () => {
  const answer = (overrides: Record<string, unknown> = {}) => ({
    address: '203.0.113.7', dnsZone: null, waitingForChange: [], observedAt: '2026-12-28T10:00:00.000Z',
    consoleUrl: 'https://console.cloud.google.com/net-services/loadbalancing/list/loadBalancers?project=p',
    domains: [
      { domain: 'example.com', certificate: 'active', detail: null },
      { domain: 'www.example.com', certificate: 'waiting_for_dns', detail: 'Google does not see this domain pointing at the load balancer yet.' },
    ],
    ...overrides,
  });

  function stub(respond: () => Response) {
    const urls: string[] = [];
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => { urls.push(String(input)); return respond(); }));
    return urls;
  }

  test('shows the address to point each domain at and how far each certificate is', async () => {
    const urls = stub(() => Response.json(answer()));
    render(<LoadBalancerDomainsPanel resourceId="svc-1" disconnected={false} />);
    expect((await screen.findByTestId('load-balancer-address')).textContent).toBe('203.0.113.7');
    expect(urls[0]).toBe('/api/services/managed/svc-1/load-balancer');
    expect(screen.getByTestId('load-balancer-dns').textContent).toContain('create an A record for the domain that points at:');
    const rows = screen.getAllByTestId('load-balancer-domain');
    expect(rows.map(row => row.textContent)).toEqual([
      expect.stringMatching(/^example\.comHTTPS ready$/),
      expect.stringContaining('www.example.comWaiting for DNSGoogle does not see this domain pointing at the load balancer yet.'),
    ]);
    expect(screen.getByRole('link', { name: /Load balancers/ }).getAttribute('href')).toContain('loadBalancers?project=p');
  });

  test('says where Soldeck keeps the records when the service names a Cloud DNS zone', async () => {
    stub(() => Response.json(answer({ dnsZone: 'example-zone' })));
    render(<LoadBalancerDomainsPanel resourceId="svc-1" disconnected={false} />);
    expect((await screen.findByTestId('load-balancer-dns')).textContent).toContain('Soldeck keeps the DNS records of these domains in the Cloud DNS zone example-zone.');
  });

  test('names a domain that waits for a change, and says so when the service has none', async () => {
    stub(() => Response.json(answer({ address: null, domains: [], waitingForChange: ['new.example.com'] })));
    render(<LoadBalancerDomainsPanel resourceId="svc-1" disconnected={false} />);
    expect((await screen.findByTestId('load-balancer-waiting')).textContent).toContain('new.example.com is saved on this service and not created yet.');
    expect(screen.queryByTestId('load-balancer-none')).toBeNull();
    cleanup();
    stub(() => Response.json(answer({ address: null, domains: [] })));
    render(<LoadBalancerDomainsPanel resourceId="svc-2" disconnected={false} />);
    expect((await screen.findByTestId('load-balancer-none')).textContent).toBe('This service has no domain.');
  });

  test('is left out for a service Soldeck did not create, and shows Google\'s refusal in its own words', async () => {
    stub(() => Response.json({ error: 'Service not found.', code: 'not_found' }, { status: 404 }));
    const { container } = render(<LoadBalancerDomainsPanel resourceId="svc-1" disconnected={false} />);
    await waitFor(() => expect(container.querySelector('[data-testid="load-balancer-domains"]')).toBeNull());
    cleanup();
    stub(() => Response.json({ error: 'The Compute Engine API is turned off in this project.', code: 'forbidden' }, { status: 403 }));
    render(<LoadBalancerDomainsPanel resourceId="svc-1" disconnected={false} />);
    expect((await screen.findByRole('alert')).textContent).toContain('The Compute Engine API is turned off in this project.');
  });
});
