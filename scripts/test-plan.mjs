// Static discovery only. Never import project code or run the commands in this plan.
import { lstatSync, readFileSync, readdirSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';

const root = fileURLToPath(new URL('../', import.meta.url));
const manga = 'extensions/manga', web = 'extensions/web';
const read = p => readFileSync(join(root, p), 'utf8');
const file = p => !!statSync(join(root, p), { throwIfNoEntry: false })?.isFile();
const manifest = dir => JSON.parse(read(dir + '/package.json'));
const project = manifest('.'), mangaPkg = manifest(manga), webPkg = manifest(web);
if (project.name !== 'codex-inline-translator' || mangaPkg.name !== 'manga-translate-web' || webPkg.name !== 'kiss-translator') {
  throw Error('Expected the translator root and both extensions beside scripts/.');
}

const scope = ['bridge', 'scripts', manga + '/tests', manga + '/apps', manga + '/packages', manga + '/benchmark', web + '/src'];
const directory = p => !!lstatSync(join(root, p), { throwIfNoEntry: false })?.isDirectory();
const directoriesMissing = scope.filter(p => !directory(p));
const candidate = p => /\.(test|spec)\.[^/]+$|\.vitest\.config\.ts$/.test(p);
function walk(dir) {
  return readdirSync(join(root, dir), {withFileTypes: true}).flatMap(e => {
    const p = dir + '/' + e.name;
    if (e.isDirectory() && !/^(?:\.|node_modules$|vendor$|build$|dist(?:-|$)|coverage$)/.test(e.name)) return walk(p);
    return e.isFile() && candidate(p) ? [p] : [];
  });
}

// Use the files on disk, including untracked tests in a worktree or a source archive.
const paths = scope.filter(p => !directoriesMissing.includes(p)).flatMap(walk);
const tests = paths.filter(p => !p.endsWith('.vitest.config.ts')).sort();
const suites = [], remaining = new Set(tests), unverified = [];
function add(id, cwd, command, files) {
  for (const p of files) remaining.delete(p);
  suites.push({id, cwd, command, count: files.length, files: process.argv.includes('--summary') ? undefined : files});
}

// Read the repository's literal include lists. Computed configuration requires runner discovery.
function vitest(config) {
  const list = read(config).match(/\btest\s*:\s*\{\s*include\s*:\s*\[([^\]]*)\]\s*,?\s*\}/)?.[1];
  const items = list?.split(',').map(s => s.trim()).filter(Boolean);
  if (!items?.every(s => /^['"][\w./*-]+['"]$/.test(s))) {
    unverified.push(config);
    return [];
  }
  const patterns = items.map(s => s.slice(1, -1));
  const matches = new Set();
  for (const pattern of patterns) {
    const group = pattern.match(/^([\w./-]+)\/\*\*\/\*\.test\.ts$/);
    if (group) {
      const prefix = manga + '/' + group[1] + '/';
      for (const p of tests) if (p.startsWith(prefix) && p.endsWith('.test.ts')) matches.add(p);
    } else if (pattern.includes('*')) unverified.push(config);
    else if (tests.includes(manga + '/' + pattern)) matches.add(manga + '/' + pattern);
  }
  return [...matches];
}
if (project.scripts?.test === 'node --test bridge/*.test.mjs') {
  add('bridge', '.', 'npm test', tests.filter(p => /^bridge\/[^/]+\.test\.mjs$/.test(p)));
} else unverified.push('package.json#test');
const useVitest = mangaPkg.scripts?.test === 'vitest run';
if (useVitest && file(manga + '/vitest.config.ts')) {
  add('manga', manga, 'npm test', vitest(manga + '/vitest.config.ts'));
} else unverified.push(manga + '/package.json#test');
if (webPkg.scripts?.test === 'react-app-rewired test') {
  add('web', web, 'npm test -- --watchAll=false', tests.filter(p => /^extensions\/web\/src\/.*\.(?:test|spec)\.[jt]sx?$/.test(p)));
} else unverified.push(web + '/package.json#test');

const outsideDefaults = [...remaining];
const ui = outsideDefaults.filter(p => /^bridge\/ui\/[^/]+\.test\.cjs$/.test(p));
if (ui.length) add('bridge-ui', '.', 'node --test bridge/ui/*.test.cjs', ui);
const extras = paths.filter(p => useVitest && p.endsWith('.vitest.config.ts') && p.startsWith(manga + '/apps/'))
  .map(config => ({config, files: vitest(config)})).sort((a,b) => b.files.length - a.files.length);
for (const {config, files} of extras) {
  const fresh = files.filter(p => remaining.has(p));
  if (!fresh.length) continue;
  const args = (fresh.length === files.length ? [config] : [config, ...fresh]).map(p => p.slice(manga.length + 1));
  if (args.every(s => /^[\w./-]+$/.test(s))) {
    add('manga-app:' + args[0].split('/').pop().split('.')[0], manga, 'npm test -- --config ' + args.join(' '), fresh);
  }
}
if (webPkg.scripts?.['test:subtitle-segmentation']) add('subtitles', web, 'npm run test:subtitle-segmentation', []);
for (const id of ['fast-inpaint', 'inpaint-latency']) {
  add(id, '.', 'extensions/manga/node_modules/.bin/tsx scripts/verify-' + id + '.ts', []);
}

const pnpm = web + '/node_modules/.pnpm';
const jsdom = directory(pnpm) && readdirSync(join(root, pnpm)).find(name => name.startsWith('jsdom@'));
const appManifest = manga + '/apps/extension/manifest.ts';
const required = [
  manga + '/vitest.config.ts', appManifest, web + '/src/config/app.js',
  'package-lock.json', manga + '/package-lock.json', web + '/pnpm-lock.yaml',
  project.dependencies?.ws ? 'node_modules/ws/index.js' : 'bridge/vendor/ws/wrapper.mjs',
  manga + '/node_modules/.bin/vitest', manga + '/node_modules/.bin/tsx', manga + '/node_modules/canvas/index.js',
  web + '/node_modules/.bin/react-app-rewired', web + '/node_modules/.bin/babel-node',
  web + '/src/scripts/test-subtitle-segmentation.js', web + '/testdata/subtitle-samples/index.json',
  'scripts/verify-fast-inpaint.ts', 'scripts/verify-inpaint-latency.ts',
];
if (file(appManifest) && read(appManifest).includes('./codex-identity.json')) required.push(manga + '/apps/extension/codex-identity.json');
const contract = manga + '/tests/runtime/onnxWorkerContract.test.ts';
if (file(contract)) required.push(...(read(contract).match(/benchmark\/perf\/reports\/[\w.-]+\.json/g) ?? []).map(p => manga + '/' + p));
const models = manga + '/packages/model-manifest/manifest.json';
const checks = {
  kind: 'presence-only',
  node: process.versions.node, node22: Number(process.versions.node.split('.')[0]) >= 22,
  missingFiles: required.filter(p => !file(p)), jsdomPresent: !!jsdom && file(pnpm + '/' + jsdom + '/node_modules/jsdom/package.json'),
  envUnverified: ['REACT_APP_NAME', 'REACT_APP_VERSION'].filter(name => !process.env[name]?.trim()),
  optionalModelsMissing: file(models) ? JSON.parse(read(models)).assets.map(a => a.path).filter(p => !file(manga + '/public/models/' + p)) : null,
};
if (process.argv.includes('--check-ci')) {
  // The web job runs bridge/ui separately. Finding another configuration
  // does not make the default Vitest command collect those files.
  const missed = outsideDefaults.filter(p => !ui.includes(p));
  if (missed.length || unverified.length || directoriesMissing.length) {
    console.error('CI test discovery is incomplete:', { missed, unverified, directoriesMissing });
    process.exitCode = 1;
  } else {
    console.log('Named tests accounted for:', tests.length);
  }
} else {
  console.log(JSON.stringify({project: project.name, source: 'filesystem', scope, directoriesMissing, totalFiles: tests.length,
    suites, outsideDefaults, unplanned: [...remaining], unverified, checks, executed: false}));
}
