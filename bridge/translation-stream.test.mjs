import test from 'node:test';
import assert from 'node:assert/strict';
import {TranslationStreamParser} from './translation-stream.mjs';
import {decodeTranslations} from './translation-format.mjs';

const items=[{id:'image-region-long-a',text:'First'},{id:'image-region-long-b',text:'Second'}];
const translated=[{id:'0',text:'他说："好\\的"。\n括号 { [ ] } 与🙂、日本語、한국어'},{id:'1',text:'第二\t行 / 照常'}];
const raw=JSON.stringify({translations:translated});
const expected=translated.map((value,index)=>({id:items[index].id,text:value.text}));

test('every two-chunk split preserves JSON escapes, Unicode, and string-contained braces',()=>{
  for(let split=0;split<=raw.length;split++){
    const actual=[],parser=new TranslationStreamParser(items,value=>actual.push(value));
    parser.push(raw.slice(0,split));parser.push(raw.slice(split));
    assert.deepEqual(actual,expected,`split ${split}`);
  }
});

test('one-character chunks decode escaped Unicode and emit only fully closed objects',()=>{
  const actual=[],parser=new TranslationStreamParser(items,value=>actual.push(value));
  const prefix='{"translations":[{"id":"0","text":"\\u4f60\\u597d \\uD83D\\uDE42 \\\"{';
  for(const character of prefix.split(''))parser.push(character);
  assert.deepEqual(actual,[]);
  parser.push('}\\\""');
  assert.deepEqual(actual,[]);
  parser.push('}');
  assert.deepEqual(actual,[{id:items[0].id,text:'你好 🙂 "{}"'}]);
  parser.push(',{"text":"结束","id":"1"}]}');
  assert.deepEqual(actual,[{id:items[0].id,text:'你好 🙂 "{}"'},{id:items[1].id,text:'结束'}]);
});

test('unknown, duplicate, non-string, and empty entries stop further previews',()=>{
  const badEntries=[{id:'unknown',text:'错'},{id:'00',text:'错'},{id:'-0',text:'错'},{id:0,text:'错'},{id:'0',text:42},{id:'0',text:'  '}];
  for(const bad of badEntries){
    const actual=[],parser=new TranslationStreamParser(items,value=>actual.push(value));
    parser.push(JSON.stringify({translations:[bad,{id:'1',text:'不应出现'}]}));
    assert.deepEqual(actual,[]);
  }
  const actual=[],parser=new TranslationStreamParser(items,value=>actual.push(value));
  parser.push('{"translations":[{"id":"0","text":"先出现"},{"id":"0","text":"重复"},{"id":"1","text":"后续"}]}');
  assert.deepEqual(actual,[{id:items[0].id,text:'先出现'}]);
});

test('malformed JSON and unrelated envelopes never become translation previews',()=>{
  const cases=[
    'Reasoning: {"translations":[{"id":"0","text":"不应出现"}]}',
    '{"analysis":{"translations":[{"id":"0","text":"不应出现"}]}}',
    '{"translations":[{"id":"0","text":"坏转义\\q"},{"id":"1","text":"后续"}]}',
    '{"translations":[{"id":"0","text":"缺逗号" "extra":true},{"id":"1","text":"后续"}]}',
    '{"translations":[{"id":"0","text":"不闭合"],{"id":"1","text":"后续"}]}',
    '{"translations":[42,{"id":"1","text":"后续"}]}',
    '{"translations": [{"id":"0","text":"换\n行"},{"id":"1","text":"后续"}]}',
  ];
  for(const value of cases){
    const actual=[],parser=new TranslationStreamParser(items,value=>actual.push(value));
    for(const character of value)parser.push(character);
    assert.deepEqual(actual,[],value);
  }
});

test('previously closed entries remain provisional when a later JSON separator is malformed',()=>{
  const actual=[],parser=new TranslationStreamParser(items,value=>actual.push(value));
  const invalid='{"translations":[{"id":"0","text":"预览"} {"id":"1","text":"后续"}]}';
  parser.push(invalid);
  assert.deepEqual(actual,[{id:items[0].id,text:'预览'}]);
  assert.throws(()=>JSON.parse(invalid));
  assert.throws(()=>decodeTranslations({translations:[{id:'0',text:'预览'}]},items));
});

test('observer exceptions and rejected promises do not corrupt parsing',async()=>{
  const actual=[],parser=new TranslationStreamParser(items,value=>{
    actual.push(value);
    if(actual.length===1)throw new Error('observer failure');
    return Promise.reject(new Error('async observer failure'));
  });
  assert.doesNotThrow(()=>parser.push(raw));
  await new Promise(resolve=>setImmediate(resolve));
  assert.deepEqual(actual,expected);
});

test('stopping from an observer prevents the next entry in the same chunk',()=>{
  const actual=[],parser=new TranslationStreamParser(items,value=>{actual.push(value);parser.stop();});
  parser.push(raw);parser.push(raw);
  assert.deepEqual(actual,[expected[0]]);
});
