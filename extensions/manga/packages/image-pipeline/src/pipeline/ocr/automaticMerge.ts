import type {TextRegion} from '../../types';

function overlap(a:TextRegion,b:TextRegion):number {
  const x=Math.max(a.box.x,b.box.x),y=Math.max(a.box.y,b.box.y);
  const right=Math.min(a.box.x+a.box.width,b.box.x+b.box.width),bottom=Math.min(a.box.y+a.box.height,b.box.y+b.box.height);
  const area=Math.max(0,right-x)*Math.max(0,bottom-y);
  return area/Math.max(1,Math.min(a.box.width*a.box.height,b.box.width*b.box.height));
}

export const verticalOcrCandidates=(detected:TextRegion[])=>detected.filter(region=>
  region.direction==='v' || region.box.height>region.box.width*1.6);

/** Detector geometry rejects unrelated art/UI hallucinations, while vertical OCR
 * supersedes Vision in columns that Vision can omit with high confidence. */
export function mergeAutomaticOcr(native:TextRegion[],detected:TextRegion[],vertical:TextRegion[]):TextRegion[] {
  const horizontal=native.filter(region=>
    detected.some(candidate=>overlap(region,candidate)>=0.25) &&
    !vertical.some(candidate=>overlap(region,candidate)>=0.2));
  return [...horizontal,...vertical];
}
