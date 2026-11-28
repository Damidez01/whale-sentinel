const axios = require('axios');
const { windowAdd, windowGet, setKey, getKey, runEvent } = require('../utils/store');
const { shortAddr } = require('../intelligence/flagged');
const { sendAlert } = require('../alerts/telegram');
const { getPrice, fmtUSD } = require('../utils/prices');
const logger = require('../utils/logger');
const { cutoff, isFresh } = require('../utils/freshness');

const VAULT         = '0xf5e10380213880111522dd0efd3dbb45b9f62bcc';
const ETHERSCAN_KEY = process.env.ETHERSCAN_API_KEY;
const MIN_USD       = Number(process.env.CHAINFLIP_MIN_USD       || 500_000);
const BURST_COUNT   = Number(process.env.CHAINFLIP_BURST_COUNT   || 3);
const BURST_WIN_MIN = Number(process.env.CHAINFLIP_BURST_WIN_MIN || 30);
const POLL_MS       = 30_000;

// ── Block cursor — persisted so restarts don't re-alert ──────
// On startup we restore from store; on each processed tx we advance it.
let lastSeenBlock = 0;
let floorCheckedAt = 0;
let scanFloor = 0;
let polling = false;

async function skipBacklog() {
  if (floorCheckedAt && Date.now() - floorCheckedAt < 60000) return;
  const { data } = await axios.get('https://api.etherscan.io/v2/api', {
    params: { chainid: 1, module: 'block', action: 'getblocknobytime',
      timestamp: Math.floor(cutoff() / 1000), closest: 'before', apikey: ETHERSCAN_KEY },
    timeout: 15000,
  });
  const floor = Number(data?.result);
  if (data?.status !== '1' || !Number.isSafeInteger(floor) || floor <= 0) {
    throw Error('Cannot resolve recent Chainflip block; scan deferred');
  }
  if (lastSeenBlock < floor - 1) {
    logger.info(`[CF] Skipping old backlog; resuming near block ${floor}`);
    advanceCursor(floor - 1);
  }
  scanFloor=floor;
  floorCheckedAt = Date.now();
}

function restoreCursor() {
  const saved = getKey('cf:lastBlock');
  if (saved) {
    lastSeenBlock = Number(saved);
    logger.info(`[CF] Resuming from block ${lastSeenBlock}`);
  }
}

function advanceCursor(blockNumber) {
  const n = Number(blockNumber);
  if (n > lastSeenBlock) {
    lastSeenBlock = n;
    setKey('cf:lastBlock', lastSeenBlock.toString(), 86400 * 30);
  }
}

// ── Fetch vault transactions ─────────────────────────────────

async function fetchWithRetry(params, label) {
  for (let attempt=0;attempt<2;attempt++) {
    try {
      const {data}=await axios.get('https://api.etherscan.io/v2/api',{params,timeout:15000});
      if(data?.status==='1'&&Array.isArray(data.result))return data.result;
      if(data?.status==='0'&&data.message==='No transactions found'&&Array.isArray(data.result)&&data.result.length===0)return [];
      throw Error('Invalid explorer response');
    } catch { if(attempt===1)throw Error('Chainflip '+label+' unavailable; cursor retained'); }
  }
}
async function fetchVaultTxs() {
  const common={address:VAULT,sort:'asc',startblock:scanFloor||lastSeenBlock+1,endblock:99999999,offset:1000,apikey:ETHERSCAN_KEY,chainid:1,module:'account'};
  const result={};
  for(const [name,action]of [['inflows','txlist'],['outflows','txlistinternal']]){
    const rows=[];
    for(let page=1;page<=100;page++){
      const batch=await fetchWithRetry({...common,action,page},action);
      rows.push(...batch);
      if(batch.length<common.offset){result[name]=rows;break;}
      if(page===100)throw Error('Chainflip page budget exceeded; cursor retained');
    }
  }
  return result;
}

// ── Process a single vault transaction ───────────────────────

