const {test}=require('node:test');
const assert=require('node:assert/strict');
const {ageFilter,earliestTransfer}=require('../src/alerts/walletAge');
const now=Date.now(), cutoff=now-365*86400000;
const alert={chain:'ETH',wallet:'0x'+'1'.repeat(40),alertId:'evm:fanout:ETH:example',eventAt:now};
test('old incoming activity suppresses both patterns even with recent sends',async()=>{
 const rpc=async(_, [q])=>({transfers:[{metadata:{blockTimestamp:new Date(q.toAddress?cutoff-1:now).toISOString()}}]});
 const check=ageFilter(async()=>'0x',a=>earliestTransfer(rpc,a));
 for(const id of ['evm:fanout:','evm:accum:','evm:accum:additional:','evm:accum:escalate:','near-stable:','exchange:ETH:'])
   assert.equal(await check({...alert,alertId:id},now),true);
 assert.equal(await check({...alert,alertId:'evm:bridge:1'},now),false);
 assert.equal(await check({...alert,eventAt:now-1},now),false);
});
test('contract bypasses history, delegated EOA still uses age and recent accounts pass',async()=>{
 assert.equal(await ageFilter(async()=>'0x6000',assert.fail)(alert,now),false);
 assert.equal(await ageFilter(async()=>'0xef0100'+'2'.repeat(40),async()=>cutoff-1)(alert,now),true);
 assert.equal(await ageFilter(async()=>'0x',async()=>now-1000)(alert,now),false);
 await assert.rejects(ageFilter(async()=>'0x',async()=>Infinity)(alert,now),/history/);
});
