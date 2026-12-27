import {createCanvas,loadImage} from '../extensions/manga/node_modules/canvas/index.js';
import {nodePipelinePlatform as platform} from '../extensions/manga/benchmark/nodePipelinePlatform.ts';
import {createNodeModelRuntime} from '../extensions/manga/packages/model-runtime/src/node.ts';
import {detectByOnnx} from '../extensions/manga/packages/image-pipeline/src/pipeline/detect/onnxDetect.ts';
import {runInpaint} from '../extensions/manga/packages/image-pipeline/src/pipeline/inpaint.ts';
import {dirname,resolve,join} from 'node:path';import {fileURLToPath} from 'node:url';import {writeFileSync} from 'node:fs';import assert from 'node:assert/strict';
const root=resolve(dirname(fileURLToPath(import.meta.url)),'..');
const canvas=createCanvas(1200,1800),ctx=canvas.getContext('2d');ctx.fillStyle='rgb(230,240,250)';ctx.fillRect(0,0,1200,1800);
const mask=createCanvas(1200,1800),mc=mask.getContext('2d');mc.fillStyle='white';
for(const r of [[498,500,28,24],[1110,1620,35,25]] satisfies Parameters<typeof ctx.fillRect>[]){ctx.fillStyle='black';ctx.fillRect(...r);mc.fillRect(...r);}
let tileCalls=0;
const fake:any={readModel:async()=>({input:[512,512],normalize:'minus_one_to_one',outputNormalize:'minus_one_to_one',maskInputName:'mask'}),getSession:async()=>({sessionId:'mask-geometry-test',provider:'wasm',inputNames:['image','mask']}),run:async()=>{tileCalls++;return {outputs:{image:{type:'float32',dims:[1,3,512,512],data:new Float32Array(3*512*512).fill(1)}}};}};
const result=await runInpaint(canvas,mask,platform,fake);const pixels=result.canvas.getContext('2d')!;
for(const [x,y]of [[499,501],[513,513],[1120,1630]])assert.deepEqual([...pixels.getImageData(x,y,1,1).data],[255,255,255,255]);
assert.deepEqual([...pixels.getImageData(50,50,1,1).data],[230,240,250,255]);assert.ok(tileCalls>=5);
const long=createCanvas(760,2600),lc=long.getContext('2d');lc.fillStyle='white';lc.fillRect(0,0,760,2600);const sample=await loadImage(join(root,'proofs/manga-ko-before.png'));lc.drawImage(sample,0,0);lc.drawImage(sample,0,1800);
const image=await platform.loadImage(long.toDataURL('image/png'));
const modelRoot=join(root,'extensions/manga/public/models');const runtime=createNodeModelRuntime({manifestRoot:modelRoot,modelRoot});
try{const detections=await detectByOnnx(image,platform,runtime);assert.ok(detections.regions.some(r=>r.box.y<800));assert.ok(detections.regions.some(r=>r.box.y>1800));assert.equal(detections.rawMaskCanvas?.height,2600);assert.ok(detections.regions.every(r=>r.box.y>=0&&r.box.y+r.box.height<=2600));const evidence={tileStitching:'passed with deterministic model output across tile boundaries',tileCalls,unmaskedPixelsPreserved:true,longImageDetection:'passed with actual ONNX detector',detectedRegions:detections.regions.length,dimensions:[760,2600]};writeFileSync(join(root,'proofs/image-geometry-verification.json'),JSON.stringify(evidence,null,2));console.log(JSON.stringify(evidence));}finally{await runtime.dispose();}
