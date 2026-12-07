// @vitest-environment jsdom
import type { ReactElement } from 'react';
import { act, cleanup, fireEvent, render as baseRender, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  AppRouterContext, type AppRouterInstance,
} from '../apps/web/node_modules/next/dist/shared/lib/app-router-context.shared-runtime';

const refresh = vi.fn();
const router: AppRouterInstance = {
  back: vi.fn(), forward: vi.fn(), refresh, push: vi.fn(), replace: vi.fn(), prefetch: vi.fn(), bfcacheId: 'test',
};
const render = (ui: ReactElement) => baseRender(<AppRouterContext.Provider value={router}>{ui}</AppRouterContext.Provider>);
const notify = vi.fn();
const workspace = () => ({
  target: { id: '11111111-1111-4111-8111-111111111111', projectId: 'shop-prod', displayName: 'Sandbox' },
  notify,
});
vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({ useWorkspace: () => workspace() }));
vi.mock('@/components/workspace/workspace-context', () => ({ useWorkspace: () => workspace() }));

import { ProjectNameEditor, projectNameProblem } from '../apps/web/src/components/workspace/project-name-editor';

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

describe('Project name in Soldeck (L9)', () => {
  it('validates like the server', () => {
    expect(projectNameProblem('')).toBe('Enter a name.');
    expect(projectNameProblem('x'.repeat(81))).toMatch(/at most 80/);
    expect(projectNameProblem('-bad')).toMatch(/Start with a letter/);
    expect(projectNameProblem(' Shop (prod) ')).toBeNull();
  });

  it('renames through PATCH /api/cloud-targets/{id} and refreshes the page', async () => {
    const fetchMock = vi.fn(async () => Response.json({ id: 'x', displayName: 'Shop prod' }));
    vi.stubGlobal('fetch', fetchMock);
    render(<ProjectNameEditor />);
    expect(screen.getByText('Sandbox')).toBeTruthy();
    fireEvent.click(screen.getByRole('button', { name: /Rename/ }));
    const input = screen.getByLabelText('New name');
    fireEvent.change(input, { target: { value: '' } });
    expect((screen.getByRole('button', { name: 'Save' }) as HTMLButtonElement).disabled).toBe(true);
    expect(screen.getByText('Enter a name.')).toBeTruthy();
    fireEvent.change(input, { target: { value: '  Shop prod ' } });
    await act(async () => { fireEvent.click(screen.getByRole('button', { name: 'Save' })); });
    const [url, init] = fetchMock.mock.calls[0] as unknown as [string, RequestInit];
    expect(url).toBe('/api/cloud-targets/11111111-1111-4111-8111-111111111111');
    expect(init.method).toBe('PATCH');
    expect(JSON.parse(String(init.body))).toEqual({ displayName: 'Shop prod' });
    expect(refresh).toHaveBeenCalled();
    expect(screen.getByText('Shop prod')).toBeTruthy();
  });

  it('never gates Rename (it changes only Soldeck records), except while the project is disconnected', () => {
    render(<ProjectNameEditor />);
    expect(document.querySelector('[data-gated]')).toBeNull();
    cleanup();
    render(<ProjectNameEditor disconnected />);
    expect(document.querySelector('[data-gated]')?.getAttribute('title')).toBe('Reconnect this GCP project from Projects to rename it.');
  });
});
