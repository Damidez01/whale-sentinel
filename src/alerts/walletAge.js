const YEAR = 365 * 86400000;
const patterns = /^(evm:(accum|fanout):|near-stable:|exchange:ETH:)/;

function ageFilter(rpc, firstActivity) {
  const cache = new Map();
  return async (alert, now) => {
    if (alert.chain !== 'ETH' || !patterns.test(alert.alertId)) return false;
    const wallet = alert.wallet?.toLowerCase();
    if (!/^0x[0-9a-f]{40}$/.test(wallet)) throw Error('Missing pattern wallet');
    const code = await rpc('eth_getCode', [wallet, 'latest']);
    if (!/^0x([0-9a-f]{2})*$/i.test(code)) throw Error('Invalid account code');
    // EIP-7702 delegation designators still belong to externally owned accounts.
    if (code !== '0x' && !/^0xef0100[0-9a-f]{40}$/i.test(code)) return false;
    let first = cache.get(wallet);
    if (!first) {
      first = await firstActivity(wallet);
      if (!Number.isFinite(first) || first <= 0 || first > now) throw Error('Invalid wallet history');
      if (cache.size >= 4096) cache.delete(cache.keys().next().value);
      cache.set(wallet, first);
    }
    return first < (alert.eventAt ?? now) - YEAR;
  };
}

async function earliestTransfer(rpc, wallet) {
  let first = Infinity;
  for (const field of ['fromAddress','toAddress']) {
    const data = await rpc('alchemy_getAssetTransfers', [{
      [field]: wallet, fromBlock:'0x0', toBlock:'latest', order:'asc',
      category:['external','internal','erc20','erc721','erc1155'],
      excludeZeroValue:false, withMetadata:true, maxCount:'0x1'
    }]);
    if (!Array.isArray(data?.transfers)) throw Error('Incomplete wallet history');
    if (data.transfers.length) first = Math.min(first, Date.parse(data.transfers[0].metadata?.blockTimestamp));
  }
  return first;
}

let filter;
async function suppressOldWallet(alert, now) {
  if (alert.chain !== 'ETH' || !patterns.test(alert.alertId)) return false;
  if (!filter) {
    const {makeRpc} = require('../monitors/exchangeMonitor');
    const urls = [process.env.ALCHEMY_ETH_WSS, process.env.ALCHEMY_ETH_FALLBACK];
    const codeRpc = makeRpc(urls), historyRpc = makeRpc(urls);
    filter = ageFilter(codeRpc, wallet => earliestTransfer(historyRpc, wallet));
  }
  return filter(alert, now);
}
module.exports = { ageFilter, earliestTransfer, suppressOldWallet };
