// Keep long application identifiers local. The model only needs a short,
// per-request identifier to bind each translated string to its source.
export function encodeTranslationItems(items){
  return items.map((item,index)=>({id:String(index),text:item.text}));
}

const invalidTranslation=()=>new Error('译文数量或编号不匹配，未替换原文。');

export function decodeTranslationItem(value,items){
  if(!value||typeof value.id!=='string'||typeof value.text!=='string')throw invalidTranslation();
  const index=Number(value.id);
  if(!Number.isSafeInteger(index)||index<0||index>=items.length||String(index)!==value.id)throw invalidTranslation();
  const item=items[index];
  if(item.text.trim()&&!value.text.trim())throw invalidTranslation();
  return {id:item.id,text:value.text};
}

export function decodeTranslations(parsed,items){
  if(!Array.isArray(parsed?.translations)||parsed.translations.length!==items.length)throw invalidTranslation();
  const byId=new Map();
  for(const value of parsed.translations){
    const decoded=decodeTranslationItem(value,items);
    if(byId.has(value.id))throw invalidTranslation();
    byId.set(value.id,decoded);
  }
  return items.map((_,index)=>{
    const decoded=byId.get(String(index));
    if(!decoded)throw invalidTranslation();
    return decoded;
  });
}
