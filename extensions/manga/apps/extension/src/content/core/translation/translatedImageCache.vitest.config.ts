import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { include: ['apps/extension/src/content/core/translation/translatedImageCache.test.ts', 'tests/content/core/imageTranslationExecution.test.ts'] } });
