const {TOKENS}=require('./exchangeFeeds');
const {HOT}=require('./nearIntentsCore');
const {traceOrigin}=require('./exchangeHop');
const {progress}=require('../utils/alertProgress');
const {isFresh,freshAlert}=require('../utils/freshness');
const address=x=>/^0x[0-9a-f]{40}$/.test(x||'')&&!/^0x0{40}$/.test(x);
function nearStableSettings(env=process.env) {
  const number=(k,d)=>{const n=Number(env[k]||d);if(!Number.isFinite(n)||n<=0)throw Error('Invalid '+k);return n;};
  const rules={rapidMin:number('ACCUM_MIN_USD',100000),rapidCount:number('ACCUM_COUNT',3),rapidMinutes:number('ACCUM_WIN_MIN',15),
    fanMin:number('FANOUT_LEG_USD',10000),fanCount:number('FANOUT_MIN_LEGS',3),fanMinutes:number('FANOUT_WIN_MIN',15)};
  if(!Number.isSafeInteger(rules.rapidCount)||!Number.isSafeInteger(rules.fanCount))throw Error('Invalid NEAR pattern count');
  return rules;
}
// Bounded same-token history; ambiguous/mixed funders are never attributed.
async function nearRoute(e,rpc) {
  const incoming=[];
  const route=await traceOrigin(e,{rules:{freshMaxTx:100,freshMaxHours:48},rpc:async(method,params)=>{
    const data=await rpc(method,params);
    if(params[0].toAddress)incoming.push(...(data?.transfers||[]));
    return data;
  }});
  if(!route)return null;
  const times=incoming.filter(r=>BigInt(r.rawContract.value)>0n&&Date.parse(r.metadata?.blockTimestamp)<=e.at)
    .map(r=>Date.parse(r.metadata.blockTimestamp));
  return {...route,fundingAt:Math.max(...times)};
}
class NearStablePatterns {
  constructor(store,{rules=nearStableSettings(),isBlocked=()=>false,ignore=()=>false,now=Date.now}={}) {
    Object.assign(this,{store,rules,isBlocked,ignore,now});this.wallets=[{chain:'ETH',address:HOT}];
  }
  async enrich(events,rpc) {
    const result=[];
    for(const e of events) {
      if(e.to===HOT&&e.from!==HOT&&e.usd>=this.rules.fanMin&&!this.isBlocked(e.from)&&!this.isBlocked(HOT)) {
        const key=e.id;let cached=this.store.data.nearRoutes?.[key];
        if(!cached) {
          try {cached={at:this.now(),route:await nearRoute(e,rpc)};}
          catch {throw Error('NEAR deposit history unavailable; retrying saved block range');}
          this.store.update(s=>{s.nearRoutes||={};s.nearRoutes[key]=cached;
            for(const [id,r]of Object.entries(s.nearRoutes))if(r.at<this.now()-2*86400000)delete s.nearRoutes[id];});
        }
        result.push({...e,route:cached.route});
      } else result.push(e);
    }
    return result;
  }
  commit(events,cursors={},health={}) {
    const now=this.now();
    this.store.update(s=>{
      const groups=new Map();
      for(const raw of events) {
        const e={...raw,from:raw.from?.toLowerCase(),to:raw.to?.toLowerCase()};
        if(!TOKENS[e.token]||TOKENS[e.token].symbol!==e.symbol||!isFresh(e.at,now)||!address(e.from)||!address(e.to)||e.from===e.to||!Number.isFinite(e.usd)||e.usd<=0||BigInt(e.amount)<=0n)continue;
        let kind,wallet,destination,at;
        if(e.from===HOT){kind='rapid';wallet=e.to;at=e.at;}
        else if(e.to===HOT&&e.route&&address(e.route.originalSource)&&e.route.originalSource!==HOT){
          kind='fanout';wallet=e.route.originalSource;destination=e.from;at=e.route.fundingAt;
          if(!Number.isFinite(at)||at>e.at||!isFresh(at,now))continue;
        } else continue;
        if(this.isBlocked(HOT)||this.isBlocked(wallet)||this.isBlocked(destination)||this.ignore(wallet)||(destination&&this.ignore(destination)))continue;
        const id=[kind,e.hash,wallet,destination||''].join(':');
        const g=groups.get(id)||{id,kind,wallet,destination,at,eventAt:e.at,hash:e.hash,usd:0,symbols:new Set(),ids:new Set()};
        if(g.ids.has(e.id))continue;g.ids.add(e.id);g.usd+=e.usd;g.symbols.add(e.symbol);g.at=Math.max(g.at,at);groups.set(id,g);
      }
      for(const g of [...groups.values()].sort((a,b)=>a.at-b.at)) {
        if(s.seen[g.id])continue;s.seen[g.id]=g.eventAt;
        const rapid=g.kind==='rapid',min=rapid?this.rules.rapidMin:this.rules.fanMin;
        if(g.usd<min)continue;
        const minutes=rapid?this.rules.rapidMinutes:this.rules.fanMinutes,initial=rapid?this.rules.rapidCount:this.rules.fanCount;
        const key=g.kind+':'+g.wallet,old=s.windows[key]||[],watermark=Math.max(g.at,...old.map(r=>r.at));
        const rows=old.filter(r=>r.at>watermark-minutes*60000&&!this.isBlocked(r.destination));
        if(g.at<=watermark-minutes*60000)continue;
        rows.push({...g,symbols:[...g.symbols],ids:undefined});s.windows[key]=rows;
        const count=rapid?new Set(rows.map(r=>r.hash)).size:new Set(rows.map(r=>r.destination)).size;
        const total=rows.reduce((n,r)=>n+r.usd,0);
        const update=progress(s.notified[key],count,initial,Math.max(g.eventAt,s.notified[key]?.at||0),3600000,total);
        s.notified[key]=update.state;if(!update.notify)continue;
        const destinations=[...new Set(rows.map(r=>r.destination).filter(Boolean))];
        s.pending.push({alertId:'near-stable:'+g.id,eventAt:g.eventAt,chain:'ETH',wallet:g.wallet,walletLink:true,txHash:g.hash,
          countedWallets:[HOT,g.wallet,...destinations],
          title:rapid?'🚨 CRITICAL — NEAR Intents Rapid Fund Accumulation':'🚨 CRITICAL — NEAR Intents Fund Distribution Pattern',
          body:[`${rapid?'Receiving':'Source'} wallet: \`${g.wallet}\``,
            `Assets: ${[...new Set(rows.flatMap(r=>r.symbols))].join(', ')}`,
            `${count} ${rapid?'incoming transactions':'unique deposit addresses'} in ${minutes} minutes`,
            `Each qualifying ${rapid?'receipt':'sweep'}: ≥ $${min.toLocaleString('en-US')}`,
            `Total: $${Math.round(total).toLocaleString('en-US')}`,
            rapid?`From watched NEAR hot wallet: \`${HOT}\``:`Deposit routes verified by sweeps to \`${HOT}\`; window uses original funding times.`,
            'Observed Ethereum transfers; no individual NEAR operation match is inferred.'].join('\n')});
      }
      Object.assign(s.cursors,cursors);Object.assign(s.health,health);
      for(const [key,rows]of Object.entries(s.windows)){s.windows[key]=rows.filter(r=>r.at>now-3600000&&!this.isBlocked(r.wallet)&&!this.isBlocked(r.destination));if(!s.windows[key].length){delete s.windows[key];if(now-(s.notified[key]?.at||0)>=3600000)delete s.notified[key];}}
      for(const [id,at]of Object.entries(s.seen))if(at<now-2*86400000)delete s.seen[id];
    });
  }
  flush(send) {
    for(const a of [...this.store.data.pending]) {
      if(freshAlert(a,this.now())&&!a.countedWallets.some(w=>this.isBlocked(w)))send(a);
      this.store.update(s=>{s.pending=s.pending.filter(x=>x.alertId!==a.alertId);});
    }
  }
}
module.exports={NearStablePatterns,nearRoute,nearStableSettings};
