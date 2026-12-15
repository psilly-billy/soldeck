/**
 * Where code lives (docs/adr/0018-package-boundaries.md): the Google Cloud code the web app and the
 * worker share is in packages/gcp, the worker keeps only its own code, the packages are layered, the
 * parts of a split store are internal to their package, and every fake adapter is in a `fakes/` folder.
 * The import rules themselves are checked by `pnpm lint` (soldeck/import-boundaries in
 * eslint.config.mjs); this file checks that the rule is on and refuses what it must refuse, however
 * the import is written.
 */
import fs from 'node:fs';
import path from 'node:path';
import { ESLint, Linter } from 'eslint';
import tseslint from 'typescript-eslint';
import { describe, expect, test } from 'vitest';
import config, { FAKE_OR_REAL_CHOOSERS } from '../eslint.config.mjs';
import * as core from '../packages/core/src';
import { GcpCloudSqlOperations } from '../packages/gcp/src/gcp-cloud-sql-operations';

const ROOT = path.join(import.meta.dirname, '..');

/**
 * Source files over 1,000 lines that are known and waiting for a split of their own, each with
 * the size it had when it was listed (it may shrink, never grow) and why it is not split yet.
 */
const LONG_FILES_TO_SPLIT: Record<string, { lines: number; reason: string }> = {
  'packages/db/src/database-admin-worker.ts': {
    lines: 1492,
    reason: 'processAdminMutation is one step machine of about 800 lines whose steps share the row, the lease and the '
      + 'transaction. Splitting it means cutting that function into per-step functions, a change of structure that '
      + 'needs a round of its own with the full test suite, not a move of whole functions.',
  },
  'packages/db/src/application-deletion.ts': {
    lines: 1257,
    reason: 'The request side (applicationDeletions) and the worker side (advanceApplicationDeletion) share about '
      + 'twenty private helpers (scope, blockers, audit, queue). The split moves those into internal/ first, like '
      + 'the other split stores, and needs a round of its own.',
  },
};

function sourceFiles(dir: string): string[] {
  return fs.readdirSync(path.join(ROOT, dir), { withFileTypes: true }).flatMap(entry => {
    const relative = `${dir}/${entry.name}`;
    if (entry.isDirectory()) return ['node_modules', '.next'].includes(entry.name) ? [] : sourceFiles(relative);
    return /\.[cm]?[jt]sx?$/.test(entry.name) && !/\.d\.[cm]?ts$/.test(entry.name) ? [relative] : [];
  });
}

type Entry = Pick<Linter.Config, 'files' | 'plugins' | 'rules'>;
const boundaryEntry = (config as Entry[]).find(entry => entry.rules?.['soldeck/import-boundaries'] !== undefined)!;

