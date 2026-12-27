import test from 'node:test';
import assert from 'node:assert/strict';
import {encodeTranslationItems,decodeTranslations} from './translation-format.mjs';

test('shuffled model replies restore long and numeric application IDs to the correct source',()=>{
  const items=[{id:'a51a2ad8-bc1a-4cad-9b72-982c5fb96a17',text:'Do not enter.'},{id:'0',text:'There are 12 pages.'},{id:'1',text:'这里已经是中文。'}];
  assert.deepEqual(encodeTranslationItems(items),[{id:'0',text:items[0].text},{id:'1',text:items[1].text},{id:'2',text:items[2].text}]);
  assert.deepEqual(decodeTranslations({translations:[{id:'2',text:'这里已经是中文。'},{id:'0',text:'请勿进入。'},{id:'1',text:'共有12页。'}]},items),[{id:items[0].id,text:'请勿进入。'},{id:'0',text:'共有12页。'},{id:'1',text:'这里已经是中文。'}]);
});

test('unknown, missing, duplicate or empty translations fail before any replacement',()=>{
  const items=[{id:'original-a',text:'First'},{id:'original-b',text:'Second'}];
  const cases=[null,{}, {translations:{}}, {translations:[{id:'0',text:'一'}]}, {translations:[{id:'0',text:'一'},{id:'0',text:'二'}]}, {translations:[{id:'0',text:'一'},{id:'wrong',text:'二'}]}, {translations:[{id:'0',text:'一'},{id:1,text:'二'}]}, {translations:[{id:'0',text:'一'},{id:'1',text:'  '}]}, {translations:[{id:'0',text:'一'},{id:'1',text:42}]}];
  // All expected IDs are present. Converting to a Map first would hide the duplicate.
  cases.push({translations:[{id:'0',text:'一'},{id:'1',text:'二'},{id:'0',text:'覆盖'}]});
  for(const value of cases)assert.throws(()=>decodeTranslations(value,items),/未替换原文/);
});

test('independent batches share short IDs without sharing their output mapping',()=>{
  const first=[{id:'first-image-region',text:'Wait'}],second=[{id:'second-image-region',text:'Go'}];
  assert.deepEqual(decodeTranslations({translations:[{id:'0',text:'走吧'}]},second),[{id:'second-image-region',text:'走吧'}]);
  assert.deepEqual(decodeTranslations({translations:[{id:'0',text:'等一下'}]},first),[{id:'first-image-region',text:'等一下'}]);
});
