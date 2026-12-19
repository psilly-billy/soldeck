// @vitest-environment jsdom
// The pages for "Review changes to resources before they are applied": the choice when an environment is
// created, and how a waiting change is approved (Protected types the name, Standard clicks).
import { act, cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { StructuralChange } from '../packages/core/src/index';
import { OUTSIDE_CHANGES_REVIEW_NOTE } from '../packages/core/src/managed-resources';
import { liveItemFromChange, liveItemFromOwnershipChange } from '../apps/web/src/components/workspace/model';
import { NewEnvironmentDialog } from '../apps/web/src/components/workspace/new-environment-dialog';
import { LiveItemDetail } from '../apps/web/src/components/workspace/live-activity';
import { PreviewSummary } from '../apps/web/src/components/services/ownership-change-sheet';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

const change = (overrides: Partial<StructuralChange> = {}): StructuralChange => ({
  id: 'chg-1', organizationId: 'org', environmentId: 'env', resourceId: 'svc-1', action: 'plan_apply',
  status: 'awaiting_confirmation', diffSummary: { toAdd: 1, toChange: 0, toDestroy: 0 },
  planOutput: '+ Create Service checkout', confirmedAt: null, errorMessage: null,
  createdAt: '2026-12-09T10:00:00Z', completedAt: null, ...overrides,
});
const lookup = () => ({ name: 'checkout', kind: 'service' as const });

describe('approving a waiting change', () => {
  it('asks a Standard environment that reviews changes for one click, with no typed name', () => {
    const item = liveItemFromChange(change(), lookup, { name: 'default', protectionTier: 'standard', reviewChanges: true });
    expect(item.phase).toBe('needs_confirmation');
    expect(item.steps.map(step => step.label)).toContain('Approval');
    expect(item.confirmation).toMatchObject({ phrase: null, actionLabel: 'Apply change' });
    expect(item.confirmation?.prompt).toMatch(/Nothing has changed in Google Cloud yet/);
  });

  it('says a change waits because it undoes something changed outside Soldeck, in an environment that does not review changes', () => {
    const planOutput = `${OUTSIDE_CHANGES_REVIEW_NOTE}
~ Update Service checkout
Service checkout: the variable NODE_ENV was changed outside Soldeck.`;
    const item = liveItemFromChange(change({ planOutput }), lookup, { name: 'dev', protectionTier: 'standard', reviewChanges: false });
    expect(item.phase).toBe('needs_confirmation');
    expect(item.steps.map(step => step.label)).toContain('Approval');
    expect(item.confirmation).toMatchObject({ phrase: null, actionLabel: 'Apply change' });
    expect(item.confirmation?.prompt).toMatch(/changed outside Soldeck, so it waits for you in every environment/);
    expect(item.confirmation?.prompt).not.toMatch(/reviews changes to resources/);
    expect(item.detail).toContain(OUTSIDE_CHANGES_REVIEW_NOTE);
  });

  it('still asks a Protected environment for its name', () => {
    const item = liveItemFromChange(change(), lookup, { name: 'prod', protectionTier: 'protected' });
    expect(item.confirmation).toMatchObject({ phrase: 'prod' });
  });

  it('shows the records bucket step as a setup step', () => {
    const item = liveItemFromChange(change({ awaitingSetup: true, diffSummary: { toAdd: 0, toChange: 0, toDestroy: 0 } }),
      lookup, { name: 'default', protectionTier: 'standard', reviewChanges: true });
    expect(item.detailLabel).toBe('Setup needed before the preview');
    expect(item.confirmation).toMatchObject({ phrase: null, actionLabel: 'Create records bucket and preview' });
  });

  it('shows what confirming an adoption sets up first', () => {
    const item = liveItemFromOwnershipChange({
      id: 'own-1', action: 'adopt', status: 'awaiting_confirmation', createdAt: '2026-12-09T10:00:00Z', completedAt: null,
      errorMessage: null, identity: { projectId: 'p', region: 'us-central1', nativeName: 'api' },
      preview: { identity: { projectId: 'p', region: 'us-central1', nativeName: 'api' }, stateAddress: 'google_cloud_run_v2_service.adopted',
        dependencies: [], limitations: [], canConfirm: true, imports: 1, forgets: 0,
        diff: { toCreate: 0, toUpdate: 0, toDestroy: 0, toReplace: 0 }, setupOnConfirm: 'Soldeck first creates its records bucket.' },
    } as never, { name: 'default', protectionTier: 'standard' });
    expect(item.detail).toContain('Soldeck first creates its records bucket.');
  });

  it('shows what confirming an adoption sets up first in the adoption sheet too', () => {
    render(<PreviewSummary action="adopt" preview={{
      identity: { projectId: 'p', region: 'us-central1', nativeName: 'api' }, stateAddress: 'google_cloud_run_v2_service.adopted',
      dependencies: [], limitations: [], canConfirm: true, imports: 1, forgets: 0,
      diff: { toCreate: 0, toUpdate: 0, toDestroy: 0, toReplace: 0 }, setupOnConfirm: 'Soldeck first creates its records bucket.',
    } as never} />);
    expect(screen.getByText('Soldeck first creates its records bucket.')).toBeTruthy();
    expect(screen.getByText('Setup when you confirm')).toBeTruthy();
  });
});

describe('the approval of a change that creates several resources', () => {
  const planOutput = [
    '+ Create Secret shop-config',
    '+ Create Service shop-web',
    '  Memory: 512 MiB, Port: 8080, Ingress: all traffic (reachable from the internet)',
    '+ Create Service orders-api',
    '+ Create Database shop-db',
    '  PostgreSQL version: 16, Storage: 10 GB',
    'Plan: 4 to add, 0 to change, 0 to destroy.',
    'Approximate monthly cost:',
    '  Secret shop-config (new): no fixed charge. Each version kept costs about $0.06 a month; reading the value is charged by use.',
    '  Database shop-db (new): about $9 a month.',
    '  Fixed charges of all resources in this environment: about $9 a month.',
    "  Approximate, from Google's list prices of 2026-11-01 for europe-west1, in US dollars. Prices differ by region.",
  ].join('\n');
  const waiting = () => liveItemFromChange(
    change({ planOutput, diffSummary: { toAdd: 4, toChange: 0, toDestroy: 0 }, previewToken: '00000000-0000-4000-8000-000000000001' }),
    () => ({ name: 'shop-web', kind: 'service' as const }), { name: 'default', protectionTier: 'standard', reviewChanges: true });
  const managed = [
    { resourceType: 'service', name: 'shop-web', spec: { ingress: 'public', allowUnauthenticated: true } },
    { resourceType: 'service', name: 'orders-api', spec: { ingress: 'public' } },
  ] as never[];

  it('says in its heading that it touches more than one resource', () => {
    expect(waiting().title).toBe('Create Service shop-web and 3 other resources');
  });

  it('leads with a plain summary, cost total included, and shows the whole preview with no scroll edge', () => {
    render(<LiveItemDetail item={waiting()} managed={managed} />);
    const summary = screen.getByRole('region', { name: 'What this change does' });
    expect(screen.getByRole('heading', { name: 'What this change does' })).toBeTruthy();
    expect(summary.textContent).toContain('Creates 4: Secret shop-config, Service shop-web, Service orders-api, Database shop-db');
    expect(summary.textContent).toContain('Reachable from the internet: shop-web (anyone, no sign-in needed), orders-api (sign-in required)');
    expect(summary.textContent).toContain('Fixed charges of all resources in this environment: about $9 a month.');
    expect(summary.textContent).toContain('Database shop-db (new): about $9 a month.');
    const preview = screen.getByLabelText(/^Preview of changes for /);
    expect(preview.className).toContain('max-h-none');
    expect(preview.className).not.toContain('max-h-60');
  });

  it('keeps a summary off a change that does not wait for approval', () => {
    const item = { ...waiting(), confirmation: null, phase: 'succeeded' as const };
    render(<LiveItemDetail item={item} managed={managed} />);
    expect(screen.queryByRole('region', { name: 'What this change does' })).toBeNull();
  });
});

describe('creating an environment', () => {
  async function create(choose?: () => void) {
    const bodies: Record<string, unknown>[] = [];
    vi.stubGlobal('fetch', vi.fn(async (_input: string | URL, init?: RequestInit) => {
      bodies.push(JSON.parse(String(init?.body)));
      return Response.json({ id: 'env-new' }, { status: 201 });
    }));
    render(<NewEnvironmentDialog open onOpenChange={() => {}} targetId="target-1" projectId="example-project" onCreated={() => {}} />);
    const dialog = screen.getByRole('dialog');
    fireEvent.change(within(dialog).getByLabelText('Name'), { target: { value: 'qa' } });
    choose?.();
    await act(async () => {
      fireEvent.click(within(dialog).getByRole('button', { name: 'Create environment' }));
    });
    cleanup();
    return bodies[0];
  }

  it('explains Standard and Protected and reviews changes to resources by default', async () => {
    render(<NewEnvironmentDialog open onOpenChange={() => {}} targetId="target-1" projectId="example-project" onCreated={() => {}} />);
    expect(screen.getByRole('radio', { name: /Standard/ }).textContent).toMatch(/whether changes wait for you/);
    expect(screen.getByRole('radio', { name: /Protected/ }).textContent).toMatch(/type the environment name/);
    expect((screen.getByLabelText(/Review changes to resources before they are applied/) as HTMLInputElement).checked).toBe(true);
    cleanup();
    expect(await create()).toEqual({ name: 'qa', protectionTier: 'standard', reviewChanges: true });
  });

  it('sends the choice to apply without review, and Protected always reviews', async () => {
    expect(await create(() => fireEvent.click(screen.getByLabelText(/Review changes to resources before they are applied/))))
      .toEqual({ name: 'qa', protectionTier: 'standard', reviewChanges: false });
    expect(await create(() => {
      fireEvent.click(screen.getByLabelText(/Review changes to resources before they are applied/));
      fireEvent.click(screen.getByRole('radio', { name: /Protected/ }));
      expect((screen.getByLabelText(/Review changes to resources before they are applied/) as HTMLInputElement).disabled).toBe(true);
    })).toEqual({ name: 'qa', protectionTier: 'protected', reviewChanges: true });
  });
});
