import { defineConfig } from 'vitest/config';
export default defineConfig({ test: { include: ['apps/extension/src/content/core/translation/durableImageJobs.test.ts', 'apps/extension/src/content/core/automaticSafety.test.ts', 'apps/extension/src/codex/imageJobSubscription.test.ts'] } });
