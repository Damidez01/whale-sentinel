// Recover saved block gaps within the freshness horizon. One worker per feed;
// failed blocks retain the cursor and retry on the next head or timer tick.
class RecentBlocks {
 constructor({rpc,getKey,setKey,key,processBlock,runEvent,now=Date.now,maxAgeMs=1800000,batch=25,prepareRange=async()=>{},fullBlocks=true}){Object.assign(this,{rpc,getKey,setKey,key,processBlock,runEvent,now,maxAgeMs,batch,prepareRange,fullBlocks});}
 async poll(){
  if(this.busy)return;this.busy=true;
  try{
   const head=Number(BigInt(await this.rpc('eth_blockNumber',[])));
   let cursor=this.getKey(this.key),start=cursor?cursor.number+1:head;
   if(cursor){
    const block=await this.block(cursor.number,false);
    if(block.hash!==cursor.hash)throw Error('Saved block changed; recovery paused');
    if(Number(BigInt(block.timestamp))*1000<this.now()-this.maxAgeMs){
     // Binary search the first fresh block, not an assumed block-time estimate.
     let lo=cursor.number,hi=head;
     while(lo<hi){const mid=Math.floor((lo+hi)/2),b=await this.block(mid,false);if(Number(BigInt(b.timestamp))*1000<this.now()-this.maxAgeMs)lo=mid+1;else hi=mid;}
     start=lo;cursor=null;
    }
   }
   await this.prepareRange(start,Math.min(head,start+this.batch-1));
   for(let n=start;n<=Math.min(head,start+this.batch-1);n++){
    const block=await this.block(n,this.fullBlocks),at=Number(BigInt(block.timestamp))*1000;
    if(cursor&&block.parentHash!==cursor.hash)throw Error('Block ancestry mismatch');
    if(at>=this.now()-this.maxAgeMs)await this.processBlock(block);
    await this.runEvent(at,async()=>{
     this.setKey(this.key,{number:n,hash:block.hash},30*86400);
    });cursor={number:n,hash:block.hash};
   }
  }finally{this.busy=false;}
 }
 async block(n,full){const b=await this.rpc('eth_getBlockByNumber',['0x'+n.toString(16),full]);if(!b?.hash||!b.timestamp||Number(BigInt(b.number))!==n||(full&&!Array.isArray(b.transactions)))throw Error('Block unavailable');return b;}
}
module.exports={RecentBlocks};
