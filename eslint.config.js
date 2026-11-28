// ESLint flat config, shared by every workspace (ESLint looks upward from each workspace's cwd).
import js from '@eslint/js';
import prettier from 'eslint-config-prettier';
import globals from 'globals';
import tseslint from 'typescript-eslint';

export default tseslint.config(
  { ignores: ['**/node_modules/**', '**/dist/**', '**/coverage/**'] },
  js.configs.recommended,
  ...tseslint.configs.strict,
  {
    languageOptions: {
      ecmaVersion: 2023,
      sourceType: 'module',
      globals: { ...globals.node },
    },
    rules: {
      '@typescript-eslint/consistent-type-imports': 'error',
      'no-console': 'error',
    },
  },
  {
    // P6: the dashboard runs in the browser.
    files: ['apps/web/src/**/*.{ts,tsx}'],
    languageOptions: { globals: { ...globals.browser } },
  },
  {
    // CLAUDE.md: packages/domain is pure. No I/O, no wall clock, no unseeded randomness.
    // Globs resolve relative to this file, whichever workspace ESLint runs from.
    files: ['packages/domain/src/**/*.ts'],
    rules: {
      'no-restricted-imports': [
        'error',
        {
          patterns: [
            {
              group: [
                'node:*',
                'fs',
                'fs/*',
                'path',
                'os',
                'http',
                'https',
                'net',
                'child_process',
              ],
              message: '@twin/domain must stay pure: no I/O or Node built-ins.',
            },
          ],
        },
      ],
      'no-restricted-syntax': [
        'error',
        {
          selector: "CallExpression[callee.object.name='Date'][callee.property.name='now']",
          message: 'Use sim time from SimClock, never Date.now() in the domain.',
        },
        {
          selector: "NewExpression[callee.name='Date']",
          message: 'Use sim time (epoch ms) passed in, never new Date() in the domain.',
        },
        {
          selector: "CallExpression[callee.object.name='Math'][callee.property.name='random']",
          message: 'Use the seeded PRNG stream, never Math.random() in the domain.',
        },
      ],
    },
  },
  prettier,
);
