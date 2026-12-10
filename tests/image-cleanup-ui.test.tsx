// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ImageCleanupPanel, type ImageCleanupView } from '../apps/web/src/components/workspace/image-cleanup-panel';

const digest = (n: number) => 'sha256:' + n.toString(16).padStart(64, '0');

function view(overrides: Partial<ImageCleanupView> = {}): ImageCleanupView {
  return {
    environmentName: 'prod', projectId: 'acme-shop-prod', region: 'europe-west1', protectionTier: 'protected',
    settings: { keepCount: 10, keepDays: 30, dryRun: false },
    effective: { keepCount: 10, keepDays: 30, dryRun: false },
    sharedWith: ['stage'],
    previewError: null,
    preview: {
      repositoryExists: true, repository: 'soldeck',
      current: { soldeck: null, changedOutside: [], others: [{ id: 'delete-untagged', description: 'Deletes images untagged' }], dryRun: false },
      plan: {
        deleteCount: 2, deleteBytes: 3 * 1024 ** 2, keptCount: 12, keptBytes: 12 * 1024 ** 2, inUseCount: 3, unknownCount: 0,
        deletions: [
          { packageName: 'web', digest: digest(14), createTime: '2026-07-01T00:00:00Z', sizeBytes: 1024 ** 2 },
          { packageName: 'web', digest: digest(13), createTime: '2026-07-11T00:00:00Z', sizeBytes: 2 * 1024 ** 2 },
        ],
      },
      revisions: {
        deleteCount: 1, keptCount: 10, dryRun: false, remaining: 0,
        deletions: [{ service: 'web', revision: 'web-00002-abc', createTime: '2026-06-30T00:00:00Z' }],
      },
      dryRunAfterApply: false, dryRunKept: false,
      problems: [],
      previewToken: 'token-1',
    },
    ...overrides,
  };
}

