const WebSocket = require('ws');
const { windowAdd, windowGet, setKey, getKey, eventNow, runEvent } = require('../utils/store');
const { sendAlert } = require('../alerts/telegram');
const { getPrice, fmtUSD } = require('../utils/prices');
const logger = require('../utils/logger');
const notifyProgress = require('../utils/alertProgress').makeProgress({ getKey, setKey, now:eventNow });

// ── Pool config ──────────────────────────────────────────────
const POOLS = {
  '0xa160cdab225685da1d56aa342ad8841c3b53f291': { name: '100 ETH Pool', size: 100 },
  '0x910cbd523d972eb0a6f4cae4618ad62622b39dbf': { name: '10 ETH Pool',  size: 10  },
};

const DEPOSIT_TOPIC = '0xa945e51eec50ab98c161376f0db4cf2aeba3ec92755fe2fcd388bdbbb80ff196';

// Thresholds
const BURST_COUNT      = Number(process.env.TC_BURST_COUNT            || 3);
const BURST_WIN_MIN    = Number(process.env.TC_BURST_WINDOW_MIN       || 15);
const INCIDENT_COUNT   = Number(process.env.TC_INCIDENT_COUNT         || 10);
const INCIDENT_WIN_MIN = Number(process.env.TC_INCIDENT_WINDOW_MIN    || 60);
const COORD_WIN_MIN    = Number(process.env.TC_COORDINATED_WINDOW_MIN || 10);

async function handleDeposit(log, poolAddr, pool) {
  try {
    if (log.removed) return;
    const txHash   = log.transactionHash;
    const blockNum = parseInt(log.blockNumber, 16);

    // Dedup
    if (getKey(`tc:tx:${txHash}:${log.logIndex}`)) return;
    setKey(`tc:tx:${txHash}:${log.logIndex}`, '1', 3600);

    const ethPrice = await getPrice('ETH');

    // ── Coordinated detection (cross-wallet, same pool) ──
    const coordKey = `tc:pool:${poolAddr}:txs`;
    windowAdd(coordKey, txHash, COORD_WIN_MIN * 60);

    // ── Pool volume tracking ──
    const poolVolumeKey = `tc:pool:volume:${poolAddr}`;
    const totalInWindow = windowAdd(poolVolumeKey, { ts: Date.now(), txHash }, INCIDENT_WIN_MIN * 60);

    logger.alert(`[TC] Deposit → ${pool.name} | Block ${blockNum} | Total in ${INCIDENT_WIN_MIN}min: ${totalInWindow} | tx: ${txHash?.slice(0,10)}...`);

    const burst = windowAdd('tc:pool:burst:' + poolAddr, txHash, BURST_WIN_MIN * 60);
    const incident = totalInWindow >= INCIDENT_COUNT;
    const count = incident ? totalInWindow : burst;
    if (!notifyProgress('tc:' + poolAddr, count, incident ? INCIDENT_COUNT : BURST_COUNT)) return;
    const minutes = incident ? INCIDENT_WIN_MIN : BURST_WIN_MIN;
    const totalETH = count * pool.size;
    const escalating = incident && count > INCIDENT_COUNT;
    sendAlert({ chain:'ETH', eventAt:eventNow(), txHash,
      title: incident
        ? `🚨 CRITICAL — TC ${pool.name} ${escalating ? 'Escalating' : 'Incident'}`
        : `🟠 HIGH — TC ${pool.name} Burst`,
      alertId:'tc:progress:' + poolAddr + ':' + txHash + ':' + log.logIndex,
      body:[
        `Pool: Tornado Cash ${pool.name}`,
        '',
        `${escalating ? 'Now ' : ''}*${count} deposits* in ${minutes} min`,
        incident ? `Total: *${totalETH} ETH (${fmtUSD(totalETH * (ethPrice || 0))})*`
          : `Total: ${totalETH} ETH (${fmtUSD(totalETH * (ethPrice || 0))})`,
        '',
        incident ? (escalating ? '🔴 Incident still active and growing' : '🔴 High-volume pool activity detected')
          : '⚠️ Activity spike detected',
      ].join('\n') });

  } catch (err) {
    logger.error('[TC] handleDeposit error', { error: err.message });
    throw err;
  }
}

// ── WebSocket listener ───────────────────────────────────────
// Supports an Alchemy fallback key (ALCHEMY_ETH_FALLBACK) — after 3
// consecutive disconnects on the primary (e.g. 429 quota exceeded),
// switches to the fallback. Switches back to primary after 3 consecutive
// fallback failures.

