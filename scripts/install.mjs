import {readFileSync,writeFileSync,mkdirSync,existsSync,chmodSync,cpSync,copyFileSync} from 'node:fs';
import {generateKeyPairSync,createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import {dirname,join} from 'node:path';
import {homedir} from 'node:os';
const root=dirname(dirname(fileURLToPath(import.meta.url)));
const keyFile=join(root,'extension-keys.json');
const keys=existsSync(keyFile)?JSON.parse(readFileSync(keyFile,'utf8')):Object.fromEntries(['web','manga'].map(name=>{const {publicKey}=generateKeyPairSync('rsa',{modulusLength:2048});return[name,publicKey.export({type:'spki',format:'der'}).toString('base64')];}));
writeFileSync(keyFile,JSON.stringify(keys,null,2));
const ids=Object.fromEntries(Object.entries(keys).map(([name,key])=>[name,[...createHash('sha256').update(Buffer.from(key,'base64')).digest('hex').slice(0,32)].map(c=>String.fromCharCode(97+parseInt(c,16))).join('')]));
writeFileSync(join(root,'extension-ids.json'),JSON.stringify(Object.values(ids),null,2));
writeFileSync(join(root,'extension-installation.json'),JSON.stringify({protocolVersion:1,host:'local.codex.inline_translator',ids,paths:{web:join(root,'extensions/web/build/chrome'),manga:join(root,'extensions/manga/apps/extension/dist-chromium')}},null,2));
const manifestPath=join(root,'extensions/web/public/manifest.json');
const manifest=JSON.parse(readFileSync(manifestPath,'utf8'));manifest.key=keys.web;manifest.name='Codex 原位翻译 · 网页';manifest.description='通过本机官方 Codex 使用 ChatGPT Pro 订阅，原位置显示中文。';manifest.permissions=[...new Set([...manifest.permissions,'nativeMessaging'])];
writeFileSync(manifestPath,JSON.stringify(manifest,null,2)+'\n');
const mangaIdentity=join(root,'extensions/manga/apps/extension/codex-identity.json');writeFileSync(mangaIdentity,JSON.stringify({key:keys.manga,name:'Codex 原位翻译 · 漫画'},null,2));
// Native messaging executes outside the source checkout. Application Support
// is the app's own installation area, so Chrome does not need access to the
// parent Documents directory in order to start the local helper.
const appRoot=join(homedir(),'Library/Application Support/CodexInlineTranslator');
mkdirSync(join(appRoot,'runtime'),{recursive:true});
cpSync(join(root,'bridge'),join(appRoot,'bridge'),{recursive:true});
mkdirSync(join(appRoot,'node_modules'),{recursive:true});
cpSync(join(root,'node_modules/ws'),join(appRoot,'node_modules/ws'),{recursive:true});
for(const name of ['extension-ids.json','extension-installation.json'])copyFileSync(join(root,name),join(appRoot,name));
for(const name of ['settings.json','local-token','translations.json']){
  const source=join(root,'runtime',name),destination=join(appRoot,'runtime',name);
  if(existsSync(source)&&!existsSync(destination)){copyFileSync(source,destination);chmodSync(destination,0o600);}
}
mkdirSync(join(appRoot,'runtime/models'),{recursive:true});
const speechSource=join(root,'runtime/models/ggml-base.en.bin'),speechDestination=join(appRoot,'runtime/models/ggml-base.en.bin');
if(existsSync(speechSource)&&!existsSync(speechDestination))copyFileSync(speechSource,speechDestination);
writeFileSync(join(root,'runtime-directory.json'),JSON.stringify({directory:join(appRoot,'runtime')},null,2));
const bin=join(appRoot,'native-host');
const shellQuote=s=>"'"+s.replaceAll("'","'\\''")+"'";
const log=join(appRoot,'runtime/native-host.log');if(!existsSync(log))writeFileSync(log,'',{mode:0o600});
writeFileSync(bin,'#!/bin/sh\nexec '+shellQuote(process.execPath)+' '+shellQuote(join(appRoot,'bridge/native-host.mjs'))+' "$@" 2>>'+shellQuote(log)+'\n');chmodSync(bin,0o755);
const directory=join(homedir(),'Library/Application Support/Google/Chrome/NativeMessagingHosts');mkdirSync(directory,{recursive:true});
writeFileSync(join(directory,'local.codex.inline_translator.json'),JSON.stringify({name:'local.codex.inline_translator',description:'Codex Pro subscription translation bridge',path:bin,type:'stdio',allowed_origins:Object.values(ids).map(id=>`chrome-extension://${id}/`)},null,2));
console.log(JSON.stringify({installedNativeHost:true,extensionIds:ids,applicationDirectory:appRoot},null,2));
