import type {OcrProvider} from './provider';

type VisionOutput = {lines:Array<{text:string;confidence:number;box:{x:number;y:number;width:number;height:number}}>};

/** Host-owned OCR. It recognizes the full image so detector crops cannot clip letters. */
export function createNativeAutoOcrProvider(recognize:(image:string,signal?:AbortSignal)=>Promise<VisionOutput>):OcrProvider {
  return {name:'native_auto',async recognize(image,_regions,platform,_runtime,signal){
    if(!platform)throw new Error('缺少图像平台');
    const canvas=platform.createCanvas(image.naturalWidth,image.naturalHeight);
    try{
      canvas.getContext('2d')!.drawImage(image,0,0);
      const output=await recognize(canvas.toDataURL('image/png'),signal);
      return {provider:'cpu',results:output.lines.filter(line=>line.text.trim()&&line.confidence>=0.2).map((line,index)=>{
        const x=Math.max(0,line.box.x-2),y=Math.max(0,line.box.y-2);
        const right=Math.min(image.naturalWidth,line.box.x+line.box.width+2),bottom=Math.min(image.naturalHeight,line.box.y+line.box.height+2);
        const width=right-x,height=bottom-y;
        return {regionId:`native-${index}`,text:line.text,confidence:line.confidence,box:{x,y,width,height},
          direction:height>width*1.8?'v' as const:'h' as const,
          quad:[{x,y},{x:right,y},{x:right,y:bottom},{x,y:bottom}] as [{x:number;y:number},{x:number;y:number},{x:number;y:number},{x:number;y:number}]};
      })};
    }finally{canvas.dispose?.();}
  }};
}
