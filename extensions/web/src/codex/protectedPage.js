/** The tool's own controls must never enter its original-replacement translation path. */
export function isLocalTranslatorSettingsPage(doc = document) {
  return doc.documentElement?.getAttribute('data-codex-translator-ui') === 'settings';
}
