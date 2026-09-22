import {decodeTranslationItem} from './translation-format.mjs';

const whitespace=character=>character===' '||character==='\t'||character==='\r'||character==='\n';

// Recognize only the requested top-level {"translations":[...]} envelope.
// A string-aware container scanner locates complete entries; JSON.parse remains
// responsible for validating their JSON, including escapes and nested values.
// This is preview-only: the full response must still pass decodeTranslations.
export class TranslationStreamParser {
  constructor(items,onItem){
    this.items=items;this.onItem=onItem;this.state='root';this.token='';
    this.inString=false;this.escaped=false;this.stack=[];this.seen=new Set();this.stopped=false;
  }
  stop(){this.stopped=true;this.token='';this.stack=[];}
  push(chunk){
    if(this.stopped)return;
    if(typeof chunk!=='string'){this.stop();return;}
    for(const character of chunk){
      if(this.stopped)return;
      if(this.state==='entry'){this.entryCharacter(character);continue;}
      if(this.state==='key'){
        this.token+=character;
        if(this.escaped){this.escaped=false;continue;}
        if(character==='\\'){this.escaped=true;continue;}
        if(character==='"'){
          try{if(JSON.parse(this.token)!=='translations'){this.stop();continue;}}
          catch{this.stop();continue;}
          this.token='';this.state='colon';
        }
        continue;
      }
      if(whitespace(character))continue;
      if(this.state==='root'&&character==='{'){this.state='keyStart';continue;}
      if(this.state==='keyStart'&&character==='"'){this.state='key';this.token='"';continue;}
      if(this.state==='colon'&&character===':'){this.state='arrayStart';continue;}
      if(this.state==='arrayStart'&&character==='['){this.state='arrayFirst';continue;}
      if((this.state==='arrayFirst'||this.state==='arrayNext')&&character==='{'){
        this.state='entry';this.token='{';this.stack=['}'];this.inString=false;this.escaped=false;continue;
      }
      if((this.state==='arrayFirst'||this.state==='arrayAfter')&&character===']'){this.state='rootEnd';continue;}
      if(this.state==='arrayAfter'&&character===','){this.state='arrayNext';continue;}
      if(this.state==='rootEnd'&&character==='}'){this.state='done';continue;}
      this.stop();
    }
  }
  entryCharacter(character){
    this.token+=character;
    if(this.inString){
      if(this.escaped)this.escaped=false;
      else if(character==='\\')this.escaped=true;
      else if(character==='"')this.inString=false;
      return;
    }
    if(character==='"'){this.inString=true;return;}
    if(character==='{'||character==='['){this.stack.push(character==='{'?'}':']');return;}
    if(character!=='}'&&character!==']')return;
    if(this.stack.pop()!==character){this.stop();return;}
    if(this.stack.length)return;
    let value,decoded;
    try{
      value=JSON.parse(this.token);
      decoded=decodeTranslationItem(value,this.items);
      if(this.seen.has(value.id)||!decoded.text.trim()){this.stop();return;}
    }catch{this.stop();return;}
    this.seen.add(value.id);this.token='';this.state='arrayAfter';
    // Observer failures must never unwind into the app-server JSON-RPC reader.
    try{Promise.resolve(this.onItem(decoded,value.id)).catch(()=>{});}catch{}
  }
}
