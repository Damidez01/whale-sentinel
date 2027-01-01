const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path'),vm=require('vm');
const {execFileSync}=require('child_process');
const {RecentBlocks}=require('../src/monitors/recentBlocks');
const A='0x'+'1'.repeat(40),B='0x'+'2'.repeat(40);
function memory(){const kv=new Map(),windows=new Map();return {kv,windows,eventNow:Date.now,getKey:k=>kv.get(k),setKey:(k,v)=>kv.set(k,v),windowAdd:(k,v)=>{const rows=windows.get(k)||[];rows.push(v);windows.set(k,rows);return rows.length;},windowGet:k=>windows.get(k)||[],runEvent:async(at,fn)=>fn()};}
function load(file,deps,extra='') {const module={exports:{}};vm.runInNewContext(fs.readFileSync(path.join(__dirname,'../src',file),'utf8')+extra,{module,require:n=>{if(n in deps)return deps[n];throw Error('Missing dependency '+n);},process:{env:{ETHERSCAN_API_KEY:'test'}},console,setInterval:()=>{},setTimeout});return module.exports;}
test('atomic store retains windows and dedup across restart; failed event rolls back',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'reliable-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const env={...process.env,STORE_PATH:path.join(dir,'store.json')},file=path.resolve(__dirname,'../src/utils/store.js');
 const run=code=>execFileSync(process.execPath,['-e',`const assert=require('assert/strict'),s=require(${JSON.stringify(file)});`+code],{env});
 run("(async()=>{await s.runEvent(Date.now(),()=>{s.windowAdd('w',1,900);s.setKey('seen','yes',3600)});await assert.rejects(s.runEvent(Date.now(),()=>{s.windowAdd('w',2,900);s.setKey('bad',1,3600);throw Error('fail')}));})()");
 run("assert.deepEqual(s.windowGet('w',900),[1]);assert.equal(s.getKey('seen'),'yes');assert.equal(s.getKey('bad'),null)");
});
test('ordered block recovery retries failed blocks and resumes saved cursor',async()=>{
 const kv=new Map([['cursor',{number:1,hash:'h1'}]]),seen=[];let fail=true;
 const block=n=>({number:'0x'+n.toString(16),hash:'h'+n,parentHash:'h'+(n-1),timestamp:'0x'+(1000+n).toString(16),transactions:[]});
 const opts={rpc:async(m,[n]=[])=>m==='eth_blockNumber'?'0x4':block(Number(BigInt(n))),key:'cursor',getKey:k=>kv.get(k),setKey:(k,v)=>kv.set(k,v),now:()=>1010000,runEvent:async(at,f)=>f(),processBlock:async b=>{if(b.number==='0x3'&&fail)throw Error('offline');seen.push(b.number);}};
 await assert.rejects(new RecentBlocks(opts).poll(),/offline/);assert.equal(kv.get('cursor').number,2);
 fail=false;await new RecentBlocks(opts).poll();assert.deepEqual(seen,['0x2','0x3','0x4']);
 await new RecentBlocks(opts).poll();assert.equal(seen.length,3);
});
test('recovery skips stale backlog using timestamps and refuses reorg mismatch',async()=>{
 const kv=new Map([['c',{number:1,hash:'h1'}]]),seen=[];
 const opts={key:'c',getKey:k=>kv.get(k),setKey:(k,v)=>kv.set(k,v),runEvent:async(a,f)=>f(),now:()=>100000,maxAgeMs:20000,
 rpc:async(m,[n]=[])=>{if(m==='eth_blockNumber')return '0xa';const i=Number(BigInt(n));return {number:n,hash:'h'+i,parentHash:'h'+(i-1),timestamp:'0x'+(i*10).toString(16),transactions:[]};},processBlock:async b=>seen.push(Number(BigInt(b.number)))};
 await new RecentBlocks(opts).poll();assert.deepEqual(seen,[8,9,10]);kv.set('c',{number:10,hash:'wrong'});await assert.rejects(new RecentBlocks(opts).poll(),/changed/);
});
function evm(){const store=memory(),alerts=[],log={error(){},warn(){},info(){}};let quote=200000;
 const api=load('monitors/evm.js',{'ws':{},'../utils/store':store,'../utils/alertProgress':require('../src/utils/alertProgress'),'../intelligence/flagged':{shortAddr:x=>x,isFlagged:()=>null},'../alerts/telegram':{sendAlert:a=>alerts.push(a),isBlocked:()=>false},'./accumulationExtra':require('../src/monitors/accumulationExtra'),'./exchangeWatchlist':{isExchangeWallet:()=>false},'../utils/prices':{toUSD:async()=>quote,fmtUSD:String},'../utils/logger':log,'./tornadoDeploy':{getWatchedWithdrawals:()=>new Map(),checkHopTransfer(){},confirmTokenContract(){}}},'\nmodule.exports.handle=handleTx;');
 return {...store,alerts,api,setPrice:p=>quote=p};}