/** The boundary rule's messages for `code` placed at `file` (a path in the repository). */
function boundaryErrors(file: string, code: string): string[] {
  const linter = new Linter({ configType: 'flat', cwd: ROOT });
  const messages = linter.verify(code, [{
    files: ['**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    languageOptions: { parser: tseslint.parser as Linter.Parser, sourceType: 'module' },
    plugins: boundaryEntry.plugins as Linter.Config['plugins'],
    rules: { 'soldeck/import-boundaries': 'error' },
  }], { filename: path.join(ROOT, file) });
  return messages.map(message => `${message.line}: ${message.message}`);
}

describe('the import rule', () => {
  test('is on for every TypeScript and JavaScript file of the apps, the packages and the scripts', async () => {
    expect(boundaryEntry.rules!['soldeck/import-boundaries']).toBe('error');
    const eslint = new ESLint({ cwd: ROOT });
    for (const folder of ['apps/web/src', 'apps/worker/src', 'packages/core/src', 'packages/gcp/src', 'packages/db/src', 'scripts/soldeck']) {
      for (const extension of ['ts', 'tsx', 'mts', 'cts', 'js', 'jsx', 'mjs', 'cjs']) {
        const file = `${folder}/example.${extension}`;
        const calculated = await eslint.calculateConfigForFile(path.join(ROOT, file)) as Linter.Config | undefined;
        expect(calculated?.rules?.['soldeck/import-boundaries'], file).toEqual([2]);
      }
    }
  });

  test('refuses the web app importing the worker, however it is written', () => {
    const errors = boundaryErrors('apps/web/src/example-api.ts', [
      "import { workerStartupSummary } from '../../worker/src/startup-summary';",
      "export { heartbeatErrorReason } from '@soldeck/worker/heartbeat';",
      "export const later = () => import('../../worker/src/heartbeat');",
      "export type T = typeof import('../../worker/src/main');",
      'export const template = () => import(`../../worker/src/heartbeat`);',
      "export const required = require('../../worker/src/heartbeat');",
      "import { createRequire } from 'node:module';",
      "export const madeAndCalled = createRequire(import.meta.url)('../../worker/src/heartbeat');",
      'const load = createRequire(import.meta.url);',
      'export const throughName = load(`../../worker/src/heartbeat`);',
      "import heartbeat = require('../../worker/src/heartbeat');",
      'export { heartbeat };',
    ].join('\n'));
    expect(errors).toHaveLength(9);
    for (const error of errors) expect(error).toMatch(/The web app may not import the worker/);
    // A text put together at run time cannot be followed; a template literal with a `${}` is one.
    expect(boundaryErrors('apps/web/src/example-api.ts', 'export const later = (name: string) => import(`../../worker/src/${name}`);')).toEqual([]);
  });

  test('sees the imports of JavaScript files too', () => {
    for (const file of ['apps/web/src/example.js', 'apps/web/src/example.jsx', 'apps/web/src/example.mjs', 'apps/web/src/example.cjs']) {
      const errors = boundaryErrors(file, "const a = require('../../worker/src/heartbeat');\nexport default a;");
      expect(errors, file).toEqual([expect.stringMatching(/The web app may not import the worker/)]);
    }
  });

  test('refuses a script importing an app: doctor and setup must work without the apps\' files', () => {
    for (const target of ['../../apps/worker/src/heartbeat', '../../apps/web/src/runtime', '@soldeck/worker/heartbeat']) {
      expect(boundaryErrors('scripts/soldeck/checks.ts', `import { a } from '${target}';`), target)
        .toEqual([expect.stringMatching(/A script may not import an app/)]);
    }
    expect(boundaryErrors('scripts/soldeck/checks.ts', "export const later = () => import('../../packages/gcp/src/gcp-account-access');")).toEqual([]);
  });

  test('keeps the packages layered: core uses no other package, gcp only core, db only core and gcp', () => {
    expect(boundaryErrors('packages/core/src/example.ts', "import { a } from '../../gcp/src/gcp-iam';"))
      .toEqual([expect.stringMatching(/packages\/core imports no other package/)]);
    expect(boundaryErrors('packages/core/src/example.ts', "import { a } from '@soldeck/db';"))
      .toEqual([expect.stringMatching(/packages\/core imports no other package/)]);
    expect(boundaryErrors('packages/gcp/src/example.ts', "import { a } from '../../db/src/index';"))
      .toEqual([expect.stringMatching(/packages\/gcp may import only packages\/core/)]);
    expect(boundaryErrors('packages/db/src/example.ts', "import { a } from '../../other/src/x';"))
      .toEqual([expect.stringMatching(/packages\/db may import only packages\/core and packages\/gcp/)]);
    expect(boundaryErrors('packages/core/src/example.ts', "import { a } from '../../../scripts/soldeck/env.mjs';"))
      .toEqual([expect.stringMatching(/A package may not import a script/)]);
    expect(boundaryErrors('apps/web/src/example.ts', "import { a } from '../../../tests/harness';"))
      .toEqual([expect.stringMatching(/Product code may not import a test file/)]);
    // What the layers allow.
    expect(boundaryErrors('packages/gcp/src/example.ts', "import { a } from '@soldeck/core';\nimport { b } from '../../core/src/actor';")).toEqual([]);
    expect(boundaryErrors('packages/db/src/example.ts', "import { a } from '../../core/src/actor';\nimport { b } from '../../gcp/src/gcp-iam';")).toEqual([]);
  });

  test('keeps the parts of a split store inside their package', () => {
    const part = "import { insertDeployment } from '../../../packages/db/src/internal/deployment-records';";
    expect(boundaryErrors('apps/web/src/deployments-api.ts', part)).toEqual([expect.stringMatching(/internal\/` folder is a part of a module/)]);
    expect(boundaryErrors('apps/web/src/deployments-api.ts', "import { a } from '@soldeck/db/internal/deployment-records';"))
      .toEqual([expect.stringMatching(/internal\/` folder is a part of a module/)]);
    expect(boundaryErrors('scripts/soldeck/example.ts', "import { a } from '../../packages/db/src/internal/operation-records';"))
      .toEqual([expect.stringMatching(/internal\/` folder is a part of a module/)]);
    // Inside packages/db they may, and the store's own module is open to everyone.
    expect(boundaryErrors('packages/db/src/deployments.ts', "import { insertDeployment } from './internal/deployment-records';")).toEqual([]);
    expect(boundaryErrors('packages/db/src/internal/deployment-worker.ts', "import { a } from './deployment-records';\nimport { b } from '../job-queue-store';")).toEqual([]);
    expect(boundaryErrors('apps/web/src/deployments-api.ts', "import { deployments } from '../../../packages/db/src/deployments';")).toEqual([]);
  });

  test('refuses the worker importing the web app, also through the @/ name', () => {
    const errors = boundaryErrors('apps/worker/src/example.ts',
      "import { getRuntime } from '../../web/src/runtime';\nimport type { Thing } from '@/runtime';");
    expect(errors).toHaveLength(2);
    for (const error of errors) expect(error).toMatch(/The worker may not import the web app/);
  });

  test('refuses a package importing an app', () => {
    for (const file of ['packages/gcp/src/example.ts', 'packages/db/src/example.ts', 'packages/core/src/example.ts']) {
      const errors = boundaryErrors(file, "import { heartbeatErrorReason } from '../../../apps/worker/src/heartbeat';");
      expect(errors, file).toEqual([expect.stringMatching(/A package may not import an app/)]);
    }
  });

  test('refuses a fake outside the files that choose between the fake cloud and Google', () => {
    const fake = "import { FakeBillingAdapter } from '@soldeck/gcp/fakes/gcp-billing';";
    expect(boundaryErrors('apps/web/src/billing-api.ts', fake)).toEqual([expect.stringMatching(/Only the files that choose/)]);
    expect(boundaryErrors('apps/web/src/billing-api.ts', "import { FakeDay2OperationsAdapter } from '@soldeck/core/fakes/operations';"))
      .toEqual([expect.stringMatching(/Only the files that choose/)]);
    expect(boundaryErrors('packages/db/src/operations.ts', "import { FakeDay2OperationsAdapter } from '../../core/src/fakes/operations';"))
      .toEqual([expect.stringMatching(/Only the files that choose/)]);
    expect(boundaryErrors('packages/gcp/src/gcp-billing.ts', "import { FakeBillingAdapter } from './fakes/gcp-billing';"))
      .toEqual([expect.stringMatching(/Only the files that choose/)]);
    expect(boundaryErrors('apps/worker/src/heartbeat.ts', "import { FakeResourceAdoptionAdapter } from './fakes/resource-adoption-adapter';"))
      .toEqual([expect.stringMatching(/Only the files that choose/)]);
    // The choosers, and a fake that builds on another fake, may.
    expect(boundaryErrors('apps/web/src/runtime.ts', fake)).toEqual([]);
    expect(boundaryErrors('apps/worker/src/main.ts', "import { FakeIamAdapter } from '@soldeck/gcp/fakes/gcp-iam';")).toEqual([]);
    expect(boundaryErrors('packages/gcp/src/fakes/example.ts', "import { FakeIamAdapter } from './gcp-iam';")).toEqual([]);
  });

  test('lets the apps use the packages and a package use another package', () => {
    const code = [
      "import { GcpApiError } from '@soldeck/gcp/gcp-api-error';",
      "import { applications } from '../../../packages/db/src';",
      "import { isValidCloudRunRevisionName } from '@soldeck/core';",
      "import { readFile } from 'node:fs/promises';",
    ].join('\n');
    expect(boundaryErrors('apps/web/src/example-api.ts', code)).toEqual([]);
    expect(boundaryErrors('apps/worker/src/example.ts', code)).toEqual([]);
    expect(boundaryErrors('packages/db/src/example.ts', "import { GcpApiError } from '../../gcp/src/gcp-api-error';")).toEqual([]);
  });
});

describe('the fakes', () => {
  /** A fake adapter written in a file: a class, a class expression, or an object typed as a port, named Fake…, InMemory… or fake…. */
  const FAKE_DEFINITION = /\bclass\s+(?:Fake|InMemory)\w*|\b(?:const|let|var)\s+(?:Fake|InMemory)\w*\s*=\s*class\b|\b(?:const|let|var)\s+(?:fake|inMemory)\w*\s*:\s*[A-Z][\w.<>, ]*\s*=\s*\{|\bas\s+(?:Fake|InMemory)\w*\s*[,}]/;

  test('the pattern finds a fake however it is written', () => {
    for (const code of [
      'export class FakeBillingAdapter implements BillingPort {', 'class InMemoryStore {', 'export const FakeX = class implements Port {',
      'const fakeGoogle: ImageCleanupGoogle = {', 'export { Store as InMemoryStore };',
    ]) expect(FAKE_DEFINITION.test(code), code).toBe(true);
    for (const code of ['const fakeCloud = env.SOLDECK_USE_FAKE_CLOUD === \'true\';', 'const fake = new FakeBillingAdapter();', 'new InMemoryStructuralArtifactStore()']) {
      expect(FAKE_DEFINITION.test(code), code).toBe(false);
    }
  });

  test('every fake adapter of the apps and the packages is in a fakes/ folder, apart from the real adapters', () => {
    const roots = ['apps/web/src', 'apps/worker/src', ...fs.readdirSync(path.join(ROOT, 'packages')).map(name => `packages/${name}/src`)];
    const offenders = roots.filter(root => fs.existsSync(path.join(ROOT, root))).flatMap(sourceFiles)
      .filter(file => !/\/fakes\//.test(file))
      .flatMap(file => fs.readFileSync(path.join(ROOT, file), 'utf8').split(/\r?\n/)
        .flatMap((line, index) => (FAKE_DEFINITION.test(line) ? [`${file}:${index + 1}: ${line.trim()}`] : [])));
    expect(offenders).toEqual([]);
  });

  test('@soldeck/core hands out no fake: a fake is imported from its fakes/ folder, which the rule watches', () => {
    expect(Object.keys(core).filter(name => /^(Fake|InMemory)/.test(name))).toEqual([]);
  });

  test('every file allowed to import a fake exists, imports one, and chooses by the fake cloud setting', () => {
    for (const file of FAKE_OR_REAL_CHOOSERS) {
      const full = path.join(ROOT, file);
      expect(fs.existsSync(full), file).toBe(true);
      const text = fs.readFileSync(full, 'utf8');
      expect(text, file).toMatch(/from '[^']*\/fakes\//);
      expect(text, file).toMatch(/SOLDECK_USE_FAKE_CLOUD|process\.env\.VITEST|\buseFake\b/);
    }
  });
});

describe('the layout', () => {
  test('the worker keeps no copy or forwarding file of a module that moved to packages/gcp', () => {
    const shared = new Set(sourceFiles('packages/gcp/src').map(file => file.slice('packages/gcp/src/'.length)));
    const left = sourceFiles('apps/worker/src').map(file => file.slice('apps/worker/src/'.length)).filter(file => shared.has(file));
    expect(left).toEqual([]);
  });

  test('no source file of the apps or the packages is longer than 1,000 lines, apart from the listed ones, which may not grow', () => {
    const counted = [...sourceFiles('apps'), ...sourceFiles('packages')]
      .map(file => [file, fs.readFileSync(path.join(ROOT, file), 'utf8').split('\n').length] as const);
    expect(counted.length).toBeGreaterThan(500);
    const problems = counted.flatMap(([file, lines]) => {
      const listed = LONG_FILES_TO_SPLIT[file];
      if (listed) {
        if (lines <= 1000) return [`${file}: ${lines} lines now. Take it off LONG_FILES_TO_SPLIT.`];
        return lines > listed.lines ? [`${file}: ${lines} lines, more than the ${listed.lines} it had when it was listed. Split it instead.`] : [];
      }
      return lines > 1000 ? [`${file}: ${lines} lines. Split it by concern (CONTRIBUTING.md, "Where code goes").`] : [];
    });
    const missing = Object.keys(LONG_FILES_TO_SPLIT).filter(file => !counted.some(([name]) => name === file));
    expect([...problems, ...missing.map(file => `${file} is listed but does not exist.`)]).toEqual([]);
  });

  test('the file-size check refuses a long file it was not told about, wherever it is', () => {
    expect(sourceFiles('apps').some(file => file.startsWith('apps/web/src/components/'))).toBe(true);
    expect(sourceFiles('packages').some(file => file.startsWith('packages/core/src/'))).toBe(true);
    expect(sourceFiles('apps').some(file => file.includes('/node_modules/') || file.includes('/.next/'))).toBe(false);
  });

  test('the Cloud SQL half of the Day-2 operations adapter cannot be made on its own', () => {
    // `pnpm typecheck` fails here when GcpCloudSqlOperations is no longer abstract (the directive is then unused).
    // @ts-expect-error -- abstract: half an adapter; GcpDay2OperationsAdapter is the whole one.
    const make = () => new GcpCloudSqlOperations();
    expect(typeof make).toBe('function');
  });
});
