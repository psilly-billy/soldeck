// One linter for the whole repository: `pnpm lint` (CI runs it before the tests).
//
// It looks for mistakes, not for style: formatting is left alone. The rule sets are the recommended
// ones of ESLint and typescript-eslint, the React hooks rules and the Next.js rules for the web app,
// plus a few rules that catch real bugs:
//   - a promise nobody waits for or handles (no-floating-promises), or one passed where a plain
//     function is expected, such as an onClick or a forEach (no-misused-promises). These need the
//     TypeScript types, so they run on the TypeScript files only;
//   - `==` where `===` was meant (eqeqeq; `== null` stays allowed, it means "null or undefined");
//   - a variable or import that is never used. A name starting with `_` is unused on purpose;
//   - an import used only as a type that is not marked `type` (consistent-type-imports).
// A `// eslint-disable-next-line <rule> -- <why>` comment is allowed only where the code is right and
// the rule is wrong for that line, and it must say why.
//
// It also keeps the code where it belongs (soldeck/import-boundaries, docs/adr/0018-package-boundaries.md):
//   - the web app (apps/web) never imports the worker (apps/worker), and the worker never imports the
//     web app. Code both need lives in a package: Google Cloud code in packages/gcp, the rest in
//     packages/core or packages/db;
//   - the scripts (scripts/) never import an app, and no product code imports a test;
//   - the packages are layered: packages/core imports no other code of Soldeck, packages/gcp imports
//     only packages/core, packages/db imports only packages/core and packages/gcp, and no package
//     imports an app or a script;
//   - a file in an `internal/` folder of a package (the parts of a store split by concern) is imported
//     only from inside the same package. Everything else uses the module those parts make up;
//   - product code never imports a fake (a `fakes/` folder), except the files that choose between the
//     fake cloud (`SOLDECK_USE_FAKE_CLOUD=true`) and Google, listed in FAKE_OR_REAL_CHOOSERS. Every
//     fake adapter lives in a `fakes/` folder (tests/package-boundaries.test.ts checks this).
// The rule sees `import`, `export ... from`, `import()` with a fixed text, `typeof import()`,
// `require()`, a function made by `createRequire`, and `import x = require()`, in every TypeScript and
// JavaScript file of the apps, the packages and the scripts. Tests may import anything.
import path from 'node:path';
import js from '@eslint/js';
import nextPlugin from '@next/eslint-plugin-next';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

/**
 * The files that pick the fake or the real adapter, and so may import a fake: by SOLDECK_USE_FAKE_CLOUD,
 * by an option their caller sets from it (records-rebuild-worker.ts, `useFake`), or (google-session.ts)
 * by VITEST for the signed-in session of the tests.
 * tests/package-boundaries.test.ts checks that each one exists, imports a fake and reads that setting.
 */
export const FAKE_OR_REAL_CHOOSERS = [
  'apps/web/src/runtime.ts',
  'apps/web/src/database-admin-api.ts',
  'apps/web/src/database-metrics-api.ts',
  'apps/web/src/service-domains-api.ts',
  'apps/web/src/operations-api.ts',
  'apps/web/src/external-resources-api.ts',
  'apps/web/src/managed-extras-api.ts',
  'apps/web/src/image-cleanup-api.ts',
  'apps/web/src/google-session.ts',
  'apps/web/src/app/api/environments/[id]/observe/route.ts',
  'apps/worker/src/main.ts',
  'apps/worker/src/records-rebuild-worker.ts',
  'packages/gcp/src/gcp-legacy-operator-google.ts',
];

const isFake = file => /(^|\/)fakes\//.test(file);
const packageOf = file => /^packages\/([^/]+)\//.exec(file)?.[1] ?? null;

/**
 * Which file may not import which. Paths are relative to the repository, with `/`. `target` may be a
 * function of the importing file and the imported one, for a rule that depends on both.
 */
