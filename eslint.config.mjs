// ESLint 9 flat config (ESM) for the PrismX Electron + TypeScript project.
//
// Deliberately uses the NON-type-checked `tseslint.configs.recommended` variant:
// this repo must stay lintable from a cold checkout without a full TypeScript
// project graph, and `recommendedTypeChecked` would drown the baseline in
// no-unsafe-* / strict-boolean-expressions noise.
//
// Measurement baseline only — see eslint-baseline.md.
import tseslint from 'typescript-eslint';

export default tseslint.config(
  {
    name: 'prismx/ignores',
    ignores: [
      'dist/**',
      'release/**',
      'bin/**',
      'node_modules/**',
      '_tmptest/**',
      // Generated Playwright output (transform cache, HTML report, traces).
      '_e2etmp/**',
      'playwright-report/**',
      'test-results/**',
      // Throwaway Electron probe scripts created by a separate process under
      // tests/e2e/ — not product code. Real E2E specs (*.spec.ts) stay linted.
      'tests/e2e/_*.mjs',
    ],
  },

  // Parses TS/TSX with @typescript-eslint/parser and turns on the
  // non-type-checked recommended rule set.
  ...tseslint.configs.recommended,

  {
    name: 'prismx/linter-options',
    linterOptions: {
      // Surface `eslint-disable` comments that no longer suppress anything.
      reportUnusedDisableDirectives: 'warn',
    },
  },

  {
    name: 'prismx/source-files',
    files: [
      'src/**/*.{ts,tsx,mjs,cjs}',
      'tests/**/*.{ts,tsx,mjs,cjs}',
      'scripts/**/*.{ts,tsx,mjs,cjs}',
    ],
    languageOptions: {
      sourceType: 'module',
      parserOptions: {
        ecmaVersion: 'latest',
        // NOTE: ecmaFeatures.jsx is intentionally NOT set here. The parser
        // enables JSX per-file for .tsx; forcing it on for .ts would break
        // angle-bracket type assertions.
      },
    },
    rules: {
      // Empty blocks are errors. A block that contains a comment is NOT empty
      // to ESLint, so `catch { /* teardown */ }` passes while `catch {}` fails —
      // that is the intended ergonomics.
      'no-empty': ['error', { allowEmptyCatch: false }],

      // The codebase has zero `any` today; keep it that way.
      '@typescript-eslint/no-explicit-any': 'error',

      // Bare `@ts-ignore` is an error; a described one (`@ts-ignore -- why`)
      // is allowed. Same policy for `@ts-expect-error` / `@ts-nocheck`.
      // tests/core.test.ts relies on this: it needs `@ts-ignore` for the
      // explicit `.ts` import specifiers Node's native TS loader requires.
      '@typescript-eslint/ban-ts-comment': [
        'error',
        {
          'ts-expect-error': 'allow-with-description',
          'ts-ignore': 'allow-with-description',
          'ts-nocheck': 'allow-with-description',
          'ts-check': false,
          minimumDescriptionLength: 3,
        },
      ],

      // Discourage stray debug logging in application code only. Build/packaging
      // scripts under scripts/ and the test harness legitimately print to stdout,
      // so the rule is scoped to src/** in a separate block below.
      // 'no-console' — see prismx/app-console
    },
  },

  {
    name: 'prismx/app-console',
    files: ['src/**/*.{ts,tsx,mjs,cjs}'],
    rules: {
      'no-console': ['warn', { allow: ['warn', 'error'] }],
    },
  },

  {
    name: 'prismx/commonjs',
    files: ['**/*.cjs'],
    languageOptions: {
      sourceType: 'commonjs',
    },
    rules: {
      // CommonJS has no `import`, so require() is the only option here. The
      // typescript-eslint recommended set enables this as an error, which can
      // never pass for a .cjs file — a false positive, disabled for that scope.
      '@typescript-eslint/no-require-imports': 'off',
    },
  },
);
