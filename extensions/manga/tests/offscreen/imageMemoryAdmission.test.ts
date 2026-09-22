import {afterEach,describe,expect,it,vi} from 'vitest';
import {ImageMemoryAdmission,estimateImageResidentBytes,readBrowserImageDimensions,IMAGE_RESIDENT_FIXED_BYTES} from '../../apps/extension/src/offscreen/imageMemoryAdmission';
afterEach(()=>vi.unstubAllGlobals());
describe('image resident admission',()=>{
  it('estimates pixels plus fixed/encoded overhead and enforces both capacity and budget',()=>{
    const bytes=estimateImageResidentBytes({width:900,height:1200},1234);
    expect(bytes).toBe(900*1200*48+IMAGE_RESIDENT_FIXED_BYTES+1234);
    const admission=new ImageMemoryAdmission(30,bytes*2);
    admission.reserve('a',bytes);admission.reserve('b',bytes);expect(admission.canAdmit(bytes)).toBe(false);
    admission.release('a');expect(admission.canAdmit(bytes)).toBe(true);expect(admission.residentBytes).toBe(bytes);
    const slots=new ImageMemoryAdmission(30,bytes*40);for(let n=0;n<30;n++)slots.reserve(String(n),bytes);
    expect(slots.canAdmit(bytes)).toBe(false);
  });
  it('admits a single oversized page exclusively and does not deadlock following work',()=>{
    const admission=new ImageMemoryAdmission(30,100);admission.reserve('large',1000);
    expect(admission.canAdmit(1)).toBe(false);admission.release('large');admission.reserve('next',50);expect(admission.residentBytes).toBe(50);
  });
  it('rejects invalid dimensions and unsafe arithmetic',()=>{
    expect(()=>estimateImageResidentBytes({width:0,height:10})).toThrow();
    expect(()=>estimateImageResidentBytes({width:Number.MAX_SAFE_INTEGER,height:100})).toThrow();
    expect(()=>new ImageMemoryAdmission(31,100)).toThrow();
  });
  it('closes the dimension-probe bitmap before returning',async()=>{
    const close=vi.fn();vi.stubGlobal('createImageBitmap',vi.fn(async()=>({width:900,height:1200,close})));
    expect(await readBrowserImageDimensions(new Blob(['fixture']),new AbortController().signal)).toEqual({width:900,height:1200});expect(close).toHaveBeenCalledOnce();
  });
  it('also closes a probe bitmap that arrives after cancellation',async()=>{
    let finish!:(value:unknown)=>void;const close=vi.fn(),controller=new AbortController();
    vi.stubGlobal('createImageBitmap',vi.fn(()=>new Promise(resolve=>{finish=resolve;})));
    const probe=readBrowserImageDimensions(new Blob(['fixture']),controller.signal),rejected=expect(probe).rejects.toBe('stopped');
    controller.abort('stopped');finish({width:900,height:1200,close});await rejected;expect(close).toHaveBeenCalledOnce();
  });
});
