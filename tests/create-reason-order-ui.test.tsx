// @vitest-environment jsdom
import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const workspace = vi.hoisted(() => ({ locked: true, lockReason: 'A change is being applied to this environment.' }));

vi.mock('../apps/web/src/components/workspace/workspace-context', () => ({
  useWorkspace: () => workspace,
}));
// The Google account check has not answered yet.
vi.mock('../apps/web/src/components/project-access', () => ({
  useProjectAccess: () => ({ gate: () => 'Checking what your Google account can do…' }),
}));

const { useCreateReason } = await import('../apps/web/src/components/workspace/resource-list');

describe('why creating a resource is blocked', () => {
  it('names the environment lock at once, before the Google account check has answered', () => {
    const { result } = renderHook(() => useCreateReason('service'));
    expect(result.current).toBe('A change is being applied to this environment.');
  });

  it('waits for the account check when nothing else blocks it', () => {
    workspace.locked = false;
    const { result } = renderHook(() => useCreateReason('service'));
    expect(result.current).toBe('Checking what your Google account can do…');
    workspace.locked = true;
  });
});
