/**
 * When `pnpm start` builds the web app before it serves it (scripts/soldeck/start-build.ts): with no
 * production build, after any change to what the build is made from, and never just because a
 * settings file or a file Next.js writes itself changed.
 */
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { afterEach, beforeEach, describe, expect, test } from 'vitest';
import {
  buildInputs, buildLogPath, buildStartLine, buildState, buildStampPath, lastLines, noteRunningStart, otherRunningStarts, sourceFingerprint, startsDir,
  writeBuildStamp,
} from '../scripts/soldeck/start-build';

let root: string;
const put = (path: string, text: string) => {
  mkdirSync(dirname(join(root, path)), { recursive: true });
  writeFileSync(join(root, path), text);
};

beforeEach(() => {
  root = mkdtempSync(join(tmpdir(), 'soldeck-start-build-'));
  put('package.json', '{"name":"soldeck"}');
  put('pnpm-lock.yaml', 'lockfileVersion: 9');
  put('node_modules/.pnpm/lock.yaml', 'installed: 1');
  put('apps/web/src/page.tsx', 'export default 1;');
  put('apps/web/next.config.ts', 'export default {};');
  put('apps/worker/src/gcp.ts', 'export const a = 1;');
  put('apps/worker/package.json', '{}');
  put('packages/core/src/x.ts', 'export const x = 1;');
  put('packages/gcp/src/gcp-x.ts', 'export const g = 1;');
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A finished build, made from the files as they are now. */
function built() {
  put('apps/web/.next/BUILD_ID', 'abc');
  writeBuildStamp(root, sourceFingerprint(root));
}

describe('what the build is made from', () => {
  test('the web app, the packages it imports, the workspace files and what pnpm installed', () => {
    expect(buildInputs(root)).toEqual([
      'apps/web/next.config.ts', 'apps/web/src/page.tsx', 'node_modules/.pnpm/lock.yaml', 'package.json',
      'packages/core/src/x.ts', 'packages/gcp/src/gcp-x.ts', 'pnpm-lock.yaml',
    ]);
  });

  test('not the worker: the web app does not import it, and the worker runs from its source files', () => {
    const before = sourceFingerprint(root);
    put('apps/worker/src/gcp.ts', 'export const a = 2;');
    put('apps/worker/src/new.ts', 'export const n = 1;');
    expect(sourceFingerprint(root)).toBe(before);
    // The Google Cloud code both use is in packages/gcp, and a change there still builds.
    put('packages/gcp/src/gcp-x.ts', 'export const g = 2;');
    expect(sourceFingerprint(root)).not.toBe(before);
  });

  test('not settings, dependencies, earlier output or files that tools write themselves', () => {
    for (const path of [
      'apps/web/.env.local', 'apps/web/.env.production', 'apps/web/next-env.d.ts', 'apps/web/AGENTS.md', 'apps/web/tsconfig.tsbuildinfo',
      'apps/web/.next/server/x.js', 'apps/web/node_modules/next/index.js', 'packages/core/node_modules/y/index.js', 'packages/db/dist/x.js',
      'apps/web/.turbo/x', 'apps/web/coverage/x.json', '.env', 'tests/x.test.ts', 'docs/x.md',
    ]) put(path, 'x');
    expect(buildInputs(root)).toHaveLength(7);
  });

  test('files the operating system or an editor leaves behind never cause a build', () => {
    const before = sourceFingerprint(root);
    for (const dir of ['apps/web/src', 'apps/web', 'packages/core/src', 'packages/gcp/src']) {
      for (const name of ['.DS_Store', '._page.tsx', 'Thumbs.db', 'ehthumbs.db', 'desktop.ini', 'Desktop.ini', 'page.tsx~', 'page.tsx.orig', 'page.tsx.rej',
        'page.tsx.bak', '.page.tsx.swp', '.page.tsx.swo', '.#page.tsx', '#page.tsx#']) put(`${dir}/${name}`, 'junk');
    }
    expect(sourceFingerprint(root)).toBe(before);
    // A real file that only looks similar still counts.
    put('apps/web/src/orig.ts', 'export const o = 1;');
    put('apps/web/src/swap.tsx', 'export const s = 1;');
    expect(sourceFingerprint(root)).not.toBe(before);
  });

  test('the fingerprint changes with a file\'s content, a new file, the lockfile, the installed dependencies and the Node.js major version', () => {
    const first = sourceFingerprint(root, '22.13.0');
    expect(sourceFingerprint(root, '22.23.2')).toBe(first);
    expect(sourceFingerprint(root, '24.0.0')).not.toBe(first);
    for (const [path, text] of [
      ['apps/web/src/page.tsx', 'export default 2;'], ['apps/web/src/new.ts', ''], ['pnpm-lock.yaml', 'lockfileVersion: 9.1'],
      ['node_modules/.pnpm/lock.yaml', 'installed: 2'], ['packages/core/src/x.ts', 'export const x = 2;'],
      ['packages/gcp/src/gcp-x.ts', 'export const g = 2;'],
    ]) {
      const before = sourceFingerprint(root);
      put(path, text);
      expect(sourceFingerprint(root), path).not.toBe(before);
    }
  });
});

describe('when pnpm start builds', () => {
  test('with no production build', () => {
    expect(buildState(root, sourceFingerprint(root))).toEqual({ needed: true, reason: 'none' });
  });

  test('not again while nothing it is made from changed, whatever else changed', () => {
    built();
    put('apps/web/.env.local', 'SOLDECK_WEB_PORT=3001');
    put('apps/web/next-env.d.ts', '// rewritten by next build');
    put('apps/web/.next/cache/x', 'y');
    put('docs/notes.md', 'x');
    expect(buildState(root, sourceFingerprint(root))).toEqual({ needed: false });
  });

  test('again after an update, an edit or a pnpm install', () => {
    built();
    put('apps/web/src/page.tsx', 'export default 3;');
    expect(buildState(root, sourceFingerprint(root))).toEqual({ needed: true, reason: 'changed' });
    built();
    put('node_modules/.pnpm/lock.yaml', 'installed: 3');
    expect(buildState(root, sourceFingerprint(root))).toEqual({ needed: true, reason: 'changed' });
  });

  test('again over a build it did not make (by hand, or by an older Soldeck that ran the development server)', () => {
    put('apps/web/.next/BUILD_ID', 'abc');
    expect(buildState(root, sourceFingerprint(root))).toEqual({ needed: true, reason: 'changed' });
    writeFileSync(buildStampPath(root), 'not json');
    expect(buildState(root, sourceFingerprint(root))).toEqual({ needed: true, reason: 'changed' });
  });

  test('again when the build itself is gone, even with its note left (next build empties the folder when it starts)', () => {
    built();
    rmSync(join(root, 'apps/web/.next/BUILD_ID'));
    expect(buildState(root, sourceFingerprint(root))).toEqual({ needed: true, reason: 'none' });
  });
});

test('the line before a build says why it builds, and "first start" only for a folder never built', () => {
  const log = '.local/logs/web-build.log';
  expect(buildStartLine('none', log, { updateTarget: null, builtBefore: false })).toMatch(/^Building Soldeck for its first start\./);
  expect(buildStartLine('none', log, { updateTarget: '0.1.0-alpha.6', builtBefore: true }))
    .toBe(`Building Soldeck 0.1.0-alpha.6 after the update. This takes one to three minutes. Output: ${log}`);
  expect(buildStartLine('none', log, { updateTarget: null, builtBefore: true })).toMatch(/^Building Soldeck: its last build is not there any more\./);
  expect(buildStartLine('changed', log, { updateTarget: null, builtBefore: true })).toMatch(/^Soldeck's files changed since it was last built/);
  expect(buildStartLine('none', log, { updateTarget: '0.1.0-alpha.6', builtBefore: false })).not.toContain('first start');
});

test('the build log is kept in .local, which git ignores, and a failed build shows its last lines', () => {
  expect(buildLogPath(root)).toBe(join(root, '.local', 'logs', 'web-build.log'));
  const text = Array.from({ length: 40 }, (_, index) => `line ${index}`).join('\r\n');
  expect(lastLines(`${text}\n\n`, 3)).toEqual(['line 37', 'line 38', 'line 39']);
});

describe('two pnpm start from one folder', () => {
  test('each start is noted while it runs, and a start sees the others that still run', () => {
    const undoA = noteRunningStart(root, 101);
    const undoB = noteRunningStart(root, 202);
    const alive = (pid: number) => pid === 101 || pid === 202;
    expect(otherRunningStarts(root, 101, alive)).toEqual([202]);
    expect(otherRunningStarts(root, 303, alive)).toEqual([101, 202]);
    undoB();
    expect(otherRunningStarts(root, 101, alive)).toEqual([]);
    undoA();
    expect(readdirSync(startsDir(root))).toEqual([]);
  });

  test('a note left by a start that was killed is removed, not counted', () => {
    noteRunningStart(root, 404);
    expect(otherRunningStarts(root, 101, () => false)).toEqual([]);
    expect(existsSync(join(startsDir(root), '404'))).toBe(false);
  });

  test('with no notes at all nothing runs, and files that are not notes are ignored', () => {
    expect(otherRunningStarts(root, 101, () => true)).toEqual([]);
    put('.local/starts/readme.txt', 'x');
    expect(otherRunningStarts(root, 101, () => true)).toEqual([]);
  });
});
