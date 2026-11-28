// Counts already-downloaded native ETH transfers. No RPC calls or token feed.
function extraAccumulation({ windowAdd, windowGet, getKey, setKey, sendAlert, fmtUSD, shortAddr,
  min = 50000, count = 5, minutes = 30, primaryMinutes = 15, now = Date.now }) {
  for (const value of [min, count, minutes, primaryMinutes]) if (!Number.isFinite(value) || value <= 0) throw Error('Invalid accumulation setting');
  if (!Number.isInteger(count)) throw Error('Accumulation count must be an integer');
  const notifyProgress = require('../utils/alertProgress').makeProgress({ getKey, setKey, now });
  return (tx, usd, chain, primaryTriggered = false) => {
    if (!tx.to) return;
    const wallet = tx.to.toLowerCase(), primary = `accum:primary-active:${chain}:${wallet}`;
    if (primaryTriggered) setKey(primary, '1', primaryMinutes * 60);
    if (!(usd > min)) return; // User requested strictly greater than $50,000.
    const key = `accum:additional:${chain}:${wallet}`;
    const n = windowAdd(key, usd, minutes * 60);
    const total = windowGet(key, minutes * 60).reduce((sum, v) => sum + Number(v), 0);
    const notify = notifyProgress(`accum:${chain}:${wallet}`, n, count, total);
    if (primaryTriggered || !notify) return; // Coalesce even when the wider window also doubles on this transaction.
    sendAlert({ eventAt:now(), chain, wallet, walletLink: true, txHash: tx.hash,
      alertId: `evm:accum:additional:${chain}:${wallet}:${n}:${tx.hash}`,
      title: n === count ? '🟠 Additional Fund Accumulation' : '🟠 Additional Accumulation Escalating',
      body: [`Receiving wallet: \`${shortAddr(wallet)}\``, `${n} incoming transfers in ${minutes} minutes`,
        `Each: > ${fmtUSD(min)}`, `Total received: ${fmtUSD(total)}`, 'Review the source and onward movement; this pattern alone does not prove theft.'].join('\n') });
  };
}
module.exports = { extraAccumulation };
