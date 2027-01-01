# 🛡 WhaleSentinel v2

Crypto incident detection system. Focuses on confirmed suspicious patterns — not noise.

## Quieter alert updates

Tornado pool activity alerts initially at three deposits in 15 minutes, then at
10, 20, 30, etc. deposits in 60 minutes. The burst and incident windows are
tracked separately. Pool activity does not establish a common source.

Direct deposits use this same pool-wide Deposit-event rule; there is no separate
per-transaction or per-depositor deposit notification. Direct calls still flag
the sender for existing intelligence rules. Deposits from different senders
count together in the same pool, while the 10 ETH and 100 ETH pools stay separate.
Three 100 ETH deposits followed by one 10 ETH deposit therefore produce one
100 ETH pool burst alert, provided that pool has not already alerted at that
milestone. Legacy queued direct-deposit notifications are discarded on upgrade.
Both Ethereum Tornado pool contracts are excluded from primary and additional
rapid accumulation. Legacy queued accumulation notifications for those pools are
discarded too. Pool burst messages retain the `🟠 HIGH — TC 100 ETH Pool Burst`
and `🟠 HIGH — TC 10 ETH Pool Burst` titles. When Railway supplies
`RAILWAY_GIT_COMMIT_SHA`, startup logs show `[Build] Git commit ...` so the running
release can be compared with GitHub; a push alone does not confirm deployment.

General fan-out, rapid accumulation and exchange accumulation now alert at their
initial threshold, then when either the count reaches 10, 20, 30, etc. or the
rolling USD total reaches twice the total at the last alert. Both triggers on
the same event produce one update; every update establishes a new value baseline.
Value updates still require the initial count threshold to be satisfied.
Counts and values still use each rule's rolling
window. Reaching the same milestone again after a count dips does not repeat an
alert. An hour without qualifying activity resets the milestone sequence.
Fan-out groups by sending wallet; accumulation by receiving wallet; exchange
routes retain their original-source/hot-wallet grouping. Primary and additional
accumulation share milestones. These remain separate Telegram updates, not edits
to an earlier message. THORChain and Hyperunit keep their existing doubling rules.
Exchange milestones persist atomically with their scan state. General EVM and
Tornado windows, milestones and event deduplication are checkpointed atomically
after successful events. Block cursors advance only after a complete block.

## NEAR Intents WBTC outflows

The user-supplied Ethereum hot wallet
`0x2CfF890f0378a11913B6129B2E97417a2c302680` is watched for outgoing canonical
WBTC (`0x2260fac5e5542a773aa44fbcfedf7c193bc2c599`, 8 decimals) worth at least
$100,000 per transaction and recipient. Transfers to different recipients never combine. Multiple
logs in one transaction to the same recipient combine once. Separate transactions
below $100,000 do not combine to qualify. The first qualifying receipt alerts;
subsequent receipts for that wallet update only when its tracked qualifying USD
total doubles since the last alert, or its 15-minute rolling receipt count reaches
3, 10, 20, 30, etc. Both triggers together send one update. Every update resets
the value baseline. Total value accumulates through the active session; it is not
a 15-minute value window. Reached count milestones do not repeat when counts dip.
One hour without a qualifying receipt resets the session, using blockchain event
times. Sub-threshold transfers do not extend it. Counts, totals, milestones and
baselines persist atomically with the scan cursor and survive restart. Alerts show
the latest transaction, tracked total, session start and update reason.
The alert identifies
the recipient and Ethereum transaction; it does not infer a matched NEAR Intents
operation, original depositor, or theft.

Enabled by default with `ALCHEMY_ETH_WSS`; optional
`NEAR_INTENTS_ENABLED=false` disables it and `NEAR_INTENTS_MIN_USD` changes the
threshold. Uses existing WBTC pricing, Ethereum block feed, 12-confirmation
default, and exchange polling/range settings. Requests outgoing WBTC logs only.
State is `near-intents-state.json` on the existing Telegram data volume.
Fresh installs start at the confirmed head; stale cursors skip backlog. The
existing 30-minute freshness limit, durable Telegram delivery, blocked wallets
and persisted dedup apply. No extra API key is needed.

## Restarts and alert freshness

The bot monitors recent activity rather than replaying days of missed transfers.
`ALERT_MAX_AGE_MIN` defaults to `30` (must be a positive number). Chainflip,
THORChain, Hyperunit and exchange monitors suppress events older than this limit.
Time-based scanners clamp old saved positions to this recent window; an Ethereum
exchange scanner with a stale saved block resumes after the latest confirmed block.
Chainflip resolves a recent block before scanning, including on a fresh deployment.

Telegram drops expired queued messages before delivery, including after a restart
or rate-limit delay. New monitored alerts carry the original event time; legacy
Telegram entries expire using their saved enqueue time. Legacy Chainflip, THORChain,
Hyperunit and exchange alerts without an event timestamp are discarded from both
monitor and Telegram queues because their freshness cannot be verified.
Wallet blocks and deduplication records are preserved. No Railway state-file deletion
is required. Alerts with event timestamps display event time separately from send time.

