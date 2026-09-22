import {callCodex} from '../../codex/bridge';
const previous=new Map<string,string>();
let activationAt=performance.now();
export const markAutomaticActivation=()=>{activationAt=performance.now();};
export const automaticActivationElapsedMs=()=>Math.round(performance.now()-activationAt);
/** Local operational status only; never sends picture bytes or page text. */
export function reportAutomaticDiagnostic(kind:string,data:Record<string,unknown>):void {
  const value=JSON.stringify(data);if(previous.get(kind)===value)return;previous.set(kind,value);
  void callCodex('diagnostic',{page:location.origin+location.pathname,kind,...data}).catch(()=>{});
}
