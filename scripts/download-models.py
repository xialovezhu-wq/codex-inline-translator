"""Fetch the pinned upstream model assets and verify their declared hashes."""
from pathlib import Path
from concurrent.futures import ThreadPoolExecutor
import hashlib,json,subprocess
root=Path(__file__).resolve().parents[1]
directory=root/'extensions/manga/public/models'
manifest=json.loads((directory/'models.json').read_text())
release='https://github.com/DonutShinobu/ShinobuTranslator/releases/download/models-v0.8.3/'
def fetch(asset):
    name,size,digest=asset
    target=directory/name
    if target.exists() and target.stat().st_size==size and hashlib.sha256(target.read_bytes()).hexdigest()==digest:
        print('Verified',name,flush=True);return
    url=release+name
    if name.startswith(('paddleocr_korean_','paddleocr_english_')):
        url='https://huggingface.co/Kiuyha/paddleocr-onnx/resolve/main/languages/'+('korean' if 'korean' in name else 'english')+'/'+('rec.onnx' if name.endswith('.onnx') else 'dict.txt')
    partial=target.with_name(name+'.partial')
    print('Downloading',name,flush=True)
    subprocess.run(['curl','--silent','--show-error','--fail','--location','--retry','2','--connect-timeout','15','--max-time','300','--output',str(partial),url],check=True)
    if partial.stat().st_size!=size or hashlib.sha256(partial.read_bytes()).hexdigest()!=digest:
        raise RuntimeError('Model checksum mismatch: '+name)
    partial.replace(target);print('Verified',name,flush=True)
assets=[]
for model in manifest['models'].values():
    for a,b,c in [('url','size','sha256'),('dictUrl','dictSize','dictSha256')]:
        if model.get(a):assets.append((Path(model[a]).name,model[b],model[c]))
with ThreadPoolExecutor(max_workers=2) as pool:list(pool.map(fetch,assets))
