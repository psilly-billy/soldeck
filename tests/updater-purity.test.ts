/**
 * The supervisor keeps running while an update replaces node_modules and the files of the folder, so it and the
 * updater load nothing but Node's own modules and each other, and load all of it when they start: no package, no
 * TypeScript, no import that runs later (`import()`, `require`). Checked by parsing every file it loads, following
 * its relative imports. And `pnpm start` runs it.
 */
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative, resolve } from 'node:path';
import ts from 'typescript';
import { describe, expect, test } from 'vitest';

const ROOT = join(__dirname, '..');
const UPDATER = join(ROOT, 'scripts', 'soldeck', 'updater');
const source = (file: string) => readFileSync(file, 'utf8').replace(/\r\n/g, '\n');

interface Found { specifiers: string[]; problems: string[] }

function importsIn(text: string): Found {
  const tree = ts.createSourceFile('module.mjs', text, ts.ScriptTarget.Latest, true, ts.ScriptKind.JS);
  const found: Found = { specifiers: [], problems: [] };
  const visit = (node: ts.Node) => {
    if ((ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      found.specifiers.push(node.moduleSpecifier.text);
    }
    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) found.problems.push('a dynamic import()');
      if (ts.isIdentifier(node.expression) && ['require', 'createRequire'].includes(node.expression.text)) found.problems.push(`${node.expression.text}()`);
    }
    if (ts.isIdentifier(node) && node.text === 'createRequire') found.problems.push('createRequire');
    ts.forEachChild(node, visit);
  };
  visit(tree);
  return found;
}

/** Every file the supervisor loads, from launch.mjs and every file in updater/, with what is wrong in each. */
function walk(): Map<string, string[]> {
  const seen = new Map<string, string[]>();
  const pending = [join(ROOT, 'scripts', 'soldeck', 'launch.mjs'), ...readdirSync(UPDATER).filter(name => name.endsWith('.mjs')).map(name => join(UPDATER, name))];
  while (pending.length) {
    const file = pending.pop()!;
    if (seen.has(file)) continue;
    const { specifiers, problems } = importsIn(source(file));
    for (const specifier of specifiers) {
      if (specifier.startsWith('node:')) continue;
      if (!specifier.startsWith('.') || !specifier.endsWith('.mjs')) {
        problems.push(`imports "${specifier}" (only node: modules and relative .mjs files)`);
        continue;
      }
      pending.push(resolve(dirname(file), specifier));
    }
    seen.set(file, problems);
  }
  return seen;
}

describe('the supervisor and the updater', () => {
  test('load only Node\'s own modules and plain JavaScript files of their own, all at start', () => {
    const files = walk();
    const named = [...files.keys()].map(file => relative(ROOT, file).replaceAll('\\', '/')).sort();
    expect(named).toEqual(expect.arrayContaining([
      'scripts/soldeck/launch.mjs', 'scripts/soldeck/updater/git-release.mjs', 'scripts/soldeck/updater/install.mjs',
      'scripts/soldeck/updater/maintenance-page.mjs', 'scripts/soldeck/updater/maintenance-server.mjs', 'scripts/soldeck/updater/phase-labels.mjs',
      'scripts/soldeck/updater/prefetch.mjs',
      'scripts/soldeck/updater/rollback.mjs', 'scripts/soldeck/updater/state.mjs', 'scripts/soldeck/updater/supervisor.mjs',
      'scripts/soldeck/updater/version.mjs', 'scripts/soldeck/release-version.mjs', 'packages/core/src/windows-system-root.mjs',
    ]));
    const problems = [...files].flatMap(([file, list]) => list.map(problem => `${relative(ROOT, file)}: ${problem}`));
    expect(problems).toEqual([]);
  });

  test('the check finds what it looks for', () => {
    expect(importsIn("import pg from 'pg';\nexport { x } from './y.js';\nimport { a } from 'node:fs';").specifiers).toEqual(['pg', './y.js', 'node:fs']);
    expect(importsIn("const m = await import('pg');\nconst r = require('x');\nconst q = createRequire(import.meta.url);").problems)
      .toEqual(['a dynamic import()', 'require()', 'createRequire()', 'createRequire']);
  });

  test('pnpm start runs the supervisor, which runs start.ts as before (node --import tsx)', () => {
    const pkg = JSON.parse(source(join(ROOT, 'package.json'))) as { scripts: Record<string, string> };
    expect(pkg.scripts.start).toBe('node scripts/soldeck/launch.mjs');
    const supervisor = source(join(UPDATER, 'supervisor.mjs'));
    expect(supervisor).toContain("args: ['--import', 'tsx', join(this.rootDir, 'scripts', 'soldeck', 'start.ts'), ...args]");
    expect(supervisor).toContain("stdio: ['inherit', 'inherit', 'inherit', 'ipc']");
    const launch = source(join(ROOT, 'scripts', 'soldeck', 'launch.mjs'));
    // Signals are passed on only where the console does not give them to start.ts itself.
    expect(launch).toContain('supervisor.onSignal(signal, !isWindows)');
    expect(launch).toContain('process.exit(code ?? 1)');
  });
});
