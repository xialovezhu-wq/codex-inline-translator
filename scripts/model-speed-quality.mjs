// The speed fixture uses numbered inline wrappers. Their digits aren't page numbers.
const wrappers = /<\/?[ia]\d+>/g;
const visible = text => text.replace(wrappers, '');
const numbers = text => (
  visible(text).normalize('NFKC').replace(/(?<=\d),(?=\d{3}(?!\d))/g, '').match(/\d+/g) || []
).sort().join(',');

export function checkTranslations(items, translations) {
  if (!Array.isArray(translations) || translations.length !== items.length ||
      translations.some(row => !row || typeof row.id !== 'string' ||
        typeof row.text !== 'string' || !row.text.trim())) return {allIds:false};
  const byId = new Map(translations.map(({id, text}) => [id, text]));
  const source = new Map(items.map(({id, text}) => [id, text]));
  if (!items.length || source.size !== items.length || byId.size !== items.length ||
      items.some(({id}) => !byId.has(id))) return {allIds:false};

  const tags = text => (text.match(wrappers) || []).join('');
  return {
    allIds: true,
    simplifiedChineseUnchanged: source.has('zh_unchanged') && byId.get('zh_unchanged') === source.get('zh_unchanged'),
    htmlTags: source.has('html') && !!tags(source.get('html')) && tags(byId.get('html')) === tags(source.get('html')),
    // Keep each fixture item's own numbers, including repeated digits and leading zeroes.
    numbers: source.has('numbers') && items.every(({id, text}) => numbers(text) === numbers(byId.get(id))),
    foreignScriptsRemoved: translations.every(({text}) => !/[\u3040-\u30ff\p{Script=Hiragana}\p{Script=Katakana}\p{Script=Hangul}]/u.test(text)),
    mixedEnglishTranslated: ['mixed','html'].every(id => {
      const content = visible(byId.get(id) ?? '');
      return /\p{Script=Han}/u.test(content) && !/[a-z]/i.test(content);
    }),
  };
}
