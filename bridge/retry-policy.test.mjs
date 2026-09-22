import test from 'node:test';
import assert from 'node:assert/strict';
import {classifyImageFailure,imageRetryDelay} from './retry-policy.mjs';

test('known transport failures recover even when PipelineStageError says retryable false',()=>{
  for(const error of ['翻译失败：Failed to fetch','PipelineStageError: network request failed','request ECONNREFUSED','ECONNRESET','TypeError: fetch failed','获取原图超时','流式翻译连接已断开，未将部分译文标记为完成','Codex 连接结束（1）','后台图片执行已停止','Service Unavailable','HTTP 503','CAPACITY_EXCEEDED','翻译通道已满，请稍后重试']){
    assert.equal(classifyImageFailure({error,retryable:false}).kind,'automatic',error);
  }
  assert.equal(classifyImageFailure({error:'wrapped failure',code:'ETIMEDOUT',retryable:false}).kind,'automatic');
});

test('known permanent causes dominate retryable flags and incidental transport terms',()=>{
  for(const error of ['model refusal after timeout','MODEL_REFUSAL','content_policy_violation','模型拒绝翻译','无法协助此请求','HTTP 401: network error','翻译连接失败 (403)','请重新登录','permission denied','unsupported image format','invalid image after timeout','译文数量或编号不匹配','文本区域编号重复','DUPLICATE_ID','insufficient_quota']){
    assert.equal(classifyImageFailure({error,retryable:true}).kind,'permanent',error);
  }
  assert.equal(classifyImageFailure({error:'network error',status:401,retryable:true}).kind,'permanent');
  assert.equal(classifyImageFailure({error:'TASK_CANCELLED',retryable:true}).kind,'cancelled');
  assert.equal(classifyImageFailure({error:'AbortError: 已取消，连接已断开'}).kind,'cancelled');
});

test('unknown diagnostics never become unbounded or automatically migrated retries',()=>{
  const error='PIPELINE_STAGE_FAILED，未返回具体原因';
  assert.equal(classifyImageFailure({error}).kind,'permanent');
  assert.equal(classifyImageFailure({error,retryable:false}).kind,'permanent');
  assert.equal(classifyImageFailure({error,retryable:true}).kind,'limited');
  for(const legacy of ['识别文字失败：PIPELINE_STAGE_FAILED，未返回具体原因','翻译失败：PIPELINE_STAGE_FAILED，未返回具体原因','OCR 未返回有效识别结果','文本区域编号重复'])assert.notEqual(classifyImageFailure({error:legacy}).kind,'automatic');
});

test('exponential retry is capped at 60 seconds while rate limits and Retry-After provide floors',()=>{
  const connection=classifyImageFailure({error:'ECONNRESET'});
  assert.deepEqual(Array.from({length:8},(_,index)=>imageRetryDelay(index+1,connection)),[2000,4000,8000,16000,32000,60000,60000,60000]);
  for(const data of [{status:429},{error:'HTTP 429 Too Many Requests'},{error:'暂时限流'}]){
    const rate=classifyImageFailure(data);assert.equal(rate.kind,'automatic');assert.equal(imageRetryDelay(1,rate),30000);assert.equal(imageRetryDelay(7,rate),60000);
  }
  assert.equal(imageRetryDelay(1,classifyImageFailure({error:'rate_limit',retryAfterMs:95000})),95000);
  assert.equal(imageRetryDelay(1,classifyImageFailure({error:'ETIMEDOUT',retryAfterMs:12000})),12000);
});
