export function normalizePageRule(scope, value) {
  if (!['page', 'site'].includes(scope)) throw new Error('请选择单个网页或整个网站。');
  let url;
  try { url = new URL(String(value).trim()); } catch { throw new Error('请输入完整网页地址（http://、https:// 或 file://）。'); }
  if (!['http:', 'https:', 'file:'].includes(url.protocol) || url.username || url.password || url.href.length > 8192) throw new Error('网页地址无效。');
  if (url.protocol === 'file:' && scope !== 'page') throw new Error('本地文件请选择“仅这个网页”，不能按整个网站排除。');
  url.hash = '';
  return {scope, url: scope === 'site' ? url.origin : url.href};
}
export function isPageExcluded(rules, value) {
  if (!value) return false;
  try {
    if (Array.isArray(rules) && rules.length === 0) return false;
    const page = normalizePageRule('page', value).url;
    const site = new URL(page).origin;
    return rules.some(rule => rule.scope === 'site' ? rule.url === site : rule.url === page);
  } catch { return false; }
}
export function updatePageRules(rules, input) {
  if (!['add', 'remove'].includes(input.action)) throw new Error('网页规则操作无效。');
  const rule = normalizePageRule(input.scope, input.url);
  const remaining = rules.filter(item => item.scope !== rule.scope || item.url !== rule.url);
  if (input.action === 'add') remaining.push(rule);
  if (remaining.length > 500) throw new Error('最多保存 500 条不翻译规则。');
  return remaining;
}
