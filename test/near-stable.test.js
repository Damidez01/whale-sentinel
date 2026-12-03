const {test}=require('node:test');
const assert=require('node:assert/strict');
const fs=require('fs'),os=require('os'),path=require('path');
const {ExchangeStore,settings}=require('../src/monitors/exchangeCore');
const {NearStablePatterns,nearRoute}=require('../src/monitors/nearStablePatterns');
const {HOT}=require('../src/monitors/nearIntentsCore');
const {TOKENS,EthereumExchangeFeed,TRANSFER}=require('../src/monitors/exchangeFeeds');
const tokens=Object.keys(TOKENS),A='0x'+'1'.repeat(40),B='0x'+'2'.repeat(40),NOW=Date.now();
const ev=(id,extra={})=>({id,hash:id,chain:'ETH',from:HOT,to:A,at:NOW-60000,usd:100000,amount:'100000000000',token:tokens[0],symbol:'USDC',...extra});
function fixture(t,options={}){const dir=fs.mkdtempSync(path.join(os.tmpdir(),'near-stable-'));t.after(()=>fs.rmSync(dir,{recursive:true,force:true}));const store=new ExchangeStore(path.join(dir,'state.json'));return new NearStablePatterns(store,{now:()=>NOW,...options});}
test('rapid combines genuine stablecoins, counts transactions once, and survives restart',t=>{
 const e=fixture(t);e.commit([ev('a'),ev('b',{token:tokens[1],symbol:'USDT'})]);assert.equal(e.store.data.pending.length,0);
 const restarted=new NearStablePatterns(new ExchangeStore(e.store.file),{now:()=>NOW});
 restarted.commit([ev('c',{token:tokens[2],symbol:'DAI'})]);assert.equal(restarted.store.data.pending.length,1);
 assert.match(restarted.store.data.pending[0].title,/Rapid/);
 restarted.commit([ev('c'),ev('d'),ev('e')]);assert.equal(restarted.store.data.pending.length,1);
 restarted.commit([ev('f')]);assert.equal(restarted.store.data.pending.length,2);
});
test('same-transaction legs aggregate once per receiver; unrelated, stale, fake, zero and self transfers excluded',t=>{
 const e=fixture(t);e.commit([ev('1',{usd:50000}),ev('2',{hash:'1',usd:50000}),ev('3',{hash:'1',to:B}),
 ev('fake',{token:A}),ev('other',{from:B}),ev('zero',{amount:'0'}),ev('old',{at:NOW-3600000}),ev('self',{to:HOT})]);
 assert.equal(e.store.data.windows['rapid:'+A].length,1);assert.equal(e.store.data.pending.length,0);
 e.commit([ev('4'),ev('5')]);assert.equal(e.store.data.pending.length,1);
});
test('fan-out requires three distinct verified deposit addresses; direct hot deposits do not count',t=>{
 const e=fixture(t);const deposit=(id,from)=>ev(id,{from,to:HOT,usd:20001,route:{originalSource:A,fundingAt:NOW-120000}});
 e.commit([deposit('1',B),deposit('2',B),ev('direct',{from:A,to:HOT})]);assert.equal(e.store.data.pending.length,0);
 e.commit([deposit('3','0x'+'3'.repeat(40)),deposit('4','0x'+'4'.repeat(40))]);assert.equal(e.store.data.pending.length,1);
 assert.match(e.store.data.pending[0].title,/Distribution/);assert.equal(e.store.data.pending[0].wallet,A);
});
test('fan-out uses funding times instead of bunched sweep times',t=>{
 const e=fixture(t);e.commit([0,1,2].map((n)=>ev('a'+n,{from:'0x'+String(n+2).repeat(40),to:HOT,route:{originalSource:A,fundingAt:NOW-60000-n*8*60000}})));
 assert.equal(e.store.data.pending.length,0);
});
test('blocking receiver or original source suppresses queued delivery',t=>{
 let blocked=false;const e=fixture(t,{isBlocked:w=>blocked&&w===A});e.commit([ev('a'),ev('b'),ev('c')]);blocked=true;
 e.flush(()=>assert.fail('blocked alert delivered'));assert.equal(e.store.data.pending.length,0);
});
test('history errors retain cursor and incomplete histories are not attributed',async t=>{
 const e=fixture(t);await assert.rejects(e.enrich([ev('in',{from:B,to:HOT})],async()=>{throw Error('offline');}),/history unavailable/);
 assert.deepEqual(e.store.data.cursors,{});
 assert.equal(await nearRoute(ev('in',{from:B,to:HOT,blockNumber:1}),async()=>({transfers:[],pageKey:'more'})),null);
});
test('real DAI wallet replay verifies three deposit routes and emits one 250k fan-out',async t=>{
 const data=require('./fixtures/near-dai.json'),rows=data.rows;
 const sweeps=rows.filter(r=>r.to===HOT).sort((a,b)=>a.at-b.at);
 const now=sweeps.at(-1).at+60000;
 const e=fixture(t,{now:()=>now});
 const rpc=async(method,[p])=>{
   assert.equal(method,'alchemy_getAssetTransfers');assert.deepEqual(p.category,['erc20']);
   const max=Number(BigInt(p.toBlock));
   return {transfers:rows.filter(r=>r.blockNumber<=max&&(p.fromAddress?r.from===p.fromAddress:r.to===p.toAddress)).map(r=>({
     hash:r.hash,from:r.from,to:r.to,blockNum:'0x'+r.blockNumber.toString(16),rawContract:{address:r.token,value:'0x'+BigInt(r.amount).toString(16)},metadata:{blockTimestamp:new Date(r.at).toISOString()}
   }))};
 };
 for(const sweep of sweeps)e.commit(await e.enrich([sweep],rpc));
 assert.equal(e.store.data.pending.length,1);
 const alert=e.store.data.pending[0];assert.equal(alert.wallet,'0x6df636e6b70e210de1bbd12a8f45d1876a1a0f2f');
 assert.match(alert.body,/3 unique deposit addresses/);assert.match(alert.body,/250,000/);
 assert.match(alert.title,/Distribution/);assert.equal(alert.eventAt,Date.parse('2026-11-23T06:50:11Z'));
 e.commit(await e.enrich(sweeps,rpc));assert.equal(e.store.data.pending.length,1);
});
test('feed requests only canonical stablecoins to/from NEAR and passes outgoing receipts to rapid engine',async t=>{
 const e=fixture(t),calls=[],topic=a=>'0x'+a.slice(2).padStart(64,'0');
 const hashes=['0x1','0x2','0x3'];
 const block={number:'0x64',hash:'block',parentHash:'parent',timestamp:'0x'+Math.floor((NOW-60000)/1000).toString(16),transactions:hashes.map(hash=>({hash}))};
 const feed=new EthereumExchangeFeed({engine:e,rules:{...settings({}),confirmations:1,fanoutEnabled:true},price:async()=>1,
 rpc:async(method,[p])=>{assert.equal(method,'eth_getLogs');calls.push(p);assert.deepEqual(p.address,tokens);
   if(p.topics[1]===null){assert.deepEqual(p.topics[2],[topic(HOT)]);return [];}
   assert.deepEqual(p.topics[1],[topic(HOT)]);
   return hashes.map((hash,i)=>({address:tokens[0],topics:[TRANSFER,topic(HOT),topic(A)],data:'0x'+(100000000000n).toString(16).padStart(64,'0'),blockNumber:'0x64',blockHash:'block',transactionHash:hash,transactionIndex:'0x'+i.toString(16),logIndex:'0x'+i.toString(16)}));
 }});
 feed.observe(block);feed.observe({...block,number:'0x65',hash:'next',parentHash:'block'});await feed.poll();
 assert.equal(calls.length,2);assert.equal(e.store.data.pending.length,1);assert.equal(e.store.data.cursors.ETH.number,100);
});
test('rapid count milestones, one-hour reset and receiver separation',t=>{
 const e=fixture(t);e.commit(Array.from({length:10},(_,i)=>ev('n'+i)));
 // Initial three, value doubling at six, and count milestone ten.
 assert.equal(e.store.data.pending.length,3);
 assert.match(e.store.data.pending.at(-1).body,/10 incoming transactions/);
 e.commit([ev('b1',{to:B}),ev('b2',{to:B})]);assert.equal(e.store.data.pending.length,3);
 e.now=()=>NOW+3700000;
 e.commit([0,1,2].map(i=>ev('reset'+i,{at:NOW+3600000+i*1000})));
 assert.equal(e.store.data.pending.length,4);
});

test('NEAR distribution excludes 20k and below and ignores general ETH fanout minimum',t=>{
 const {nearStableSettings}=require('../src/monitors/nearStablePatterns');
 assert.equal(nearStableSettings({FANOUT_LEG_USD:'10000'}).fanMin,20000);
 const e=fixture(t);
 const deposits=usd=>[2,3,4].map(n=>ev(usd+':'+n,{usd,from:'0x'+String(n).repeat(40),to:HOT,route:{originalSource:A,fundingAt:NOW-120000}}));
 e.commit(deposits(19999));e.commit(deposits(20000));assert.equal(e.store.data.pending.length,0);
 e.commit(deposits(20001));assert.equal(e.store.data.pending.length,1);
 assert.match(e.store.data.pending[0].body,/> \$20,000/);
});
