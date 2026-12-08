// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:3000"}

import fs from 'node:fs';
import path from 'node:path';
import type { ReactNode } from 'react';
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, test, vi } from 'vitest';
import { ACCESS_LINK_REQUIRED_CODE, setPageReload } from '../apps/web/src/lib/change-queue';
import { AccountMenu, AppShell } from '../apps/web/src/components/app-shell';
import { HealthStatus } from '../apps/web/src/components/health-status';
import { InstallPrompt } from '../apps/web/src/components/install/install-prompt';
import { ApisTab } from '../apps/web/src/components/workspace/apis-tab';

vi.mock('next/navigation', () => ({
  usePathname: () => '/',
  useRouter: () => ({ refresh: vi.fn(), push: vi.fn(), replace: vi.fn() }),
}));

vi.mock('next/link', () => ({
  default: ({ href, children, ...props }: { href: string; children: ReactNode }) => (
    <a href={href} {...props}>{children}</a>
  ),
}));

let restoreReload: (() => void) | null = null;

afterEach(() => {
  cleanup();
  restoreReload?.();
  restoreReload = null;
  vi.unstubAllGlobals();
});

function accessLinkResponse() {
  return Response.json(
    { error: 'Open Soldeck from its access link.', code: ACCESS_LINK_REQUIRED_CODE },
    { status: 401 },
  );
}

function walkTsFiles(dir: string, out: string[] = []): string[] {
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    if (entry.isDirectory()) walkTsFiles(full, out);
    else if (/\.(ts|tsx)$/.test(entry.name)) out.push(full);
  }
  return out;
}

describe('access-link 401 recovery across components', () => {
  test('AppShell reloads when GET /api/auth/session returns 401 access_link_required', async () => {
    const reload = vi.fn();
    restoreReload = setPageReload(reload);
    vi.stubGlobal('fetch', vi.fn(async (input: RequestInfo | URL) => {
      const url = typeof input === 'string' ? input : input.toString();
      if (url === '/api/auth/session') return accessLinkResponse();
      return Response.json({ askTakeOver: false, takeOverCandidates: [], conflicts: [] });
    }));

    render(<AppShell><div>body</div></AppShell>);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  test('AccountMenu sign-out reloads when DELETE /api/auth/session returns 401 access_link_required', async () => {
    const reload = vi.fn();
    restoreReload = setPageReload(reload);
    vi.stubGlobal('fetch', vi.fn(async () => accessLinkResponse()));

    render(<AccountMenu session={{ actor: 'alice@example.com' }} variant="buttons" />);
    fireEvent.click(screen.getByRole('button', { name: /^Sign out$/i }));
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  test('HealthStatus reloads when GET /api/health returns 401 access_link_required', async () => {
    const reload = vi.fn();
    restoreReload = setPageReload(reload);
    vi.stubGlobal('fetch', vi.fn(async () => accessLinkResponse()));

    render(<HealthStatus />);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  test('InstallPrompt reloads when GET /api/install returns 401 access_link_required', async () => {
    const reload = vi.fn();
    restoreReload = setPageReload(reload);
    vi.stubGlobal('fetch', vi.fn(async () => accessLinkResponse()));

    render(<InstallPrompt pathname="/" />);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  test('ApisTab reloads when GET /api/cloud-targets/.../apis returns 401 access_link_required', async () => {
    const reload = vi.fn();
    restoreReload = setPageReload(reload);
    vi.stubGlobal('fetch', vi.fn(async () => accessLinkResponse()));

    render(<ApisTab targetId="11111111-1111-4111-8111-111111111111" projectId="example-project-0001" />);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  test('no component or page calls fetch() directly without going through the shared access-link handling', () => {
    const allowList: Record<string, string> = {
      'apps/web/src/components/auth-gate.tsx':
        'Explicitly checks ACCESS_LINK_REQUIRED_CODE and calls reloadForAccessLink() on its GET /api/auth/session call.',
      'apps/web/src/app/api/environments/[id]/observe/route.ts':
        'Server-side API route making outbound requests to Google Cloud APIs, not a browser client calling Soldeck.',
    };

    const root = path.resolve(process.cwd(), 'apps', 'web', 'src');
    const files = [
      ...walkTsFiles(path.join(root, 'components')),
      ...walkTsFiles(path.join(root, 'app')),
    ];

    const unexpected: string[] = [];
    for (const file of files) {
      const content = fs.readFileSync(file, 'utf8');
      const rel = path.relative(process.cwd(), file).replace(/\\/g, '/');
      if (/\b(?:globalThis\.|window\.)?fetch\s*\(/.test(content) && !(rel in allowList)) {
        unexpected.push(rel);
      }
    }

    expect(unexpected).toEqual([]);
  });
});
