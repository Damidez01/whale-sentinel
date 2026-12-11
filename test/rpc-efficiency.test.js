const {test}=require('node:test');
const assert=require('node:assert/strict');
const {RecentBlocks}=require('../src/monitors/recentBlocks');
const block=n=>({number:'0x'+n.toString(16),hash:'h'+n,parentHash:'h'+(n-1),timestamp:'0x'+(1000+n).toString(16),transactions:[]});
function fixture(extra={}){
 const kv=new Map(),calls=[],seen=[];let head=1;
 const opts={key:'c',getKey:k=>kv.get(k),setKey:(k,v)=>kv.set(k,v),now:()=>1010000,runEvent:async(a,f)=>f(),processBlock:async b=>seen.push(b.number),
 rpc:async(m,[n]=[])=>{calls.push(m);return m==='eth_blockNumber'?'0x'+head.toString(16):block(Number(BigInt(n)));},...extra};
 return {worker:new RecentBlocks(opts),opts,kv,calls,seen,setHead:n=>head=n};
}
test('live heads cost one full block read per block and recover skipped heads',async()=>{
 const f=fixture();await f.worker.poll({number:'0x1'});await f.worker.poll({number:'0x3'});
 assert.deepEqual(f.calls,Array(3).fill('eth_getBlockByNumber'));
 assert.deepEqual(f.seen,['0x1','0x2','0x3']);
});
test('watchdog without a live head discovers missed blocks',async()=>{
 const f=fixture();await f.worker.poll({number:'0x1'});f.setHead(3);await f.worker.poll();
 assert.equal(f.calls.filter(m=>m==='eth_blockNumber').length,1);assert.equal(f.kv.get('c').number,3);
});
test('Tornado shares full blocks without redundant header requests',async()=>{
 const cache=new Map(),blockCache={get:n=>cache.get(n),put:b=>cache.set(Number(BigInt(b.number)),b)};
 const eth=fixture({blockCache});await eth.worker.poll({number:'0x1'});await eth.worker.poll({number:'0x3'});
 const tc=fixture({blockCache,fullBlocks:false});await tc.worker.poll({number:'0x1'});await tc.worker.poll({number:'0x3'});
 assert.equal(tc.calls.length,0);assert.deepEqual(tc.seen,['0x1','0x2','0x3']);
});
test('cached blocks cannot bypass restart checkpoint validation',async()=>{
 const f=fixture({blockCache:{get:n=>block(n),put(){}}});f.kv.set('c',{number:1,hash:'changed'});
 await assert.rejects(f.worker.poll({number:'0x2'}),/Saved block changed/);
 assert.equal(f.calls.length,1);assert.equal(f.kv.get('c').number,1);
});
test('live ancestry mismatch preserves last successful cursor',async()=>{
 const f=fixture();await f.worker.poll({number:'0x1'});
 f.worker.rpc=async()=>({...block(2),parentHash:'reorganized'});
 await assert.rejects(f.worker.poll({number:'0x2'}),/ancestry/);assert.equal(f.kv.get('c').number,1);
});
test('failed processing retries the same cached block before advancing',async()=>{
 let fail=true;const f=fixture({processBlock:async()=>{if(fail)throw Error('offline');}});
 await assert.rejects(f.worker.poll({number:'0x1'}),/offline/);assert.equal(f.kv.size,0);
 fail=false;await f.worker.poll({number:'0x1'});assert.equal(f.kv.get('c').number,1);
});