const BOUNDARIES = [
  {
    from: /^apps\/web\//, target: /^apps\/worker\//,
    message: 'The web app may not import the worker. Move what both need into a package: Google Cloud code into packages/gcp, the rest into packages/core or packages/db.',
  },
  {
    from: /^apps\/worker\//, target: /^apps\/web\//,
    message: 'The worker may not import the web app. Move what both need into a package (packages/gcp, packages/core or packages/db).',
  },
  {
    from: /^packages\//, target: /^apps\//,
    message: 'A package may not import an app. Move the code it needs into a package (packages/gcp for Google Cloud code).',
  },
  {
    from: /^scripts\//, target: /^apps\//,
    message: 'A script may not import an app: `pnpm doctor` and the setup scripts must work without the apps\' files. Move the code it needs into a package (packages/gcp for Google Cloud code, else packages/core or packages/db).',
  },
  {
    from: /^packages\//, target: /^scripts\//,
    message: 'A package may not import a script. Move the code both need into the package.',
  },
  {
    from: /^(apps|packages|scripts)\//, target: /^tests\//,
    message: 'Product code may not import a test file. Move the code both need into the product code, and let the test import it.',
  },
  {
    from: /^packages\/core\//, target: /^packages\/(?!core\/)/,
    message: 'packages/core imports no other package: it holds the rules of Soldeck without a database, a network or Google Cloud. Move the code into packages/core, or the caller into packages/db or packages/gcp.',
  },
  {
    from: /^packages\/gcp\//, target: /^packages\/(?!core\/|gcp\/)/,
    message: 'packages/gcp may import only packages/core. A package that packages/gcp needed and that needed packages/gcp back would start half-loaded. Move the code into packages/gcp or packages/core.',
  },
  {
    from: /^packages\/db\//, target: /^packages\/(?!core\/|gcp\/|db\/)/,
    message: 'packages/db may import only packages/core and packages/gcp.',
  },
  {
    from: /^(apps|packages|scripts)\//,
    target: (file, target) => /^packages\/[^/]+\/src\/(.+\/)?internal\//.test(target) && packageOf(file) !== packageOf(target),
    message: 'A file in an `internal/` folder is a part of a module of its package, imported only from inside that package. Import the module instead (for packages/db, the store\'s own file, such as operations.ts).',
  },
  {
    from: /^(apps|packages|scripts)\//, target: (_file, target) => isFake(target),
    allowFrom: file => FAKE_OR_REAL_CHOOSERS.includes(file) || isFake(file),
    message: `Only the files that choose between the fake cloud and Google may import a fake: ${FAKE_OR_REAL_CHOOSERS.join(', ')}. Take the adapter from one of them, or add the file to FAKE_OR_REAL_CHOOSERS in eslint.config.mjs if it really chooses.`,
  },
];

const repositoryRoot = import.meta.dirname;
/** Where an import points, as a path relative to the repository; null for a package from the registry or Node.js. */
function importedPath(fromFile, specifier) {
  const workspace = {
    '@soldeck/core': 'packages/core/src', '@soldeck/db': 'packages/db/src', '@soldeck/gcp': 'packages/gcp/src',
    '@soldeck/web': 'apps/web/src', '@soldeck/worker': 'apps/worker/src', '@': 'apps/web/src',
  };
  let absolute;
  if (specifier.startsWith('.')) absolute = path.resolve(path.dirname(fromFile), specifier);
  else {
    const name = Object.keys(workspace).find(prefix => specifier === prefix || specifier.startsWith(prefix + '/'));
    if (!name) return null;
    absolute = path.join(repositoryRoot, workspace[name], specifier.slice(name.length));
  }
  return path.relative(repositoryRoot, absolute).split(path.sep).join('/');
}

const importBoundaries = {
  meta: { type: 'problem', schema: [], docs: { description: 'Keeps the web app, the worker, the packages and the fakes apart.' } },
  create(context) {
    const file = path.relative(repositoryRoot, context.filename).split(path.sep).join('/');
    const rules = BOUNDARIES.filter(rule => rule.from.test(file) && !rule.allowFrom?.(file));
    if (!rules.length) return {};
    /** The fixed text of a specifier: a string, or a template literal without `${}`; else null. */
    const fixedText = node => {
      if (!node) return null;
      if (node.type === 'Literal' && typeof node.value === 'string') return node.value;
      if (node.type === 'TemplateLiteral' && node.expressions.length === 0) return node.quasis[0].value.cooked;
      if (node.type === 'TSLiteralType') return fixedText(node.literal);
      return null;
    };
    const check = node => {
      const specifier = fixedText(node);
      if (specifier === null) return;
      const target = importedPath(context.filename, specifier);
      if (target === null) return;
      for (const rule of rules) {
        const refused = typeof rule.target === 'function' ? rule.target(file, target) : rule.target.test(target);
        if (refused) context.report({ node, message: rule.message });
      }
    };
    // Names that load a module like `require`: `require` itself and what `createRequire(...)` made.
    const requireNames = new Set(['require']);
    const isCreateRequire = node => node?.type === 'CallExpression'
      && ((node.callee.type === 'Identifier' && node.callee.name === 'createRequire')
        || (node.callee.type === 'MemberExpression' && node.callee.property.type === 'Identifier' && node.callee.property.name === 'createRequire'));
    return {
      ImportDeclaration: node => check(node.source),
      ExportNamedDeclaration: node => check(node.source),
      ExportAllDeclaration: node => check(node.source),
      ImportExpression: node => check(node.source),
      // typescript-eslint 8 names the text `source`; older versions `argument`.
      TSImportType: node => check(node.source ?? node.argument),
      TSImportEqualsDeclaration: node => {
        if (node.moduleReference.type === 'TSExternalModuleReference') check(node.moduleReference.expression);
      },
      VariableDeclarator: node => {
        if (node.id.type === 'Identifier' && isCreateRequire(node.init)) requireNames.add(node.id.name);
      },
      CallExpression: node => {
        const loads = (node.callee.type === 'Identifier' && requireNames.has(node.callee.name)) || isCreateRequire(node.callee);
        if (loads) check(node.arguments[0]);
      },
    };
  },
};