function startTornadoMonitor() {
  const wssUrl = process.env.ALCHEMY_ETH_WSS;
  if (!wssUrl || wssUrl.includes('YOUR_KEY')) {
    logger.warn('[TC] No Alchemy ETH WSS — Tornado Cash monitor disabled');
    return;
  }

  const fallbackUrl = process.env.ALCHEMY_ETH_FALLBACK || null;
  const poolAddresses = Object.keys(POOLS);
  let ws;
  let reconnectDelay = 2000;
  let failCount      = 0;
  let usingFallback  = false;

  function currentUrl() {
    return usingFallback && fallbackUrl ? fallbackUrl : wssUrl;
  }

  const rpc=require('./exchangeMonitor').makeRpc([wssUrl,fallbackUrl]);
  let recoveredLogs=[];
  const recovery=new (require('./recentBlocks').RecentBlocks)({rpc,getKey,setKey,runEvent,key:'tc:cursor',
    maxAgeMs:require('../utils/freshness').MAX_AGE_MS,
    fullBlocks:false,blockCache:require('./sharedEthBlocks'),
    prepareRange:async(start,end)=>{
      if(start>end){recoveredLogs=[];return;}
      recoveredLogs=await rpc('eth_getLogs',[{fromBlock:'0x'+start.toString(16),toBlock:'0x'+end.toString(16),address:poolAddresses,topics:[DEPOSIT_TOPIC]}]);
      if(!Array.isArray(recoveredLogs))throw Error('Tornado logs unavailable');
    },
    processBlock:async block=>{
      const logs=recoveredLogs.filter(log=>log.blockNumber===block.number);
      for(const log of logs.sort((a,b)=>Number(BigInt(a.logIndex))-Number(BigInt(b.logIndex)))){
        const address=log.address?.toLowerCase();
        if(log.removed||log.blockHash!==block.hash||!POOLS[address]||log.topics?.[0]!==DEPOSIT_TOPIC)throw Error('Tornado log mismatch');
        await runEvent(Number(BigInt(block.timestamp))*1000,()=>handleDeposit(log,address,POOLS[address]));
      }
    }});
  const recover=()=>recovery.poll(require('./sharedEthBlocks').head()).catch(err=>logger.warn('[TC] '+require('../utils/scanFailure').scanFailure(err)+'; saved block retained for retry', {cursor:getKey('tc:cursor')?.number}));
  setInterval(recover,60000);
  function connect() {
    const url     = currentUrl();
    const fallTag = usingFallback ? ' [FALLBACK]' : '';
    logger.info(`[TC] Connecting to Alchemy for Tornado Cash monitoring...${fallTag}`);
    ws = new WebSocket(url);

    ws.on('open', () => {
      reconnectDelay = 2000;
      failCount      = 0;
      logger.info('[TC] Connected ✓ — Watching 100 ETH + 10 ETH pools');
      void recover();

      ws.send(JSON.stringify({
        jsonrpc: '2.0',
        id: 1,
        method: 'eth_subscribe',
        params: ['logs', {
          address: poolAddresses,
          topics: [DEPOSIT_TOPIC],
        }],
      }));
    });

    ws.on('message', (raw) => {
      try {
        const msg      = JSON.parse(raw);
        if (!msg.params?.result?.topics) return;
        const log      = msg.params.result;
        const poolAddr = log.address?.toLowerCase();
        const pool     = POOLS[poolAddr];
        if (!pool) return;
        void recover();
      } catch {}
    });

    ws.on('error', (err) => {
      logger.error('[TC] WebSocket error', { error: err.message });
    });

    ws.on('close', () => {
      failCount++;
      if (!usingFallback && fallbackUrl && failCount >= 3) {
        usingFallback = true;
        logger.warn('[TC] Primary failed 3x — switching to fallback');
        failCount = 0;
      } else if (usingFallback && failCount >= 3) {
        usingFallback = false;
        logger.warn('[TC] Fallback failed — retrying primary');
        failCount = 0;
      }
      logger.warn(`[TC] Disconnected. Reconnecting in ${reconnectDelay / 1000}s...`);
      setTimeout(() => {
        reconnectDelay = Math.min(reconnectDelay * 2, 30_000);
        connect();
      }, reconnectDelay);
    });
  }

  connect();
  setInterval(() => { if (ws?.readyState === WebSocket.OPEN) ws.ping(); }, 30_000);
}

module.exports = { startTornadoMonitor };
