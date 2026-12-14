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
import js from '@eslint/js';
import nextPlugin from '@next/eslint-plugin-next';
import reactHooks from 'eslint-plugin-react-hooks';
import globals from 'globals';
import tseslint from 'typescript-eslint';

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
  {
    files: ['apps/web/**/*.{ts,tsx,mjs}'],
    plugins: { '@next/next': nextPlugin },
    settings: { next: { rootDir: 'apps/web/' } },
    rules: { ...nextPlugin.configs.recommended.rules, ...nextPlugin.configs['core-web-vitals'].rules },
  },
);
