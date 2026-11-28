// Event windows and KV state share one atomic checkpoint. Legacy flat KV files
// remain readable. Events are serialized so a failed lookup cannot partly count.
const fs=require('fs'),path=require('path');
const {AsyncLocalStorage}=require('async_hooks');
const context=new AsyncLocalStorage();
const PERSIST_PATH=process.env.STORE_PATH||'/data/store.json';
const windows=new Map(),kvStore=new Map();
const eventNow=()=>context.getStore()?.at??Date.now();
function loadFromDisk(){
 if(!fs.existsSync(PERSIST_PATH))return;
 const data=JSON.parse(fs.readFileSync(PERSIST_PATH,'utf8')),now=Date.now();
 for(const [k,v]of Object.entries(data))if(k!=='__windows'&&v.expires>now)kvStore.set(k,v);
 for(const [k,rows]of Object.entries(data.__windows||{}))windows.set(k,rows.filter(r=>r.ts>now-86400000));
 console.log(`[store] Loaded ${kvStore.size} keys from ${PERSIST_PATH}`);
}
function flushToDisk(){
 const dir=path.dirname(PERSIST_PATH);if(!fs.existsSync(dir))return;
 const data={__windows:Object.fromEntries([...windows].map(([k,rows])=>[k,rows.filter(r=>r.ts>Date.now()-86400000)]).filter(([,r])=>r.length))};
 for(const [k,v]of kvStore)if(v.expires>Date.now())data[k]=v;
 const tmp=PERSIST_PATH+'.tmp',fd=fs.openSync(tmp,'w',0o600);
 try{fs.writeFileSync(fd,JSON.stringify(data));fs.fsyncSync(fd);}finally{fs.closeSync(fd);}
 fs.renameSync(tmp,PERSIST_PATH);
}
function map(kind){return context.getStore()?.[kind]||(kind==='kv'?kvStore:windows);}
function clean(key,seconds){const m=map('windows'),at=Math.max(eventNow(),...(m.get(key)||[]).map(r=>r.ts));const rows=(m.get(key)||[]).filter(r=>r.ts>at-seconds*1000&&r.ts<=at);m.set(key,rows);return rows;}
function windowAdd(key,value,seconds){const rows=clean(key,seconds);rows.push({value,ts:eventNow()});return clean(key,seconds).length;}
function windowGet(key,seconds){return clean(key,seconds).map(r=>r.value);}
function windowCountUnique(key,seconds){return new Set(windowGet(key,seconds)).size;}
function setKey(key,value,ttlSeconds=365*86400){map('kv').set(key,{value,expires:Date.now()+ttlSeconds*1000});}
function getKey(key){const row=map('kv').get(key);return row?.expires>Date.now()?row.value:null;}
function deleteKey(key){map('kv').delete(key);}
let tail=Promise.resolve();
function runEvent(at,fn){
 const task=tail.then(async()=>{
  const baseKV=new Map(kvStore),baseWindows=new Map(windows);
  const local={at,kv:new Map(kvStore),windows:new Map([...windows].map(([k,v])=>[k,structuredClone(v)]))};
  const result=await context.run(local,fn);
  // Merge only keys changed by this event, preserving unrelated concurrent work.
  const undo=[];
  for(const [dest,base,next]of [[kvStore,baseKV,local.kv],[windows,baseWindows,local.windows]]){
   for(const key of new Set([...base.keys(),...next.keys()]))if(JSON.stringify(base.get(key))!==JSON.stringify(next.get(key))){
    undo.push([dest,key,dest.has(key),dest.get(key)]);if(next.has(key))dest.set(key,next.get(key));else dest.delete(key);
   }
  }
  try{flushToDisk();}catch(err){for(const [m,k,had,v]of undo){if(had)m.set(k,v);else m.delete(k);}throw err;}
  return result;
 });tail=task.catch(()=>{});return task;
}
loadFromDisk();
setInterval(()=>{try{flushToDisk();}catch{console.warn('[store] Checkpoint failed; state retained in memory');}},30000).unref();
module.exports={windowAdd,windowGet,windowCountUnique,setKey,getKey,deleteKey,eventNow,runEvent,flushToDisk};
