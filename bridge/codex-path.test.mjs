import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {syncBuiltinESMExports} from 'node:module';
import {tmpdir} from 'node:os';
import {delimiter,dirname,join} from 'node:path';
import {discoverCodex} from './codex.mjs';

const desktop='/Applications/ChatGPT.app/Contents/Resources/codex-cli/CodexCLI.app/Contents/MacOS/codex';
const legacy='/Applications/ChatGPT.app/Contents/Resources/codex';
const standalone='/Applications/Codex.app/Contents/Resources/codex';
const preferred='/chosen folder/custom-cli';
const first='/first/codex', second='/second folder/codex';

// Redirect the real resolver's file checks to a private tree, including absolute
// /Applications lookups. No program is launched and no machine PATH is queried.
function discover(t,{files=[],disabled=[],directories=[],explicit}={}) {
  const root=fs.mkdtempSync(join(tmpdir(),'cli-layout-'));
  const previous=process.env.PATH;
  try {
    for(const path of directories)fs.mkdirSync(join(root,path),{recursive:true});
    for(const path of [...files,...disabled]){
      const file=join(root,path);
      fs.mkdirSync(dirname(file),{recursive:true});
      fs.writeFileSync(file,'',{mode:disabled.includes(path)?0o600:0o700});
    }
    process.env.PATH=[dirname(first),dirname(second)].join(delimiter);
    for(const name of ['existsSync','statSync','accessSync']){
      const check=fs[name];
      t.mock.method(fs,name,(path,...args)=>check(join(root,path),...args));
    }
    syncBuiltinESMExports();
    return discoverCodex(explicit);
  } finally {
    t.mock.restoreAll();
    syncBuiltinESMExports();
    if(previous===undefined)delete process.env.PATH;
    else process.env.PATH=previous;
    fs.rmSync(root,{recursive:true,force:true});
  }
}

test('finds the nested macOS desktop CLI with no PATH alternative',t=>{
  assert.equal(discover(t,{files:[desktop]}),desktop);
});
test('a usable explicit selection takes precedence over all bundles and PATH',t=>{
  assert.equal(discover(t,{files:[preferred,desktop,legacy,standalone,first],explicit:preferred}),preferred);
});
for(const [reason,layout] of [
  ['not executable',{disabled:[preferred]}],
  ['a directory',{directories:[preferred]}],
  ['missing',{}],
]){
  test('an explicit path that is '+reason+' reports the selection instead of substituting another CLI',t=>{
    const files=[legacy,desktop,standalone,first];
    assert.throws(()=>discover(t,{...layout,files,explicit:preferred}),
      error=>error.message.includes(preferred)&&/不可执行|不可用|不存在/.test(error.message));
    assert.equal(discover(t,{...layout,files}),legacy);
  });
}
test('both older app layouts remain usable before PATH',t=>{
  assert.equal(discover(t,{files:[legacy,standalone,first]}),legacy);
  assert.equal(discover(t,{files:[standalone,first]}),standalone);
});
test('a desktop bundle is preferred to an unrelated PATH executable',t=>{
  assert.equal(discover(t,{files:[desktop,first]}),desktop);
});
test('missing apps fall back to PATH in its original order',t=>{
  assert.equal(discover(t,{files:[second,first]}),first);
  assert.equal(discover(t,{files:[second]}),second);
});
test('directories and non-executable files cannot shadow a usable CLI',t=>{
  assert.equal(discover(t,{directories:[legacy],disabled:[desktop,first],files:[second]}),second);
});
test('missing or unusable candidates retain the normal discovery error',t=>{
  assert.throws(()=>discover(t),/未找到官方 Codex CLI/);
  assert.throws(()=>discover(t,{disabled:[desktop,standalone,second]}),/未找到官方 Codex CLI/);
});