function mockFetch(responses: unknown[]) {
  const calls: { url: string; method: string; body?: unknown }[] = [];
  vi.stubGlobal('fetch', vi.fn(async (url: string, init?: RequestInit) => {
    calls.push({ url, method: init?.method ?? 'GET', body: init?.body ? JSON.parse(String(init.body)) : undefined });
    return new Response(JSON.stringify(responses.shift() ?? view()), { status: 200, headers: { 'content-type': 'application/json' } });
  }));
  return calls;
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

describe('Image cleanup settings', () => {
  it('shows what the repository does now, what would be deleted, and the other rules that stay', async () => {
    mockFetch([view()]);
    render(<ImageCleanupPanel environmentId="env-1" disconnected={false} />);
    expect(await screen.findByText(/Image cleanup is off: Soldeck's rules are not on the repository. Nothing is deleted by them until you apply/)).toBeTruthy();
    expect(screen.getByText(/2 images \(3\.0 MB\) would be deleted on Artifact Registry's next cleanup run/)).toBeTruthy();
    expect(screen.getByText(/The environments stage deploy into the same repository/)).toBeTruthy();
    expect(screen.getByText('delete-untagged')).toBeTruthy();
    expect(screen.getByRole('list', { name: 'Images that would be deleted' }).textContent).toContain('web@sha256:0000000000');
    // The old revisions applying deletes, and what that means for rollback.
    expect(screen.getByText(/1 old revision with no traffic and no tag would be deleted when you apply/).textContent)
      .toContain('Rollback reaches only the 10 newest ready revisions of each service.');
    expect(screen.getByText(/1 old revision with no traffic/).textContent).toContain("Only this environment's services lose old revisions; stage keep theirs");
    expect(screen.getByRole('list', { name: 'Revisions that would be deleted' }).textContent).toContain('web · web-00002-abc · 2026-06-30');
  });

  it('applies the shown preview by its token, and a Protected environment types its name first', async () => {
    const calls = mockFetch([view(), { queued: true, revisionsToDelete: 1 }, view()]);
    render(<ImageCleanupPanel environmentId="env-1" disconnected={false} />);
    fireEvent.click(await screen.findByRole('button', { name: 'Apply image cleanup' }));
    expect(screen.getByText(/1 old revision will be deleted now and cannot be rolled back to/)).toBeTruthy();
    const confirm = screen.getAllByRole('button', { name: 'Apply image cleanup' }).at(-1)!;
    expect((confirm as HTMLButtonElement).disabled).toBe(true);
    fireEvent.change(screen.getByLabelText(/Type prod to apply/), { target: { value: 'prod' } });
    fireEvent.click(confirm);
    await waitFor(() => expect(calls.some(call => call.method === 'POST')).toBe(true));
    expect(calls.find(call => call.method === 'POST')).toEqual({
      url: '/api/environments/env-1/image-cleanup', method: 'POST', body: { previewToken: 'token-1', confirmationText: 'prod' },
    });
    expect((await screen.findByText(/Image cleanup is being applied in the background/)).textContent)
      .toContain('deleting 1 old revision first. Activity shows each deleted revision and the outcome.');
  });

  it('numbers must be saved before the preview can be applied; saving sends only the numbers', async () => {
    const calls = mockFetch([view(), view({ settings: { keepCount: 5, keepDays: 30, dryRun: false } })]);
    render(<ImageCleanupPanel environmentId="env-1" disconnected={false} />);
    fireEvent.change(await screen.findByLabelText('Revisions and images to keep per service or job'), { target: { value: '5' } });
    const blocked = screen.getByRole('button', { name: 'Apply image cleanup' });
    expect(blocked.getAttribute('aria-disabled')).toBe('true');
    expect(blocked.getAttribute('aria-describedby') && document.getElementById(blocked.getAttribute('aria-describedby')!)?.textContent)
      .toBe('Save your numbers first; the preview shows what is saved.');
    fireEvent.click(screen.getByRole('button', { name: 'Save and preview' }));
    await waitFor(() => expect(calls.some(call => call.method === 'PATCH')).toBe(true));
    expect(calls.find(call => call.method === 'PATCH')?.body).toEqual({ keepCount: 5, keepDays: 30, dryRun: false });
  });

  it('a project without a repository yet says the first deploy from GitHub creates it with these rules', async () => {
    mockFetch([view({ preview: { ...view().preview!, repositoryExists: false, current: null, plan: null, revisions: null } })]);
    render(<ImageCleanupPanel environmentId="env-1" disconnected={false} />);
    expect(await screen.findByText(/The first deploy from GitHub creates it with the rules below/)).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'Apply image cleanup' })).toBeNull();
  });

  it("names a dry run kept for the user's own rules, and numbers saved but not applied", async () => {
    const base = view();
    mockFetch([view({
      settings: { keepCount: 20, keepDays: 30, dryRun: false }, effective: { keepCount: 20, keepDays: 30, dryRun: false },
      preview: {
        ...base.preview!,
        current: { soldeck: { keepCount: 10, keepDays: 30, dryRun: true }, changedOutside: [], others: base.preview!.current!.others, dryRun: true },
        dryRunAfterApply: true, dryRunKept: true,
      },
    })]);
    render(<ImageCleanupPanel environmentId="env-1" disconnected={false} />);
    const sentence = await screen.findByText(/Image cleanup is on\./);
    expect(sentence.textContent).toContain('The repository is in a dry run now');
    expect(sentence.textContent).toContain('The numbers saved below are not applied yet: until you apply them, the hourly check and the check after each deploy use 10 and 30 days.');
    expect(screen.getByText(/Soldeck leaves the dry run on, so its rules only report too/).textContent)
      .toContain('Old revisions listed below are still deleted, because Dry run is off in your settings.');
  });

  it('says that a preview is still being read, and for how long', async () => {
    vi.useFakeTimers({ shouldAdvanceTime: true });
    try {
      let answer: (value: Response) => void = () => {};
      vi.stubGlobal('fetch', vi.fn(() => new Promise<Response>(resolve => { answer = resolve; })));
      render(<ImageCleanupPanel environmentId="env-1" disconnected={false} />);
      expect(screen.getByRole('status').textContent)
        .toBe('Reading the image repository and every Cloud Run region of the project. This can take up to a minute.');
      await act(async () => { await vi.advanceTimersByTimeAsync(3_000); });
      expect(screen.getByRole('status').textContent).toContain('(3 s so far).');
      answer(new Response(JSON.stringify(view()), { status: 200, headers: { 'content-type': 'application/json' } }));
      expect(await screen.findByText(/Image cleanup is off/)).toBeTruthy();
      expect(screen.queryByText(/Reading the image repository/)).toBeNull();
      // Previewing again says so too, below the page that stays.
      fireEvent.click(screen.getByRole('button', { name: 'Preview again' }));
      expect((await screen.findByText(/Reading the image repository/)).textContent).toContain('This can take up to a minute.');
      expect(screen.getByText(/Image cleanup is off/)).toBeTruthy();
    } finally {
      vi.useRealTimers();
    }
  });

  it('names the regions Google has not opened to the project, which were not read', async () => {
    const base = view();
    mockFetch([view({ preview: { ...base.preview!, skippedRegions: ['me-central2', 'us-west8'] } })]);
    render(<ImageCleanupPanel environmentId="env-1" disconnected={false} />);
    expect((await screen.findByText(/Not read: me-central2, us-west8\./)).textContent)
      .toContain('Google has not opened these regions to this project, and no organisation policy limits its locations');
  });
});

