import {readFile,writeFile,mkdir} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {fileURLToPath} from 'node:url';
import path from 'node:path';
const here=path.dirname(fileURLToPath(import.meta.url));
const assets=JSON.parse(await readFile(path.join(here,'font-assets.json'),'utf8'));
const output=path.join(here,'../extensions/manga/public/fonts');
await mkdir(output,{recursive:true});
for(const asset of assets) {
 const response=await fetch(asset.url);
 if(!response.ok) throw new Error('Font download failed: '+asset.file+' HTTP '+response.status);
 const bytes=Buffer.from(await response.arrayBuffer());
 if(bytes.length!==asset.size || createHash('sha256').update(bytes).digest('hex')!==asset.sha256) throw new Error('Font checksum mismatch: '+asset.file);
 await writeFile(path.join(output,asset.file),bytes);
 console.log('Verified '+asset.file);
}