async function processTx(tx) {
  try {
    const eventAt = Number(tx.timeStamp) * 1000;
    if (!isFresh(eventAt) || tx.isError === '1' || tx.txreceipt_status === '0') return;
    const isInflow  = tx.to?.toLowerCase()   === VAULT;
    const isOutflow = tx.from?.toLowerCase() === VAULT;

    // Dedup — 7-day TTL so restarts never re-alert
    if(getKey(`cf:tx:${tx.hash}:${isInflow ? 'in' : 'out'}`))return; // Preserve pre-upgrade delivered dedup.
    if(isOutflow && tx.traceId == null)throw Error('Chainflip internal transfer identity missing');
    const dedupKey = `cf:v2:${tx.hash}:${isInflow ? 'in' : 'out'}:${tx.traceId ?? 'normal'}`;
    if (getKey(dedupKey)) {
      return;
    }


    const direction = isOutflow
      ? { emoji: '📤', label: 'Chainflip ETH outflow', wallet: tx.to   }
      : { emoji: '📥', label: 'Chainflip ETH inflow',  wallet: tx.from };

    const ethPrice = await getPrice('ETH');
    if (!ethPrice) throw Error('Chainflip ETH price unavailable');
    setKey(dedupKey, '1', 86400 * 7);

    const ethAmount = Number(tx.value) / 1e18;
    if (ethAmount < 0.1) { return; }

    const usdValue = ethAmount * ethPrice;
    if (usdValue < MIN_USD) { return; }

    logger.alert(`[CF] ${direction.label} | ${ethAmount.toFixed(2)} ETH ($${(usdValue/1000).toFixed(0)}K) | ${direction.wallet?.slice(0, 10)}...`);

    // ── Burst detection ──────────────────────────────────────
    const burstKey   = `cf:burst:v2:${isOutflow ? 'out' : 'in'}:${direction.wallet?.toLowerCase()}`;
    const burstCount = windowAdd(burstKey, usdValue, BURST_WIN_MIN * 60);

    if (burstCount >= BURST_COUNT) {
      const all      = windowGet(burstKey, BURST_WIN_MIN * 60);
      const totalUSD = all.reduce((s, v) => s + Number(v), 0);

      sendAlert({
        eventAt,
        chain: 'ETH',
        title: '🚨 CRITICAL — Chainflip Vault Burst',
        alertId: `cf:burst:${direction.wallet}:${burstCount}:${tx.hash}:${tx.traceId ?? 'normal'}`,
        txHash: tx.hash,
        wallet: direction.wallet,
        walletLink: true,
        body: [
          `Direction: ${direction.emoji} ${direction.label}`,
          `Wallet: \`${shortAddr(direction.wallet)}\``,
          ``,
          `*${burstCount} transactions in ${BURST_WIN_MIN} min*`,
          `Total: *${fmtUSD(totalUSD)}*`,
          `Latest: ${ethAmount.toFixed(2)} ETH (${fmtUSD(usdValue)})`,
          ``,
          `🔗 [Chainflip Explorer](https://scan.chainflip.io)`,
        ].join('\n'),
      });
    } else {
      sendAlert({
        eventAt,
        chain: 'ETH',
        title: `🟠 HIGH — Chainflip Vault ${isOutflow ? 'Egress' : 'Deposit'}`,
        alertId: `cf:single:${tx.hash}:${tx.traceId ?? 'normal'}`,
        txHash: tx.hash,
        wallet: direction.wallet,
        walletLink: true,
        body: [
          `Direction: ${direction.emoji} ${direction.label}`,
          `Wallet: \`${shortAddr(direction.wallet)}\``,
          `Amount: *${ethAmount.toFixed(2)} ETH (${fmtUSD(usdValue)})*`,
          ``,
          isOutflow
            ? `ETH transferred from the Chainflip vault`
            : `ETH transferred to the Chainflip vault`,
          ``,
          `🔗 [Chainflip Explorer](https://scan.chainflip.io)`,
        ].join('\n'),
      });
    }



  } catch (err) {
    logger.error('[CF] processTx error', { error: err.message });
    throw err;
  }
}


// ── Poll loop ─────────────────────────────────────────────────

async function poll() {
  if (polling) return;
  polling = true;
  try {
    await skipBacklog();
    const { inflows, outflows } = await fetchVaultTxs();

    // Process inflows (txlist) — ETH sent TO vault
    // Filter: only where vault is the recipient and value > 0
    const newInflows = inflows
      .filter(tx => tx.to?.toLowerCase() === VAULT && Number(tx.value) > 0)
      .sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber));

    // Process outflows (txlistinternal) — ETH sent FROM vault to recipient
    // Filter: only where vault is the sender and value > 0
    const newOutflows = outflows
      .filter(tx => tx.from?.toLowerCase() === VAULT && Number(tx.value) > 0)
      .sort((a, b) => Number(a.blockNumber) - Number(b.blockNumber));

    const rows=[...newInflows,...newOutflows].sort((a,b)=>Number(a.blockNumber)-Number(b.blockNumber)||Number(a.transactionIndex||0)-Number(b.transactionIndex||0));
    for(const tx of rows) {
      if(!Number.isSafeInteger(Number(tx.blockNumber))||!Number.isFinite(Number(tx.timeStamp)))throw Error('Invalid Chainflip record');
      const inflow=tx.to?.toLowerCase()===VAULT;
      if(getKey(`cf:v2:${tx.hash}:${inflow?'in':'out'}:${tx.traceId ?? 'normal'}`)||getKey(`cf:tx:${tx.hash}:${inflow?'in':'out'}`))continue;
      await runEvent(Number(tx.timeStamp)*1000,()=>processTx(tx));
    }
    // Keep the last block open for late indexed internal payouts. Per-transfer
    // deduplication prevents repeated alerts while both endpoints catch up.
    const highest=Math.max(lastSeenBlock,...[...inflows,...outflows].map(tx=>Number(tx.blockNumber)));
    if(Number.isSafeInteger(highest)&&highest>lastSeenBlock){
      await runEvent(Date.now(),()=>setKey('cf:lastBlock',String(highest-1),30*86400));
      lastSeenBlock=highest-1;
    }
  } catch (err) {
    logger.error('[CF] Scan deferred', { error: err.message });
  } finally { polling = false; }
}

// ── Entry point ──────────────────────────────────────────────

function startChainflipMonitor() {
  if (!ETHERSCAN_KEY) {
    logger.warn('[CF] No ETHERSCAN_API_KEY — Chainflip monitor disabled');
    return;
  }

  restoreCursor();

  logger.info(`[CF] Chainflip vault monitor starting — polling every ${POLL_MS / 1000}s`);
  logger.info(`[CF] Vault: ${VAULT} | Min: ${fmtUSD(MIN_USD)}`);

  poll();
  setInterval(poll, POLL_MS);
}

module.exports = { startChainflipMonitor };
