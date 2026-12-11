/**
 * What the web app runs with, and what CI checks before a change is merged.
 */
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { describe, expect, it } from 'vitest';

const root = fileURLToPath(new URL('../', import.meta.url));
const read = (path: string) => readFile(join(root, path), 'utf8');

describe('the web app\'s runtime dependencies', () => {
  it('include no scaffolding command-line tool (shadcn brought a critical and two high advisories at run time)', async () => {
    const { dependencies } = JSON.parse(await read('apps/web/package.json')) as { dependencies: Record<string, string> };
    expect(Object.keys(dependencies)).not.toContain('shadcn');
  });

  it('cover every package the stylesheet imports; the shadcn styles are a file in the repository', async () => {
    const { dependencies } = JSON.parse(await read('apps/web/package.json')) as { dependencies: Record<string, string> };
    const css = await read('apps/web/src/app/globals.css');
    const imports = [...css.matchAll(/@import\s+["']([^"']+)["']/g)].map(match => match[1]!);
    expect(imports).toContain('./shadcn-tailwind.css');
    for (const name of imports.filter(path => !path.startsWith('.'))) {
      const pkg = name.startsWith('@') ? name.split('/').slice(0, 2).join('/') : name.split('/')[0]!;
      expect(Object.keys(dependencies), `${name} is imported by globals.css`).toContain(pkg);
    }
    expect(await read('apps/web/src/app/shadcn-tailwind.css')).toContain('@custom-variant data-open');
  });
});

describe('CI', () => {
  it('pins every action to a full commit, with its release in a comment', async () => {
    const uses = [...(await read('.github/workflows/ci.yml')).matchAll(/^\s*-?\s*uses:\s*(.+)$/gm)].map(match => match[1]!.trim());
    expect(uses.length).toBeGreaterThan(0);
    for (const line of uses) expect(line).toMatch(/^[\w.-]+\/[\w.-]+@[0-9a-f]{40} # v\d+\.\d+\.\d+$/);
  });

  it('runs the same PostgreSQL image as docker-compose.yml, both pinned to a digest', async () => {
    const image = (text: string) => /^\s*image:\s*(\S+)/m.exec(text)?.[1];
    const compose = image(await read('docker-compose.yml'));
    expect(compose).toMatch(/^postgres:16(\.\d+)?@sha256:[0-9a-f]{64}$/);
    expect(image(await read('.github/workflows/ci.yml'))).toBe(compose);
  });

  it('audits the runtime dependencies and fails on a high or critical advisory', async () => {
    expect(await read('.github/workflows/ci.yml')).toMatch(/run: pnpm audit --prod --audit-level high\b/);
  });

  it('formats, validates and tests both OpenTofu modules with the committed lock file', async () => {
    const workflow = await read('.github/workflows/ci.yml');
    expect(workflow).toContain('tofu fmt -check -recursive');
    expect(workflow).toMatch(/for module in serverless-core adopted-service/);
    for (const step of ['init -backend=false -input=false -lockfile=readonly', 'validate', 'test']) {
      expect(workflow).toContain(`tofu -chdir="infra/opentofu/$module" ${step}`);
    }
  });
});
