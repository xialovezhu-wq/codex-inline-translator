import test from 'node:test';
import assert from 'node:assert/strict';
import {execFileSync} from 'node:child_process';
import {mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {fileURLToPath} from 'node:url';
import {checkTranslations} from '../scripts/model-speed-quality.mjs';

const items = [
  ['zh_unchanged', '请保留原文。'],
  ['numbers', '12 panels, 3 translated.'],
  ['mixed', '请先 sign in。저장을 클릭하세요.'],
  ['html', '<i1>Read</i1> <a1>this ticket</a1>.'],
  ['page-a', '第一页，票号 009523'],
  ['page-b', '第二页，票号 009524'],
].map(([id, text]) => ({id, text}));
const example = {numbers:'共12框，翻译了3框。', mixed:'请先登录。点击保存。', html:'<i1>阅读</i1><a1>这张票</a1>。'};
const output = edits => items.map(({id,text}) => ({id,text:edits[id] ?? example[id] ?? text})).reverse();

test('quality checks bind numbers to item IDs and inspect text inside the test wrappers', () => {
  const passes = reply => Object.values(checkTranslations(items,reply)).every(Boolean);
  assert.ok(passes(output({})));
  for (const bad of [
    {'page-a':'第一页。'}, {'page-a':'第一页，票号 009524','page-b':'第二页，票号 009523'},
    {numbers:'120 框，31 框有翻译。'}, {mixed:'请先 sign   in。'}, {mixed:'……'}, {mixed:'请先登录。저장'},
    {html:'<i1>阅读</i1><a1>this ticket</a1>。'}, {html:'<i1>阅读<a1>这张票</i1></a1>。'},
    {html:'<i1>阅读</i1><a1></a1>。'}, {html:'<i1>阅读</i1><a1>　\n\t</a1>。'},
    {html:'<i1></i1>请保留<a1>这张票</a1>。'}, {html:'<i1>阅读</i1><a1>票ＴＩＣＫＥＴ</a1>。'},
    {html:'<i1>阅读</i1><a1>このチケット</a1>。'},
  ]) assert.equal(passes(output(bad)),false,JSON.stringify(bad));
  assert.equal(passes([...output({}),output({})[0]]),false);
  assert.ok(passes(output({numbers:'共１２框，翻译了３框。',html:'<i1>\n 阅读 </i1>请保留<a1>「这张票」</a1>。'})));
});

test('report ranks only complete, comparable runs and checks actual text, not stale flags', t => {
  const cwd = mkdtempSync(join(tmpdir(),'speed-report-'));
  t.after(() => rmSync(cwd,{recursive:true,force:true}));
  const dir = join(cwd,'proofs');
  mkdirSync(dir);
  const models = ['quick','accurate','partial','wrong-tier','duplicate','untimed','standard'].map(model => ({
    model, displayName:model, effort:'low', serviceTier:model==='standard'?'default':'fast',
  }));
  const results = models.flatMap(m => [1,2].map(round => ({
    ...m, round, status:'completed', firstChineseMs:null, checks:{old:true},
    effective:{...m,serviceTier:['standard','wrong-tier'].includes(m.model)?'default':'priority'},
    elapsedMs:m.model==='accurate'?round*2000:m.model==='quick'?1000:100,
    translations:output(m.model==='quick'&&round===2?{mixed:'请先 sign in。'}:{}),
  })));
  results.find(r=>r.model==='partial'&&r.round===2).status='failed';
  results.find(r=>r.model==='untimed').elapsedMs=null;
  results.find(r=>r.model==='standard'&&r.round===1).firstChineseMs=150;
  results.find(r=>r.model==='standard'&&r.round===2).firstChineseMs=50;
  results.find(r=>r.model==='duplicate'&&r.round===2).round=1;
  writeFileSync(join(dir,'model-speed-benchmark.json'),JSON.stringify({items,models,results,rounds:2}));
  const cli = fileURLToPath(new URL('../scripts/report-model-speed.mjs',import.meta.url));
  execFileSync(process.execPath,[cli],{cwd});
  const report = JSON.parse(readFileSync(join(dir,'model-speed-summary.json'),'utf8'));
  const fast = report.comparisons.find(c=>c.serviceTier==='fast');
  assert.equal(fast.fastestCompleteResponse,'quick');
  assert.equal(fast.recommendedForCompleteChinese,'accurate');
  assert.equal(report.comparisons.find(c=>c.serviceTier==='default').recommendedForCompleteChinese,'standard');
  assert.equal(report.recommendedForCompleteChinese,null);
  const row = report.rows.find(r=>r.model==='accurate');
  assert.equal(row.medianSeconds,3);
  assert.equal(row.firstChineseMedianSeconds,null);
  assert.equal(report.rows.find(r=>r.model==='quick').passedRuns,1);
  assert.equal(report.rows.find(r=>r.model==='standard').firstChineseMedianSeconds,null);
  for (const model of ['partial','wrong-tier','duplicate','untimed']) {
    assert.equal(report.rows.find(r=>r.model===model).complete,false,model);
  }
  const text = readFileSync(join(cwd,'MODEL_SPEED_RESULTS.md'),'utf8');
  assert.match(text,/accurate/);
  assert.match(text,/1\/2/);
});
