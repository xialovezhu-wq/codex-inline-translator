import { globSync, readFileSync } from 'node:fs';
import { dirname, resolve } from 'node:path';
import ts from 'typescript';

const root = resolve(import.meta.dirname, '..');
const { workspaces } = JSON.parse(readFileSync(resolve(root, 'package.json'), 'utf8'));
const packages = globSync(workspaces.map(pattern => pattern + '/package.json'), { cwd: root });
if (!packages.length) throw new Error('No manga workspaces found');
const projects = [
  ...packages.map(manifest => resolve(root, dirname(manifest), 'tsconfig.json')),
  resolve(root, 'tsconfig.tests.json'),
  resolve(root, 'tsconfig.benchmark.json'),
  resolve(root, 'tsconfig.tools.json'),
];

// Use the same synthetic input as Vitest, without creating or reading a local install identity.
const identity = resolve(root, 'apps/extension/codex-identity.json');
const fixture = resolve(root, 'tests/extension/manifest-identity.json');
const input = file => resolve(file) === identity ? fixture : file;
const host = ts.createSolutionBuilderHost({
  ...ts.sys,
  fileExists: file => ts.sys.fileExists(input(file)),
  readFile: (file, encoding) => ts.sys.readFile(input(file), encoding),
  getModifiedTime: file => ts.sys.getModifiedTime(input(file)),
  writeFile(file) {
    // Build mode writes metadata even with noEmit. Never update a developer's cache.
    if (!file.endsWith('.tsbuildinfo')) throw new Error('Unexpected compiler output: ' + file);
  },
});

// Keep separate DOM, worker and test ambient types while sharing one compiler process.
console.log('Checking ' + projects.length + ' manga TypeScript projects');
process.exitCode = ts.createSolutionBuilder(host, projects, { noEmit: true, force: true }).build();
