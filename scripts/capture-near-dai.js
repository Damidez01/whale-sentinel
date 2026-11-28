const fs=require('fs');
(async()=>{
 const addresses=['0x163CAfc8a4278b692E44cB0E99A2fBC09620534f','0xe6f1A9021AE982139D0Ba818068e93Cd01872EB3','0xd1b55333277C78957cAfF50bEd2d9A66b84c72db'];
 const rows=[];
 for(const a of addresses){const data=await(await fetch('https://eth.blockscout.com/api/v2/addresses/'+a+'/token-transfers',{signal:AbortSignal.timeout(20000)})).json();
 if(data.next_page_params)throw Error('History incomplete');
 rows.push(...data.items.filter(x=>x.token.address_hash.toLowerCase()==='0x6b175474e89094c44da98b954eedeac495271d0f'&&BigInt(x.total.value)>0n).map(x=>({hash:x.transaction_hash,id:x.transaction_hash+':'+x.log_index,chain:'ETH',token:x.token.address_hash.toLowerCase(),symbol:'DAI',from:x.from.hash.toLowerCase(),to:x.to.hash.toLowerCase(),amount:x.total.value,at:Date.parse(x.timestamp),blockNumber:x.block_number,usd:Number(x.total.value)/1e18})));}
 fs.writeFileSync('test/fixtures/near-dai.json',JSON.stringify({source:'Blockscout Ethereum address token-transfer API',valuation:'Replay assumes DAI=$1; not historical production price',rows},null,2)+'\n');
 console.log('Saved '+rows.length+' genuine DAI records');
})().catch(e=>{console.error(e.name);process.exitCode=1;});
