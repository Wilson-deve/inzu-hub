import js from '@eslint/js';
import { defineConfig } from 'eslint/config';
import globals from 'globals';
import tseslint from 'typescript-eslint';
import boundaries from 'eslint-plugin-boundaries';
import prettierConfig from 'eslint-config-prettier';

export default defineConfig(
  {
    ignores: ['dist/**', 'src/generated/**', 'drizzle/**', 'node_modules/**'],
  },
  js.configs.recommended,
  ...tseslint.configs.strictTypeChecked,
  {
    languageOptions: {
      globals: {
        ...globals.node,
      },
      parserOptions: {
        projectService: {
          allowDefaultProject: [
            'eslint.config.mjs',
            'commitlint.config.cjs',
            'vitest.config.ts',
            'drizzle.config.ts',
            'scripts/*.ts',
          ],
        },
        tsconfigRootDir: import.meta.dirname,
      },
    },
    plugins: {
      boundaries,
    },
    settings: {
      'boundaries/elements': [
        {
          type: 'domain',
          pattern: 'src/modules/*/domain',
          partialMatch: false,
          capture: ['module'],
        },
        {
          type: 'module',
          pattern: 'src/modules/*',
          partialMatch: false,
          capture: ['module'],
        },
        {
          type: 'shared',
          pattern: ['src/shared', 'src/config', 'src/db'],
          partialMatch: false,
        },
        {
          type: 'app',
          pattern: 'src',
          partialMatch: false,
        },
      ],
      'boundaries/files': [
        {
          pattern: 'src/modules/*/index.ts',
          category: 'module-entry',
        },
      ],
    },
    rules: {
      '@typescript-eslint/no-explicit-any': 'error',
      '@typescript-eslint/no-unused-vars': [
        'error',
        { argsIgnorePattern: '^_', varsIgnorePattern: '^_' },
      ],
      '@typescript-eslint/require-await': 'off',

      'boundaries/dependencies': [
        'error',
        {
          checkAllOrigins: true,
          default: 'allow',
          policies: [
            // 1. Modules may only import ANOTHER module's index.ts (never internal files)
            {
              from: { element: { type: ['module', 'domain'] } },
              disallow: {
                to: {
                  element: { type: ['module', 'domain'] },
                  file: { categories: { noneOf: ['module-entry'] } },
                },
              },
              message: "Modules may only import another module's public index.ts entry point.",
            },
            // 2. Re-allow imports within the SAME module
            {
              from: { element: { type: ['module', 'domain'] } },
              allow: {
                to: {
                  element: {
                    type: ['module', 'domain'],
                    captured: { module: '{{ from.element.captured.module }}' },
                  },
                },
              },
            },
            // 3. domain/ must stay pure: no shared/db/config and no express/drizzle-orm/ioredis
            {
              from: { element: { type: 'domain' } },
              disallow: [
                { to: { element: { type: 'shared' } } },
                {
                  to: {
                    module: {
                      origin: 'external',
                      source: ['express', 'drizzle-orm', 'ioredis'],
                    },
                  },
                },
              ],
              message:
                'domain/ must stay pure and cannot import express, drizzle-orm, ioredis, or shared/db/config.',
            },
          ],
        },
      ],
    },
  },
  prettierConfig,
);
