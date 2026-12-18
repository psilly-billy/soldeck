/**
 * The Node.js versions Soldeck accepts are the same everywhere they are written down: package.json
 * "engines", `pnpm doctor`, both installers and the CI matrix (Node 22 from 22.13, Node 24, and Node 26).
 */
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { nodeVersionSupported } from '../scripts/soldeck/checks';

const rootDir = join(__dirname, '..');
const read = (file: string) => readFileSync(join(rootDir, file), 'utf8');

test('package.json engines accept Node 22.13 and later in the 22 line, Node 24, and Node 26', () => {
  expect((JSON.parse(read('package.json')) as { engines: { node: string } }).engines.node).toBe('^22.13.0 || ^24.0.0 || ^26.0.0');
});

test('pnpm doctor agrees with engines', () => {
  for (const version of ['22.13.0', '22.23.2', '24.0.0', '24.24.0', '26.0.0', '26.1.0']) expect(nodeVersionSupported(version), version).toBe(true);
  for (const version of ['20.19.0', '22.12.0', '23.11.0', '25.0.0', '27.0.0']) expect(nodeVersionSupported(version), version).toBe(false);
});

test('both installers accept the same versions, install Node 24 when none is there, and install exactly the lockfile', () => {
  const sh = read('install.sh');
  expect(sh).toContain('(a===22 && b>=13) || a===24 || a===26');
  expect(sh).toContain('brew install node@24');
  expect(sh).toMatch(/if ! pnpm install --frozen-lockfile; then/);
  const ps1 = read('install.ps1');
  expect(ps1).toContain("($node.Major -eq 22 -and $node -ge [version]'22.13.0') -or $node.Major -eq 24 -or $node.Major -eq 26");
  expect(ps1).toContain("'OpenJS.NodeJS.24'");
  expect(ps1).toMatch(/^pnpm install --frozen-lockfile$/m);
  for (const text of [sh, ps1]) expect(text).not.toMatch(/^\s*pnpm install\s*$/m);
});

test('CI tests all three Node lines', () => {
  const ci = read('.github/workflows/ci.yml');
  expect(ci).toMatch(/node: \[22, 24, 26\]/);
  expect(ci).toContain('node-version: ${{ matrix.node }}');
});