## Modules

Wallet-resuming (dormancy) alerts are disabled. Pending alerts are discarded on startup.

Chainflip vault alerts describe ETH inflows/outflows only. They do not infer the
other swap asset or claim a completed BTC conversion from a vault transfer alone.

Ethereum accumulation and fan-out alerts skip EOAs with recorded activity more
than 365 days before the event. This includes delegated EOAs, additional
thresholds, escalations, NEAR stablecoin patterns and Ethereum exchange alerts.
The check uses the alert wallet and its earliest incoming or outgoing Alchemy
transfer, including tokens and internal transfers. Contracts bypass the age
limit. Unavailable history retries until the normal alert expiry.

Native ETH transfers that emit the Beacon Deposit Contract's DepositEvent
are excluded from accumulation and fan-out windows, including batch staking
through intermediaries. Other transfers by the same wallets remain eligible.

### 1. Tornado Cash Monitor
Direct Deposit event listener on Ethereum mainnet.

| Alert | Trigger |
|---|---|
| 🟠 HIGH — Burst | 3+ deposits to same pool in 15 min |
| 🚨 CRITICAL — Incident | 10+ deposits to same pool in 60 min |
| 🚨 CRITICAL — Escalation | 20, 30, 40, etc. deposits |
| 🚨 CRITICAL — Coordinated | Volume spike across multiple depositors |

Pools watched:
- `0xA160cdAB225685dA1d56aa342Ad8841c3b53f291` — 100 ETH pool
- `0x910cbd523d972eb0a6f4cae4618ad62622b39dbf` — 10 ETH pool

### 2. THORChain Monitor
Midgard polling every 60 seconds, with persistent progress, pagination and pending-swap retries. Enabled by default; see [THORCHAIN.md](THORCHAIN.md) for settings.

| Alert | Trigger |
|---|---|
| Large Swap | Ethereum ETH/WETH/USDT/USDC/DAI ↔ native BTC, ≥ $500K |
| Burst | 3+ qualifying swaps, same Ethereum wallet and direction, in 30 min |

### 3. EVM Monitor
Pending transaction stream on ETH, Base, Arbitrum.

| Alert | Trigger |
|---|---|
| TC deposit intelligence | Flags the sender; deposit notifications use the pool monitor above |
| 🟠 HIGH — Structuring | 5+ txns just under $1M in 10 min |
| 🚨 CRITICAL — Bridge Exit | Flagged wallet bridges to L2 |

### 4. Flagged Wallet Intelligence
- Any TC deposit → wallet flagged 48hrs
- Hop tracking: recipient of flagged wallet → flagged 24hrs
- Persists across restarts (saved to `data/flagged.json`)

## Setup

```bash
# 1. Install
npm install

# 2. Configure
cp .env.example .env
# Fill in your Alchemy WSS URLs, Telegram token, chat ID

# 3. Run locally
npm run dev

# 4. Deploy to Railway
# Push to GitHub → Railway → New Project → Deploy from GitHub
# Add all .env vars in Railway Variables tab
```

## Project structure

```
src/
  index.js                 # entry point
  monitors/
    tornado.js             # TC pool event listener
    thorchain.js           # Midgard poller
    evm.js                 # EVM pending tx stream
  intelligence/
    flagged.js             # wallet registry (persists to disk)
  alerts/
    telegram.js            # message builder + sender
  utils/
    prices.js              # CoinGecko price cache
    store.js               # persistent event-time sliding windows
    logger.js              # file + console logging
data/
  flagged.json             # persisted flagged wallets (auto-created)
logs/
  sentinel_YYYY-MM-DD.log  # daily log files
```
# Telegram controls and additional accumulation

The ChangeNOW/FixedFloat wallet watchlist supports USDC/USDT/DAI on Ethereum and USDT/TRX on TRON. One-hop tracing groups fresh deposit-address forwards by their original funding wallet. Native ETH is excluded from this exchange watcher. See [EXCHANGE-WATCH.md](EXCHANGE-WATCH.md) for the >=$50k x 3 / 15-minute rule, evidence requirements, provider costs and TronGrid setup.

The original bot now includes persistent `/block`, `/unblock`, `/mute`, reply-to-alert controls, and Telegram delivery retries. A separate >$50k × 5 / 30-minute accumulation rule runs alongside the existing rule. See [TELEGRAM-CONTROLS.md](TELEGRAM-CONTROLS.md) for deployment variables, volume requirements, and exact behavior.

### NEAR stablecoin patterns

USDC, USDT and DAI on Ethereum now have two NEAR-only rules, separate from the
existing WBTC outflow rule:

- Rapid accumulation: one receiver gets 3 transactions from the watched NEAR hot
  wallet, each worth at least $100,000, within 15 minutes. Multiple logs/assets
  in the same transaction to that receiver count once; supported stablecoins
  share the receiver's counter. Uses `ACCUM_MIN_USD`, `ACCUM_COUNT`, `ACCUM_WIN_MIN`.
