// Resolve the linter and plugins from the same locked dependency tree as react-scripts.
const { globSync, readFileSync } = require('node:fs');
const { createRequire } = require('node:module');
const { dirname, resolve } = require('node:path');
const root = resolve(__dirname, '../..');
const scripts = createRequire(require.resolve('react-scripts/package.json'));
const { ESLint } = scripts('eslint');
const plugins = dirname(scripts.resolve('eslint-config-react-app/package.json'));
const zx = globSync('extensions/web/src/scripts/**/*.mjs', { cwd: root })
  .filter(file => readFileSync(resolve(root, file), 'utf8').startsWith('#!/usr/bin/env zx'));

// Cover both dot and literal bracket property access, including optional calls.
const member = (path, name) => `:matches([${path}.name="${name}"],[${path}.value="${name}"])`;
const browserFiles = ['extensions/web/src/**', 'extensions/web/public/**'];
const baseConfig = {
  env: { es2022: true },
  parserOptions: { ecmaVersion: 'latest', sourceType: 'module', ecmaFeatures: { jsx: true } },
  plugins: ['react', 'react-hooks', 'jest'],
  rules: {
    'no-undef': 'error',
    'react/jsx-no-undef': 'error',
    'no-async-promise-executor': 'error',
    'no-unreachable': 'error',
    'no-constant-condition': ['error', { checkLoops: false }],
    'no-constant-binary-expression': 'error',
    'no-dupe-keys': 'error',
    'no-dupe-else-if': 'error',
    'no-duplicate-case': 'error',
    'no-fallthrough': 'error',
    'array-callback-return': 'error',
    'no-unused-expressions': ['error', { allowShortCircuit: true, allowTernary: true }],
    'no-const-assign': 'error',
    'no-import-assign': 'error',
    'no-invalid-regexp': 'error',
    'valid-typeof': 'error',
  },
  overrides: [
    { files: ['bridge/**', 'scripts/**', 'extensions/web/*', 'extensions/web/src/scripts/**', 'extensions/web/src/rules.js'], env: { node: true } },
    { files: ['**/*.cjs'], parserOptions: { sourceType: 'script' } },
    { files: ['bridge/ui/*.js'], env: { browser: true, node: false } },
    { files: ['extensions/web/src/**'], globals: {
      ...require('./package.json').eslintConfig.globals,
      process: 'readonly', require: 'readonly', module: 'readonly',
    } },
    ...(zx.length ? [{ files: zx, globals: { fs: 'readonly', path: 'readonly', cd: 'readonly', chalk: 'readonly', $: 'readonly' } }] : []),
    {
      files: browserFiles,
      excludedFiles: ['extensions/web/src/scripts/**', 'extensions/web/src/rules.js'],
      env: { browser: true },
      rules: {
        'react-hooks/rules-of-hooks': 'error',
        'no-restricted-syntax': ['error', {
          selector: 'CallExpression[arguments.length=1]' +
            ':matches([callee.object.object.name=/^(browser|chrome)$/],[callee.object.object.property.name=/^(browser|chrome)$/])' +
            member('callee.object.property', 'action') + member('callee.property', 'setIcon'),
          message: 'Use chromeCallback and ignoreMissingTab for MV3 action.setIcon. The legacy polyfill can miss lastError.',
        }, {
          selector: 'CallExpression' + member('callee.object.property', 'onMessage') + member('callee.property', 'removeListener'),
          message: 'Remove the listener from the event captured at registration. The runtime may already have reloaded.',
        }],
      },
    },
    {
      files: ['extensions/web/src/**/__tests__/**', 'extensions/web/src/**/*.{spec,test}.*'],
      env: { node: true, jest: true },
      globals: { chrome: 'readonly' },
      rules: {
        'jest/valid-expect': 'error',
        'jest/valid-expect-in-promise': 'error',
        'jest/no-conditional-expect': 'error',
        'jest/no-focused-tests': 'error',
        'jest/no-identical-title': 'error',
        'jest/expect-expect': 'error',
      },
    },
    {
      files: ['bridge/**/*.{spec,test}.*', 'scripts/**/*.{spec,test}.*'],
      rules: { 'no-restricted-syntax': ['error', {
        selector: 'ExpressionStatement > CallExpression[callee.object.name="assert"][callee.property.name=/^(rejects|doesNotReject)$/]',
        message: 'Await or return the promise from this asynchronous assertion.',
      }] },
    },
  ],
};

async function main() {
  const eslint = new ESLint({ cwd: root, useEslintrc: false, resolvePluginsRelativeTo: plugins, baseConfig });
  const results = await eslint.lintFiles([
    'bridge/**/*.{js,mjs,cjs}', 'scripts/**/*.{js,mjs,cjs}',
    'extensions/web/*.{js,mjs,cjs}', 'extensions/web/{src,public}/**/*.{js,jsx,mjs,cjs}',
  ]);
  const errors = ESLint.getErrorResults(results);
  if (errors.length) {
    const formatter = await eslint.loadFormatter('stylish');
    console.error(formatter.format(errors));
    process.exitCode = 1;
  }
  console.log('ESLint:', results.length, 'files checked');
}
main().catch(error => { console.error(error); process.exitCode = 1; });
