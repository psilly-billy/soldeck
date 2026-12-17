// @vitest-environment jsdom
// @vitest-environment-options {"url":"http://127.0.0.1:3000"}

import fs from 'node:fs';
import path from 'node:path';
import type { ReactNode } from 'react';
import ts from 'typescript';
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

    render(<InstallPrompt account="ada@example.com" pathname="/" />);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  test('ApisTab reloads when GET /api/cloud-targets/.../apis returns 401 access_link_required', async () => {
    const reload = vi.fn();
    restoreReload = setPageReload(reload);
    vi.stubGlobal('fetch', vi.fn(async () => accessLinkResponse()));

    render(<ApisTab targetId="11111111-1111-4111-8111-111111111111" projectId="example-project-0001" />);
    await waitFor(() => expect(reload).toHaveBeenCalledTimes(1));
  });

  test('AST guard: no browser file in apps/web/src references fetch, XMLHttpRequest, EventSource or sendBeacon outside the exact allowed sites', () => {
    // Exact allowed global `fetch` reference counts (not whole-file exemptions): adding a second
    // reference to an allow-listed file fails the test.
    const allowedFetchRefs: Record<string, number> = {
      'apps/web/src/lib/change-queue.ts': 1, // `fetchWhenFree` wrapper itself
      'apps/web/src/components/auth-gate.tsx': 1, // checks ACCESS_LINK_REQUIRED_CODE and calls reloadForAccessLink()
      'apps/web/src/app/api/environments/[id]/observe/route.ts': 1, // server-side outbound Google Cloud call
      'apps/web/src/external-resources-api.ts': 1, // server-side outbound Google Cloud call
      'apps/web/src/update-api.ts': 1, // server-side outbound call to the public GitHub Releases list
    };
    const forbiddenGlobals = new Set(['XMLHttpRequest', 'EventSource']);

    const root = path.resolve(process.cwd(), 'apps', 'web', 'src');
    const files = walkTsFiles(root);
    const violations: string[] = [];

    for (const file of files) {
      const rel = path.relative(process.cwd(), file).replace(/\\/g, '/');
      const source = ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true);
      let fetchRefCount = 0;

      const isValueReference = (node: ts.Identifier): boolean => {
        const parent = node.parent;
        if (!parent) return false;
        if (ts.isTypeNode(parent) || ts.isTypeReferenceNode(parent) || ts.isTypeQueryNode(parent)) return false;
        if (ts.isImportSpecifier(parent) || ts.isImportClause(parent) || ts.isNamespaceImport(parent)) return false;
        if (ts.isPropertySignature(parent) || ts.isMethodSignature(parent)) return false;
        if (ts.isPropertyAssignment(parent) && parent.name === node) return false;
        if (ts.isPropertyDeclaration(parent) && parent.name === node) return false;
        if (ts.isMethodDeclaration(parent) && parent.name === node) return false;
        if (ts.isParameter(parent) && parent.name === node) return false;
        if (ts.isVariableDeclaration(parent) && parent.name === node) return false;
        if (ts.isFunctionDeclaration(parent) && parent.name === node) return false;
        if (ts.isBindingElement(parent) && parent.propertyName === node) return false;
        if (ts.isPropertyAccessExpression(parent) && parent.name === node) {
          // Only flag `.fetch` on `window` or `globalThis` (and flag `.sendBeacon` anywhere).
          return ts.isIdentifier(parent.expression) && (parent.expression.text === 'window' || parent.expression.text === 'globalThis');
        }
        return true;
      };

      const visit = (node: ts.Node) => {
        if (ts.isPropertyAccessExpression(node) && node.name.text === 'sendBeacon') {
          violations.push(`${rel}: uses sendBeacon`);
        } else if (ts.isIdentifier(node)) {
          if (node.text === 'fetch' && isValueReference(node)) {
            fetchRefCount += 1;
          } else if (forbiddenGlobals.has(node.text) && isValueReference(node)) {
            violations.push(`${rel}: references ${node.text}`);
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(source);

      const expected = allowedFetchRefs[rel] ?? 0;
      if (fetchRefCount !== expected) {
        violations.push(`${rel}: expected ${expected} fetch reference(s), found ${fetchRefCount}`);
      }
    }

    expect(violations).toEqual([]);
  }, 30_000);
});