export default tseslint.config(
  {
    ignores: [
      '**/node_modules/**', '**/.next/**', '**/dist/**', '**/coverage/**',
      '.local/**', 'backups/**', '.scratch/**', '**/.terraform/**',
      'apps/web/next-env.d.ts',
    ],
  },
  { linterOptions: { reportUnusedDisableDirectives: 'error' } },

  js.configs.recommended,
  tseslint.configs.recommended,

  // Every file runs on Node.js or in the browser; the web app's components use both sets of names.
  {
    languageOptions: {
      ecmaVersion: 2024,
      sourceType: 'module',
      globals: { ...globals.node, ...globals.browser },
    },
    rules: {
      eqeqeq: ['error', 'always', { null: 'ignore' }],
      // Off: every control-character class in the code is there on purpose, to refuse names, paths
      // and text that contain control characters.
      'no-control-regex': 'off',
      // A variable assigned once, after a closure that reads it was made (a timer the callback clears),
      // cannot be const.
      'prefer-const': ['error', { ignoreReadBeforeAssign: true }],
      'no-unused-vars': 'off',
      '@typescript-eslint/no-unused-vars': ['error', {
        args: 'after-used',
        argsIgnorePattern: '^_',
        varsIgnorePattern: '^_',
        caughtErrorsIgnorePattern: '^_',
        destructuredArrayIgnorePattern: '^_',
        ignoreRestSiblings: true,
      }],
    },
  },

  // The rules that need the TypeScript types. projectService finds the nearest tsconfig.json for
  // each file (the web app has its own).
  {
    files: ['**/*.ts', '**/*.tsx'],
    languageOptions: {
      parserOptions: { projectService: true, tsconfigRootDir: import.meta.dirname },
    },
    rules: {
      '@typescript-eslint/no-floating-promises': 'error',
      // A promise-returning function where a plain one is expected (setTimeout, setInterval, forEach,
      // an event emitter) loses its errors. JSX event handlers are not checked: React ignores what a
      // handler returns, and every async handler in the web app catches its own errors and shows them.
      '@typescript-eslint/no-misused-promises': ['error', { checksVoidReturn: { attributes: false } }],
      '@typescript-eslint/await-thenable': 'error',
      // A name used only as a type is imported with `type`, so the import disappears from the built
      // code and cannot start a module (or pull server code into the browser) by accident.
      // `typeof import('…')` stays allowed: vi.mock and vi.importActual need it.
      '@typescript-eslint/consistent-type-imports': ['error', { disallowTypeAnnotations: false }],
    },
  },

  // React hooks, for the web app and the tests that render its components: the two rules that find
  // real mistakes in code that runs without the React Compiler (a hook called conditionally, an effect
  // or memo that misses a value it reads). The plugin's other recommended rules check what the React
  // Compiler can optimise; Soldeck does not use the compiler, and the code they flag (a state update
  // inside an effect, a ref read while rendering) is correct without it.
  {
    files: ['apps/web/**/*.{ts,tsx}', 'tests/**/*.tsx'],
    plugins: { 'react-hooks': reactHooks },
    rules: {
      'react-hooks/rules-of-hooks': 'error',
      'react-hooks/exhaustive-deps': 'error',
    },
  },
  // Where code may import from (see the top of this file). Tests are not checked: they import anything.
  {
    files: ['apps/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}', 'packages/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}', 'scripts/**/*.{ts,tsx,mts,cts,js,jsx,mjs,cjs}'],
    plugins: { soldeck: { rules: { 'import-boundaries': importBoundaries } } },
    rules: { 'soldeck/import-boundaries': 'error' },
  },
  {
    files: ['apps/web/**/*.{ts,tsx,mjs}'],
    plugins: { '@next/next': nextPlugin },
    settings: { next: { rootDir: 'apps/web/' } },
    rules: { ...nextPlugin.configs.recommended.rules, ...nextPlugin.configs['core-web-vitals'].rules },
  },
);
