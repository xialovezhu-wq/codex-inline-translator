import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import test from 'node:test';

test('test plan uses the source tree, de-duplicates app configs and reports unsupported discovery', t => {
  const parent = mkdtempSync(join(tmpdir(), 'test plan-'));
  t.after(() => rmSync(parent, { recursive: true, force: true }));
  const root = join(parent, '翻译');
  const write = (path, body = '') => {
    mkdirSync(dirname(join(root, path)), { recursive: true });
    writeFileSync(join(root, path), body);
  };
  write('package.json', JSON.stringify({name: 'codex-inline-translator', scripts: {test: 'node --test bridge/*.test.mjs'}}));
  write('extensions/manga/package.json', JSON.stringify({name: 'manga-translate-web', scripts: {test: 'vitest run'}}));
  write('extensions/web/package.json', JSON.stringify({name: 'kiss-translator', scripts: {test: 'react-app-rewired test'}}));
  write('bridge/ui/a.test.cjs');
  write('bridge/node_modules/ignored.test.mjs');
  write('extensions/manga/tests/a.test.ts');
  write('extensions/manga/apps/b.test.ts');
  write('extensions/web/src/c.test.js');
  write('extensions/manga/vitest.config.ts', "export default {test:{include:['tests/**/*.test.ts']}}");
  write('extensions/manga/apps/other.vitest.config.ts', "export default {test:{include:['apps/b.test.ts','tests/a.test.ts']}}");
  write('extensions/manga/apps/sub.vitest.config.ts', "export default {test:{include:['apps/b.test.ts']}}");
  const cli = join(root, 'scripts/test-plan.mjs');
  mkdirSync(dirname(cli));
  copyFileSync(new URL('../scripts/test-plan.mjs', import.meta.url), cli);
  const plan = (...args) => JSON.parse(execFileSync(process.execPath, [cli, ...args], {cwd: parent}));
  for (const name of ['extensions/manga/packages', 'extensions/manga/benchmark']) {
    mkdirSync(join(root, name), { recursive: true });
  }
  const checkCI = () => execFileSync(process.execPath, [cli, '--check-ci'], { cwd: parent, stdio: 'pipe' });
  const first = plan();
  assert.equal(first.executed, false);
  assert.equal(first.totalFiles, 4);
  assert.deepEqual(first.outsideDefaults, ['bridge/ui/a.test.cjs', 'extensions/manga/apps/b.test.ts']);
  assert.equal(first.suites.flatMap(suite => suite.files).length, 4);
  assert.deepEqual(first.unplanned, []);
  assert.throws(checkCI, e => e.status === 1 && e.stderr.includes('apps/b.test.ts'));
  write('extensions/manga/vitest.config.ts', "export default {test:{include:['tests/**/*.test.ts','apps/**/*.test.ts']}}");
  const expanded = plan();
  assert.deepEqual(expanded.outsideDefaults, ['bridge/ui/a.test.cjs']);
  assert.equal(expanded.suites.find(s => s.id === 'manga').count, 2);
  assert.equal(expanded.suites.flatMap(s => s.files).length, 4);
  checkCI();
  write('extensions/manga/vitest.config.ts', "throw Error('do not execute'); export default {test:{include:patterns}}");
  write('scripts/unknown.test.mjs');
  assert.throws(checkCI, e => e.status === 1 && e.stderr.includes('unknown.test.mjs') && e.stderr.includes('vitest.config.ts'));
  const next = plan('--summary');
  assert.deepEqual(next.unverified, ['extensions/manga/vitest.config.ts']);
  assert.deepEqual(next.unplanned, ['scripts/unknown.test.mjs']);
  assert.ok(next.suites.every(suite => !('files' in suite)));
});
