// @vitest-environment jsdom
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { useArchitectureDrift } from '../apps/web/src/components/workspace/use-architecture-drift';

function Harness({ targetId }: { targetId?: string }) {
  const drift = useArchitectureDrift(targetId);
  return (
    <div>
      <span data-testid="status">{drift.status}</span>
      <span data-testid="count">{drift.items.length}</span>
      <span data-testid="error">{drift.error ?? ''}</span>
    </div>
  );
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('useArchitectureDrift', () => {
  it('follows pagination, deduplicates items, and reports partial when a later page fails', async () => {
    let call = 0;
    vi.stubGlobal('fetch', vi.fn(async () => {
      call += 1;
      if (call === 1) {
        return Response.json({
          items: [{ id: 'd-1', nativeName: 'svc-a' }, { id: 'd-1', nativeName: 'svc-a' }],
          nextCursor: 'cursor-2',
          latestComparison: null,
        });
      }
      return Response.json({ error: 'Database timeout' }, { status: 503 });
    }));

    render(<Harness targetId="target-1" />);
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('partial'));
    expect(screen.getByTestId('count').textContent).toBe('1');
    expect(screen.getByTestId('error').textContent).toContain('Database timeout');
  });

  it('aborts and ignores stale responses when targetId changes', async () => {
    let resolveFirst: ((value: Response) => void) | undefined;
    vi.stubGlobal('fetch', vi.fn((url: string) => {
      if (url.includes('target-1')) {
        return new Promise<Response>(resolve => { resolveFirst = resolve; });
      }
      return Promise.resolve(Response.json({
        items: [{ id: 'd-2', nativeName: 'svc-b' }],
        nextCursor: null,
        latestComparison: null,
      }));
    }));

    const { rerender } = render(<Harness targetId="target-1" />);
    rerender(<Harness targetId="target-2" />);
    await waitFor(() => expect(screen.getByTestId('status').textContent).toBe('complete'));
    expect(screen.getByTestId('count').textContent).toBe('1');

    resolveFirst?.(Response.json({ items: [{ id: 'stale-1' }, { id: 'stale-2' }], nextCursor: null }));
    expect(screen.getByTestId('count').textContent).toBe('1');
  });
});