test('failed ETH transactions never count; missing receipts and missing prices remain retryable',async()=>{
 const f=evm(),tx=i=>({from:A,to:B,hash:'tx'+i,blockHash:'block',value:'0x1'});
 const handle=(i,status)=>f.api.handle(tx(i),'ETH','url',false,async()=>({transactionHash:'tx'+i,blockHash:'block',status}));
 for(let i=1;i<=3;i++)await handle(i,'0x0');assert.equal(f.alerts.length,0);assert.equal(f.windows.size,0);
 await assert.rejects(handle(4,undefined),/receipt/);assert.equal(f.getKey('tx:ETH:tx4'),undefined);
 f.setPrice(null);await assert.rejects(handle(4,'0x1'),/price/);f.setPrice(200000);
 await handle(4,'0x1');await handle(5,'0x1');assert.equal(f.alerts.length,0);
 await handle(6,'0x1');assert.equal(f.alerts.length,1);await handle(6,'0x1');assert.equal(f.alerts.length,1);
});
function cf(get){const store=memory(),alerts=[];
 const api=load('monitors/chainflip.js',{'axios':{get},'../utils/store':store,'../intelligence/flagged':{shortAddr:x=>x},'../alerts/telegram':{sendAlert:a=>alerts.push(a)},'../utils/prices':{getPrice:async()=>3000,fmtUSD:String},'../utils/logger':{error(){},alert(){},info(){}},'../utils/freshness':require('../src/utils/freshness')},'\nmodule.exports.processTx=processTx;module.exports.fetchVaultTxs=fetchVaultTxs;');return {...store,api,alerts};}
