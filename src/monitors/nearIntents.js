const path=require('path');
const {ExchangeStore,settings}=require('./exchangeCore');
const {EthereumExchangeFeed,TOKENS}=require('./exchangeFeeds');
const {makeRpc}=require('./exchangeMonitor');
const {NearOutflows,WBTC}=require('./nearIntentsCore');
const {getPrice}=require('../utils/prices');
const {sendAlert,isBlocked}=require('../alerts/telegram');
const logger=require('../utils/logger');
const {NearStablePatterns}=require('./nearStablePatterns');
let feed,stableFeed,started=false;
function observeNearBlock(block) { feed?.observe(block); stableFeed?.observe(block); }
function startNearIntentsMonitor() {
  if(started || process.env.NEAR_INTENTS_ENABLED==='false') return false;
  if(!process.env.ALCHEMY_ETH_WSS || process.env.ALCHEMY_ETH_WSS.includes('YOUR_KEY')) return false;
  const rules=settings();
  const engine=new NearOutflows(new ExchangeStore(path.join(process.env.TELEGRAM_DATA_DIR||'/data','near-intents-state.json')),
    {min:Number(process.env.NEAR_INTENTS_MIN_USD||100000),isBlocked});
  feed=new EthereumExchangeFeed({engine,rules,outgoingOnly:true,tokens:{[WBTC]:{symbol:'WBTC',decimals:8}},
    rpc:makeRpc([process.env.ALCHEMY_ETH_WSS,process.env.ALCHEMY_ETH_FALLBACK]),
    price:symbol=>getPrice(symbol,{maxAgeMs:15*60000})});
  const stableEngine=new NearStablePatterns(new ExchangeStore(path.join(process.env.TELEGRAM_DATA_DIR||'/data','near-stable-state.json')),
    {isBlocked,ignore:address=>require('./evm').isNoisyDestination(address)});
  const stableRpc=makeRpc([process.env.ALCHEMY_ETH_WSS,process.env.ALCHEMY_ETH_FALLBACK]);
  stableFeed=new EthereumExchangeFeed({engine:stableEngine,rules:{...rules,fanoutEnabled:true},tokens:TOKENS,
    rpc:stableRpc,price:symbol=>getPrice(symbol,{maxAgeMs:15*60000}),filterEvents:events=>stableEngine.enrich(events,stableRpc)});
  let stableBusy=false;
  const stablePoll=async()=>{
    if(stableBusy)return;stableBusy=true;
    try {stableEngine.flush(sendAlert);await stableFeed.poll();stableEngine.flush(sendAlert);
      if(stableEngine.store.data.health.ETH?.ok && Date.now()-stableEngine.store.data.health.ETH.checkedAt<300000)logger.info('[NEAR:Stable] Pattern scan succeeded',stableEngine.store.data.health.ETH);
    }catch(err){logger.warn('[NEAR:Stable] '+(err.isAxiosError?'Provider request failed':err.message)+'; saved progress retained');}
    finally{stableBusy=false;}
  };
  void stablePoll();setInterval(stablePoll,rules.pollMs);
  logger.info('[NEAR:Stable] USDC/USDT/DAI rapid receipts and verified deposit fan-out enabled');
  let busy=false;
  const poll=async()=>{
    if(busy)return; busy=true;
    try { engine.flush(sendAlert); await feed.poll(); engine.flush(sendAlert);
      if(engine.store.data.health.ETH?.ok && Date.now()-engine.store.data.health.ETH.checkedAt<300000) logger.info('[NEAR] WBTC outflow scan succeeded',engine.store.data.health.ETH);
    } catch(err) { logger.warn('[NEAR] '+(err.isAxiosError?'Provider request failed':err.message)+'; saved progress retained'); }
    finally { busy=false; }
  };
  started=true; void poll(); setInterval(poll,rules.pollMs);
  logger.info(`[NEAR] WBTC outflows >=$${engine.min}/transaction; grouped by receiver; updates on doubling or 3/10/20 rapid receipts; polling ${rules.pollMs/1000}s`);
  return true;
}
module.exports={observeNearBlock,startNearIntentsMonitor};