- Distribution: one original funder sends through 3 distinct deposit addresses
  whose stablecoins are verified to sweep to the watched NEAR hot wallet. Each
  qualifying sweep must be worth more than $20,000. The 15-minute window uses
  original funding times, not sweep times. Uses `NEAR_INTENTS_FANOUT_MIN_USD`,
  `FANOUT_MIN_LEGS`, `FANOUT_WIN_MIN`. For multiple funding transactions to one
  deposit address, the latest funding time is used and that address counts once.

Updates occur at count milestones 3, 10, 20, 30, etc. or when the rolling-window
value doubles since the last alert, resetting after an hour of qualifying-event
inactivity. No first-transfer stablecoin alert is added. Rapid and fan-out remain
separate. Known noisy receivers/sources and Telegram-blocked wallets are excluded.

Only canonical token contracts and positive transfers count. Attribution requires
complete bounded same-token history (at most 101 returned records per direction),
one funder, sufficient funding, and funding strictly before the sweep block, within
48 hours. Ambiguous/mixed-funder or truncated histories are not attributed. Failed
history requests retain the cursor for retry. This deliberately may miss routes
with dust contamination or complicated funding. No NEAR operation ID is inferred.

The new `near-stable-state.json` persists windows, milestones, deduplication and
queued alerts. The separate feed uses the existing confirmed Ethereum blocks,
provider fallback, polling interval and freshness policy. It queries token logs
only to/from the hot wallet, plus bounded Transfers API lookups for qualifying
incoming sweeps. These requests add CU usage; no paid tracing API is used. Existing
WBTC behavior is unchanged. Old transfers are not replayed into Telegram on deploy.

`test/fixtures/near-dai.json` records public funding/sweep data for the reported
DAI wallet. The replay assumes DAI=$1 (not a verified historical production quote)
and produces one $250,000 fan-out at the third sweep on November 23, 2026,
06:50:11 UTC, before live confirmation/polling delay. Refresh with
`node scripts/capture-near-dai.js`.


## Monitor recovery and transaction validity

Chainflip vault alerts are owned by the dedicated Etherscan poller; the duplicate
EVM alert path and its queued messages are removed. Both explorer streams are
fully paginated before processing. The recent freshness window is rescanned to
catch late indexing. Internal payouts use hash + trace ID, with separate direction
counters. Existing thresholds, single/burst rules and message bodies are retained.

General EVM pattern candidates require a successful, matching transaction receipt.
Missing receipts/prices retain the block for retry; failed transactions do not
count. Receipts are fetched only for threshold candidates or watched Tornado
activity. Primary/fallback RPC calls verify the correct chain, including Base/ARB.

EVM and Tornado pool deposit feeds recover from persisted block cursors in ordered
batches. Windows use original block timestamps. Each successfully processed event
checkpoints its windows/deduplication; a later event failure cannot erase it. The
block cursor advances only after all events succeed. Missing logs/blocks retain
progress. Recovery is bounded by ALERT_MAX_AGE_MIN (30 minutes by default), not an
unlimited historical replay. A new installation without a cursor starts at the
head. The first upgrade cannot restore windows that older versions never saved.

Persistence requires the mounted /data directory (or explicit STORE_PATH). Legacy
flat store.json files remain readable; malformed persisted state fails at startup
rather than silently resetting. Atomic writes replace the old direct overwrite.
A detected block-hash/ancestry mismatch pauses that scanner for inspection.

Tornado pool recovery queries logs in bounded ranges, wakes on live deposit logs,
and polls every minute as a fallback. EVM recovery also retries every 15 seconds.
Receipt verification/recovery add provider requests; no internal tracing is added.
Tornado withdrawal → contract deployment monitoring is retired. Its withdrawal
watcher, EVM deployment/hop/token hooks, deployment-only Base/Arbitrum
connections, and queued deployment alerts are disabled. Tornado pool deposit
alerts remain active.

Tornado 100 ETH withdrawal → Hyperunit correlation is retired: its runtime
verification requests are disabled regardless of legacy TC_HYPERUNIT_* settings.
Pending correlation work and queued correlation alerts are cleared on startup.
Normal Hyperunit deposit/history/accumulation monitoring remains enabled.

Hyperunit single-deposit alerts require more than $100,000.
`HYPERUNIT_MIN_DEPOSIT_USD` can raise this minimum; older lower settings are clamped to $100,000.
The separate accumulation rule remains 3 deposits totaling at least $100,000 in 15 minutes.

Recovery RPC efficiency: Ethereum uses WebSocket head numbers during live operation.
The 15-second watchdog only polls the head after 60 seconds without a live head.
Tornado reuses recently downloaded Ethereum blocks (up to 120 seconds) and a
fresh shared head, falling back to RPC when unavailable. It retains its minute
log scan and live deposit wakeups. Persisted checkpoints are verified on restart;
subsequent blocks must link to the last successful checkpoint. Receipt validation,
freshness limits, alert rules and Telegram formatting are unchanged.
