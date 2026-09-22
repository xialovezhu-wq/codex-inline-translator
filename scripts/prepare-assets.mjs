import {cp, mkdir, readdir} from 'node:fs/promises';
import path from 'node:path';
import {fileURLToPath} from 'node:url';
const root=path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const source=path.join(root,'extensions/manga/node_modules/onnxruntime-web/dist');
const output=path.join(root,'extensions/manga/public/ort');
await mkdir(output,{recursive:true});
for(const name of await readdir(source)) if(/\.(?:mjs|wasm)$/.test(name)) await cp(path.join(source,name),path.join(output,name));
console.log('Copied ONNX Runtime browser assets. Download models and fonts separately; see README.');
