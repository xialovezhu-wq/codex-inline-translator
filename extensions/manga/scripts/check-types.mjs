import { globSync, readFileSync } from 'node:fs';
import { dirname, relative, resolve } from 'node:path';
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

// Check the compiler's actual source set, not comments in generated bundles or string literals.
const disabled = new Set();
host.afterProgramEmitAndDiagnostics = builder => {
  const program = builder.getProgram();
  const options = program.getCompilerOptions();
  if (options.noCheck) disabled.add(relative(root, options.configFilePath));
  for (const file of program.getSourceFiles()) {
    if (file.isDeclarationFile || program.isSourceFileFromExternalLibrary(file)) continue;
    for (const { pos, end } of ts.getLeadingCommentRanges(file.text, 0) ?? []) {
      if (/^\/\/\/?\s*@ts-nocheck(?:\s|:|$)/i.test(file.text.slice(pos, end))) {
        disabled.add(relative(root, file.fileName));
      }
    }
  }
};

// Keep separate DOM, worker and test ambient types while sharing one compiler process.
console.log('Checking ' + projects.length + ' manga TypeScript projects');
process.exitCode = ts.createSolutionBuilder(host, projects, { noEmit: true, force: true }).build();
if (disabled.size) {
  for (const file of disabled) console.error(file + ': file-wide type checking disabled');
  process.exitCode = 1;
}