test('Chainflip paginates both streams and treats API rejection as failure, not empty data',async()=>{
 const calls=[];const f=cf(async(u,{params:p})=>{calls.push([p.action,p.page]);return {data:{status:'1',result:p.page===1?Array.from({length:1000},()=>({})):[]}};});
 await f.api.fetchVaultTxs();assert.deepEqual(calls,[['txlist',1],['txlist',2],['txlistinternal',1],['txlistinternal',2]]);
 const bad=cf(async()=>({data:{status:'0',message:'NOTOK',result:'rate limit'}}));await assert.rejects(bad.api.fetchVaultTxs(),/cursor retained/);
});
test('Chainflip counts individual successful payouts once, isolates direction, and preserves titles',async()=>{
 const f=cf(),vault='0xf5e10380213880111522dd0efd3dbb45b9f62bcc';
 const row={hash:'batch',traceId:'0',from:vault,to:A,value:'200000000000000000000',timeStamp:String(Math.floor(Date.now()/1000)),blockNumber:'1',isError:'0'};
 await f.api.processTx({...row,isError:'1'});assert.equal(f.alerts.length,0);
 await f.api.processTx(row);await f.api.processTx(row);await f.api.processTx({...row,traceId:'1'});
 assert.equal(f.alerts.length,2);assert.notEqual(f.alerts[0].alertId,f.alerts[1].alertId);
 await f.api.processTx({...row,hash:'in',from:A,to:vault,traceId:undefined});assert.match(f.alerts[2].title,/Deposit/);
 await f.api.processTx({...row,traceId:'2'});assert.match(f.alerts[3].title,/Vault Burst/);assert.match(f.alerts[3].body,/3 transactions/);
});
test('a successful event stays checkpointed when a later event in its block fails',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'partial-block-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.resolve(__dirname,'../src/utils/store.js'),env={...process.env,STORE_PATH:path.join(dir,'store.json')};
 execFileSync(process.execPath,['-e',`const s=require(${JSON.stringify(file)});(async()=>{await s.runEvent(Date.now(),()=>{s.windowAdd('w','first',900);s.setKey('tx:first',1,3600)});try{await s.runEvent(Date.now(),()=>{s.windowAdd('w','second',900);throw Error('receipt unavailable')})}catch{}})();`],{env});
 execFileSync(process.execPath,['-e',`const s=require(${JSON.stringify(file)}),a=require('assert/strict');a.deepEqual(s.windowGet('w',900),['first']);a.equal(s.getKey('tx:first'),1);a.equal(s.getKey('cursor'),null);`],{env});
});
test('replayed historical events use block time, not replay speed, for accumulation',t=>{
 const dir=fs.mkdtempSync(path.join(os.tmpdir(),'event-time-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));
 const file=path.resolve(__dirname,'../src/utils/store.js'),env={...process.env,STORE_PATH:path.join(dir,'store.json')};
 execFileSync(process.execPath,['-e',`const s=require(${JSON.stringify(file)}),a=require('assert/strict');(async()=>{const now=Date.now();for(const age of [20,10,0])await s.runEvent(now-age*60000,()=>s.windowAdd('w',age,900));a.deepEqual(s.windowGet('w',900),[10,0]);})()`],{env});
});
test('RPC recovery supports configured Base chain while retaining Ethereum default validation',async()=>{
 const {makeRpc}=load('monitors/exchangeMonitor.js',{'axios':{post:async(u,{method})=>({data:{result:method==='eth_chainId'?'0x2105':'0x10'}})},'path':{},'./exchangeCore':{},'./exchangeFeeds':{},'./exchangeFresh':{},'./exchange-wallets.json':[],'../utils/prices':{},'../alerts/telegram':{},'../utils/logger':{}});
 assert.equal(await makeRpc(['https://example.invalid'],'0x2105')('eth_blockNumber',[]),'0x10');
 await assert.rejects(makeRpc(['https://example.invalid'])('eth_blockNumber',[]),/Wrong Ethereum chain/);
});
test('stale mismatched checkpoint recovers fresh blocks instead of permanently pausing',async()=>{
 const kv=new Map([['c',{number:1,hash:'old-provider-hash'}]]),seen=[];
 const opts={key:'c',getKey:k=>kv.get(k),setKey:(k,v)=>kv.set(k,v),runEvent:async(a,f)=>f(),now:()=>100000,maxAgeMs:20000,
 rpc:async(m,[n]=[])=>{if(m==='eth_blockNumber')return '0xa';const i=Number(BigInt(n));return {number:n,hash:'h'+i,parentHash:'h'+(i-1),timestamp:'0x'+(i*10).toString(16),transactions:[]};},processBlock:async b=>seen.push(Number(BigInt(b.number)))};
 await new RecentBlocks(opts).poll();assert.deepEqual(seen,[8,9,10]);assert.equal(kv.get('c').hash,'h10');
 await new RecentBlocks(opts).poll();assert.equal(seen.length,3);
});
test('failed stale-checkpoint recovery retains checkpoint for retry',async()=>{
 const saved={number:1,hash:'old'},kv=new Map([['c',saved]]);
 const scanner=new RecentBlocks({key:'c',getKey:k=>kv.get(k),setKey:(k,v)=>kv.set(k,v),runEvent:async(a,f)=>f(),now:()=>100000,maxAgeMs:20000,
 rpc:async(m,[n]=[])=>{if(m==='eth_blockNumber')return '0xa';if(n!=='0x1')throw Error('offline');return {number:n,hash:'changed',timestamp:'0xa'};},processBlock:()=>assert.fail('must not process')});
 await assert.rejects(scanner.poll(),/offline/);assert.equal(kv.get('c'),saved);
});
test('disabled Tornado correlation clears pending work and alerts without dropping normal Unit alerts',()=>{
 const {UnitMonitor,unitSettings}=require('../src/monitors/hyperunitCore');
 const store={data:{pending:[{alertId:'tcunit:old',tcUnitVerified:true},{alertId:'hyperunit:normal',unitHistoryVerified:true}],windows:{},unitTornadoPending:{old:{}}},update(fn){fn(this.data);}};
 new UnitMonitor({store,rules:unitSettings({}),sendAlert:()=>{}});
 assert.deepEqual(store.data.unitTornadoPending,{});
 assert.deepEqual(store.data.pending.map(a=>a.alertId),['hyperunit:normal']);
});

test('Beacon batches do not count toward ETH accumulation or fan-out, lookalike logs still count',async()=>{
 const topic='0x649bbc62d0e31342afea4e5cd82d4049e7e1ee912fc0889aa790803be39038c5';
 const beacon='0x00000000219ab540356cbb839cbe05303d7705fa';
 for(const fan of [false,true]){
   const f=evm();
   for(let i=0;i<6;i++){
     const other='0x'+String(i+3).repeat(40);
     const tx={from:A,to:fan?other:B,hash:'batch'+i,blockHash:'block',value:'0x1'};
     const logs=[{address:i===3?B:beacon,topics:[i<4?topic:'0xdead']}];
     await f.api.handle(tx,'ETH','url',false,async()=>({transactionHash:tx.hash,blockHash:'block',status:'0x1',logs}));
     assert.equal(f.alerts.length,i===5?1:0);
   }
   assert.match(f.alerts[0].alertId,fan?/^evm:fanout:/:/^evm:accum:/);
 }
});
