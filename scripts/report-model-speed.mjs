import {readFileSync, writeFileSync} from 'node:fs';
import {checkTranslations} from './model-speed-quality.mjs';

const report = JSON.parse(readFileSync('proofs/model-speed-benchmark.json','utf8'));
const {models, results, items, rounds} = report;
if (!Number.isSafeInteger(rounds) || rounds < 1 || !Array.isArray(items) || !items.length) {
  throw new Error('缺少有效的轮次数或评测输入。');
}
const validTime = ms => Number.isFinite(ms) && ms >= 0;
const tier = value => value === 'priority' ? 'fast' : value;
const matches = (expected, actual) => !!expected.model && !!expected.effort && !!expected.serviceTier &&
  expected.model === actual?.model && expected.effort === actual.effort &&
  tier(expected.serviceTier) === tier(actual.serviceTier);
function medianSeconds(times) {
  if (!times.length || !times.every(validTime)) return null;
  const values = times.toSorted((a,b) => a-b);
  const mid = Math.floor(values.length / 2);
  return (values[mid] + values[values.length - mid - 1]) / 2000;
}

const rows = models.map(model => {
  const trials = results.filter(t => matches(model,t));
  const runs = trials.filter(t => t.status === 'completed' && validTime(t.elapsedMs) && matches(model,t.effective));
  // Partial runs and duplicate round numbers must not reward a model for dropping a slow trial.
  const complete = runs.length === rounds && trials.length === rounds &&
    new Set(runs.map(t => t.round)).size === rounds &&
    runs.every(t => Number.isInteger(t.round) && t.round >= 1 && t.round <= rounds);
  const passedRuns = runs.filter(t => Object.values(checkTranslations(items,t.translations)).every(Boolean)).length;
  return {
    ...model, serviceTier:tier(model.serviceTier), complete, passedRuns,
    runs:runs.map(t => t.elapsedMs / 1000),
    medianSeconds:medianSeconds(runs.map(t => t.elapsedMs)),
    firstChineseMedianSeconds:medianSeconds(runs.map(t => t.firstChineseMs <= t.elapsedMs ? t.firstChineseMs : null)),
  };
});

const groups = new Map();
for (const row of rows) {
  const key = JSON.stringify([row.effort,row.serviceTier]);
  if (!groups.has(key)) groups.set(key, []);
  groups.get(key).push(row);
}
const comparisons = [...groups.values()].map(group => {
  const {effort,serviceTier} = group[0];
  const ranked = group.filter(row => row.complete).sort((a,b) => a.medianSeconds-b.medianSeconds);
  return {effort,serviceTier,
    fastestCompleteResponse:ranked[0]?.model ?? null,
    recommendedForCompleteChinese:ranked.find(row => row.passedRuns === rounds)?.model ?? null,
  };
});
const single = comparisons.length === 1 ? comparisons[0] : null;
const summary = {
  scope:report.scope, commonConnectionStartupMs:report.initialConnectionMs, rounds, rows, comparisons,
  fastestCompleteResponse:single?.fastestCompleteResponse ?? null,
  recommendedForCompleteChinese:single?.recommendedForCompleteChinese ?? null,
};
const seconds = n => n === null ? '—' : n.toFixed(2);
const lines = [
  '# 翻译模型速度实测','',
  '时间范围 ' + (report.startedAt || '未记录') + ' 至 ' + (report.completedAt || '尚无完成记录') + '。',
  '首次连接耗时 ' + (validTime(report.initialConnectionMs) ? seconds(report.initialConnectionMs / 1000) + ' 秒' : '未记录') + '。',
  '每个模型按计划运行 ' + rounds + ' 轮，每轮 ' + items.length + ' 段。按请求的推理强度和核对过的服务档位分组。强度字段不能证明服务端实际采用该值。',
  '计时范围为翻译请求至完整返回。下载、OCR、清字和排队另计。',
  '仅统计完整返回且设置匹配的记录。缺轮、重复轮次、失败或实际设置不符均不参与排名。',
  '首中文指首个含汉字的增量，可能来自说明文字。缺测或时间无效时以破折号标出。',
  '基础检查使用本次输入和译文重新计算，涵盖编号、数字、原有中文、标签及混合片段残留。语义与阅读质量仍需人工核对。','',
  '| 模型 | 强度 | 档位 | 完整返回（秒） | 中位数 | 首中文中位数 | 检查通过 | 可参与速度排名 |',
  '|---|---|---|---|---|---|---|---|',
];
for (const row of rows) {
  lines.push('| ' + [
    row.displayName || row.model, row.effort, row.serviceTier, row.runs.map(seconds).join(' / ') || '—',
    seconds(row.medianSeconds), seconds(row.firstChineseMedianSeconds), row.passedRuns + '/' + rounds,
    row.complete ? '是' : '否',
  ].join(' | ') + ' |');
}
lines.push('','## 分组结果','');
for (const group of comparisons) {
  lines.push('- ' + group.effort + ' / ' + group.serviceTier + '　完整返回最快 ' +
    (group.fastestCompleteResponse ?? '无') + '，本次基础检查全通过者中最快 ' +
    (group.recommendedForCompleteChinese ?? '无') + '。');
}
lines.push('','原始记录见 proofs/model-speed-benchmark.json，汇总见 proofs/model-speed-summary.json。','');
writeFileSync('proofs/model-speed-summary.json',JSON.stringify(summary,null,2));
writeFileSync('MODEL_SPEED_RESULTS.md',lines.join('\n'));
console.log(comparisons);
