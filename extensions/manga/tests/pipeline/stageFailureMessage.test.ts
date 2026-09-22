import { expect, it } from 'vitest';
import { PipelineStageError } from '../../packages/image-pipeline/src/pipeline/orchestrator';
import type { PipelineArtifacts } from '../../packages/image-pipeline/src/types';

it('preserves a bounded useful stage failure message with credentials redacted',()=>{
  const failure=new PipelineStageError('translate','翻译','流式连接断开；Authorization: Bearer secret-credential',{} as PipelineArtifacts,'runtime');
  const message=String(failure.failure.diagnostics?.message);
  expect(message).toContain('流式连接断开');
  expect(message).not.toContain('secret-credential');
  expect(message.length).toBeLessThanOrEqual(1000);
});
