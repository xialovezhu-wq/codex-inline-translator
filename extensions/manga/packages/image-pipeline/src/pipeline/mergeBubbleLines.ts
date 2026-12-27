import type {TextRegion} from '../types';

/** Horizontal dialogue in one detected bubble is one typesetting area. This
 * also prevents a short Korean interjection from receiving a tiny competing
 * partition above the next line in the same bubble. */
export function mergeHorizontalBubbleLines(regions: TextRegion[]): TextRegion[] {
  const groups = new Map<NonNullable<TextRegion['bubbleMask']>,TextRegion[]>();
  for(const region of regions)if(region.bubbleMask && region.direction !== 'v'){
    const group=groups.get(region.bubbleMask)||[];group.push(region);groups.set(region.bubbleMask,group);
  }
  const consumed=new Set<string>();const result:TextRegion[]=[];
  for(const region of regions){
    if(consumed.has(region.id))continue;
    const group = region.direction !== 'v' && region.bubbleMask ? groups.get(region.bubbleMask) : undefined;
    if(!group||group.length<2){result.push(region);continue;}
    const ordered=[...group].sort((a,b)=>a.box.y-b.box.y||a.box.x-b.box.x);
    const x=Math.min(...ordered.map(r=>r.box.x)),y=Math.min(...ordered.map(r=>r.box.y));
    const right=Math.max(...ordered.map(r=>r.box.x+r.box.width)),bottom=Math.max(...ordered.map(r=>r.box.y+r.box.height));
    result.push({...ordered[0],box:{x,y,width:right-x,height:bottom-y},quad:[{x,y},{x:right,y},{x:right,y:bottom},{x,y:bottom}],sourceText:ordered.map(r=>r.sourceText).join('\n'),translatedText:'',direction:'h',originalLineCount:ordered.reduce((n,r)=>n+(r.originalLineCount||1),0),sourceLineGeometries:ordered.flatMap(r=>r.sourceLineGeometries||[{text:r.sourceText,box:{...r.box},quad:r.quad,direction:r.direction||'h',centerX:r.box.x+r.box.width/2,centerY:r.box.y+r.box.height/2,width:r.box.width,height:r.box.height}])});
    ordered.forEach(r=>consumed.add(r.id));
  }
  return result;
}
