const { test } = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const vm = require('vm');
const { DurableState, Delivery } = require('../src/alerts/durable');
const { commandHandler } = require('../src/alerts/commands');
const { extraAccumulation } = require('../src/monitors/accumulationExtra');
const A = '0x' + '1'.repeat(40), B = '0x' + '2'.repeat(40);
function state(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'chainhound-test-'));
  t.after(() => { for (const file of fs.readdirSync(dir)) fs.unlinkSync(path.join(dir, file)); fs.rmdirSync(dir); });
  return new DurableState(path.join(dir, 'telegram.json'));
}
function message(text, id = 1) { return { text, message_id: id, from: { id: 123 }, chat: { id: 123, type: 'private' } }; }

test('blocking any counted exchange participant removes queued summaries even when another wallet is highlighted', async t => {
  const s=state(t), sent=[];
  const d=new Delivery(s,{send:async a=>{sent.push(a);},render:a=>a.body});
  d.enqueue({alertId:'exchange:ETH:hot:out:1',wallet:B,countedWallets:[A,B],body:'summary'});
  commandHandler(s,{chatId:'123'})(message('/block '+A));
  assert.equal(s.data.queue.length,0);
  assert.equal(d.enqueue({alertId:'exchange:ETH:hot:in:2',wallet:B,countedWallets:[A,B],body:'summary'}),false);
  assert.equal(d.enqueue({alertId:'exchange:legacy',wallet:B,body:`[wallet](https://arkm.com/explorer/address/${A})`}),false);
  await d.tick();assert.equal(sent.length,0);
});
test('private owner blocks persist across restart and unauthorized users cannot change exclusions', t => {
  const s = state(t), handle = commandHandler(s, { chatId: '123' });
  assert.equal(handle({ ...message(`/block ${A}`), from: { id: 999 } }), null);
  assert.equal(handle({ ...message(`/block ${A}`), chat: { id: 999, type: 'private' } }), null);
  assert.equal(s.isBlocked(A), false);
  assert.match(handle(message(`/block ${A} exchange wallet`)), /Saved/);
  const restarted = new DurableState(s.file); assert.equal(restarted.isBlocked(A), true);
  assert.match(handle(message('/blocked', 2)), /exchange wallet/);
  assert.match(handle(message(`/unblock ${A}`, 3)), /Removed/); assert.equal(s.isBlocked(A), false);
});
test('group commands fail closed without an explicit authorized user', t => {
  const s = state(t), msg = { ...message(`/block ${A}`), chat: { id: -123, type: 'supergroup' } };
  assert.equal(commandHandler(s, { chatId: '-123' })(msg), null);
  assert.match(commandHandler(s, { chatId: '-123', adminIds: ['123'] })(msg), /Saved/);
});
test('an invalid explicit address cannot accidentally block the replied wallet',t=>{
  const s=state(t);s.update(d=>{d.messages[50]=A;});
  const handle=commandHandler(s,{chatId:'123'});
  for(const address of ['0Xbad','T'+'0'.repeat(33)]) {
    assert.match(handle({...message('/block '+address),reply_to_message:{message_id:50}}),/Invalid wallet/);
    assert.equal(s.isBlocked(A),false);
  }
  assert.match(handle({...message('/block Too noisy',2),reply_to_message:{message_id:50}}),/Blocked/);
});
test('reply blocks use saved alert metadata; mute expires and replay does not extend it', t => {
  const s = state(t); let now = 100000;
  s.update(d => { d.messages[50] = A; });
  const handle = commandHandler(s, { chatId: '123', now: () => now });
  const msg = { ...message('/mute 1h'), reply_to_message: { message_id: 50 } };
  assert.match(handle(msg), /Muted/); assert.equal(s.isBlocked(A, now), true);
  now += 3600001; assert.equal(s.isBlocked(A, now), false);
  assert.match(handle(msg), /already applied/); assert.equal(s.isBlocked(A, now), false);
  assert.match(handle({ ...message('/block', 2), reply_to_message: { message_id: 999, text: A } }), /Supply a valid/);
});
test('failed alert remains durable, honors Telegram retry_after, and records dedup only on success', async t => {
  const s = state(t); let now = 1000, calls = 0;
  const d = new Delivery(s, { now: () => now, render: a => a.body, send: async () => {
    calls++; if (calls === 1) throw { response: { body: { error_code: 429, parameters: { retry_after: 20 } } } };
    return { message_id: 55 };
  } });
  d.enqueue({ alertId: 'a', wallet: A, body: 'Alert' }); await d.tick();
  assert.equal(s.data.queue.length, 1); assert.equal(s.data.sent.a, undefined);
  const restarted = new DurableState(s.file);
  assert.equal(restarted.data.queue[0].nextAttempt, 21000);
  const resumed = new Delivery(restarted, { now: () => now, render: a => a.body, send: async () => { calls++; return { message_id: 55 }; } });
  now = 20000; await resumed.tick(); assert.equal(calls, 1);
  now = 21000; await resumed.tick(); assert.equal(calls, 2); assert.equal(restarted.data.queue.length, 0);
  assert.equal(restarted.data.messages[55], A); assert.equal(resumed.enqueue({ alertId: 'a' }), false);
});
test('blocking removes queued wallet alerts but preserves another watched wallet sending to it', t => {
  const s = state(t), d = new Delivery(s, { send: async () => {}, render: () => '' });
  d.enqueue({ alertId: 'own', wallet: A }); d.enqueue({ alertId: 'other', wallet: B, destination: A });
  commandHandler(s, { chatId: '123' })(message(`/block ${A}`));
  assert.deepEqual(s.data.queue.map(x => x.id), ['other']);
  assert.equal(d.enqueue({ wallet: A }), false);
});
test('a failing alert does not hold up other alerts and bad Markdown retries as plain text', async t => {
  const s = state(t); let now = 1000; const sent = [];
  const d = new Delivery(s, { now: () => now, rateMs: 0, render: a => a.body, send: async (text, a, plain) => {
    if (text === 'bad' && !plain) throw { response: { body: { error_code: 400, description: "can't parse entities" } } };
    sent.push(text);
  } });
  d.enqueue({ alertId: 'a', body: 'bad' }); d.enqueue({ alertId: 'b', body: 'good' });
  await d.tick(); await d.tick(); assert.deepEqual(sent, ['good']);
  now += 3000; await d.tick(); assert.deepEqual(sent, ['good', 'bad']);
});
test('corrupt persisted state fails instead of erasing exclusions and pending alerts', t => {
  const s = state(t); fs.writeFileSync(s.file, '{broken'); assert.throws(() => new DurableState(s.file));
});
function engine() {
  let now = 10000000; const windows = new Map(), kv = new Map(), alerts = [], flagged = [];
  const store = {
    eventNow:()=>now,
    windowGet: (k, seconds) => (windows.get(k) || []).filter(x => now - x.at < seconds * 1000).map(x => x.value),
    windowAdd(k, value, seconds) { const rows = (windows.get(k) || []).filter(x => now - x.at < seconds * 1000); rows.push({ value, at: now }); windows.set(k, rows); return rows.length; },
    getKey: k => kv.get(k)?.until > now ? kv.get(k).value : null,
    setKey: (k, value, ttl) => kv.set(k, { value, until: now + ttl * 1000 }),
  };
  const sandbox = { module: { exports: {} }, process: { env: {} }, console, setInterval: () => {},
    require: name => {
      if (name === '../utils/store') return store;
      if (name === '../utils/alertProgress') return require('../src/utils/alertProgress');
      if (name === '../alerts/telegram') return { sendAlert: a => alerts.push(a), isBlocked: a => a === 'blocked' };
      if (name === './accumulationExtra') return { extraAccumulation };
      if (name === './exchangeWatchlist') return require('../src/monitors/exchangeWatchlist');
      if (name === '../intelligence/flagged') return { shortAddr: a => a, flag: (...args) => flagged.push(args) };
      if (name === '../utils/prices') return { fmtUSD: n => '$' + n };
      return {};
    } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/monitors/evm.js'), 'utf8') + '\nmodule.exports.check = checkAccumulationRules; module.exports.fanout=checkFanOut; module.exports.direct=checkDirectTCDeposit;', sandbox);
  return { alerts, flagged, direct:sandbox.module.exports.direct, check: sandbox.module.exports.check, fanout:sandbox.module.exports.fanout, advance: ms => { now += ms; } };
}
test('direct calls to both Tornado pools flag depositors without duplicate notifications',async()=>{
  const e=engine(), pools=['0xa160cdab225685da1d56aa342ad8841c3b53f291','0x910cbd523d972eb0a6f4cae4618ad62622b39dbf'];
  for(const [p,to] of pools.entries()) for(let i=1;i<=4;i++)
    await e.direct({from:A,to,hash:'direct'+p+i,value:(BigInt(p?10:100)*10n**18n).toString()},200000,'ETH');
  assert.equal(e.alerts.length,0); assert.equal(e.flagged.length,8);
  await e.direct({from:A,to:pools[0],hash:'other-chain',value:'1'},200000,'BASE');
  await e.direct({from:'blocked',to:pools[0],hash:'blocked',value:'1'},200000,'ETH');
  assert.equal(e.alerts.length,0); assert.equal(e.flagged.length,8);
});
test('neither rapid nor additional accumulation counts Ethereum Tornado pools',async()=>{
  const e=engine();
  for(const to of ['0xA160cdAB225685dA1d56aa342Ad8841c3b53f291','0x910cbd523d972eb0a6f4cae4618ad62622b39dbf'])
    for(let i=0;i<30;i++)await e.check({to,hash:to+i},i%2?60000:300000,'ETH');
  assert.equal(e.alerts.length,0);
  for(let i=0;i<3;i++)await e.check({to:A,hash:'ordinary'+i},100000,'ETH');
  assert.equal(e.alerts.length,1);
});
test('fan-out updates on value doubling and next count milestone',()=>{
  const e=engine();
  for(let i=1;i<=15;i++)e.fanout({from:A,to:'0x'+i.toString(16).padStart(40,'0'),hash:'fan'+i},20000,'ETH');
  assert.equal(e.alerts.length,3);
  assert.match(e.alerts[0].body,/3 unique destinations/);assert.match(e.alerts[1].body,/6 unique destinations/);
  assert.match(e.alerts[2].body,/10 unique destinations/);
});
test('primary accumulation alerts at three and ten without duplicate additional alerts', async () => {
  const e = engine();
  for (let i = 0; i < 10; i++) await e.check({ to: A, hash: 't' + i }, 100000, 'ETH');
  assert.equal(e.alerts.length, 3); assert.ok(e.alerts[0].title.includes('Rapid Fund'));
  assert.ok(e.alerts.slice(1).every(a => a.title.includes('Escalating')));
  assert.ok(e.alerts.every(a => !a.alertId.includes('additional')));
});
test('a large fourth accumulation transfer updates immediately; repeated fan-out recipient can double value',async()=>{
  const e=engine();
  for(let i=0;i<3;i++)await e.check({to:A,hash:'small'+i},100000,'ETH');
  await e.check({to:A,hash:'large'},700000,'ETH');
  assert.equal(e.alerts.length,2);assert.match(e.alerts[1].body,/1000000/);
  const f=engine();
  for(let i=1;i<=3;i++)f.fanout({from:A,to:'0x'+i.toString(16).padStart(40,'0'),hash:'small'+i},20000,'ETH');
  f.fanout({from:A,to:'0x'+(1).toString(16).padStart(40,'0'),hash:'large'},60000,'ETH');
  assert.equal(f.alerts.length,2);
  assert.notEqual(f.alerts[0].alertId,f.alerts[1].alertId);
});
test('additional >50k x 5 rule is strict, recipient-specific and quiet at seven', async () => {
  const e = engine();
  for (let i = 0; i < 5; i++) await e.check({ to: A, hash: 'eq' + i }, 50000, 'ETH');
  assert.equal(e.alerts.length, 0);
  for (let i = 0; i < 7; i++) await e.check({ to: A, hash: 'gt' + i }, 50001, 'ETH');
  assert.equal(e.alerts.length, 1); assert.ok(e.alerts.every(a => a.alertId.includes('additional')));
  await e.check({ to: B, hash: 'other' }, 60000, 'ETH'); assert.equal(e.alerts.length, 1);
});
test('primary and wider additional-window doubling on the same transaction send only one update',async()=>{
  const e=engine();
  for(let i=0;i<4;i++)await e.check({to:A,hash:'prior'+i},90000,'ETH');
  for(let i=0;i<3;i++)await e.check({to:A,hash:'primary'+i},100000,'ETH');
  // Additional rule first alerts at five; neither subsequent primary threshold
  // nor a larger overlapping sum should duplicate that incident.
  assert.equal(e.alerts.length,1);
  await e.check({to:A,hash:'big'},1000000,'ETH');
  assert.equal(e.alerts.length,2);
});
test('additional rule respects 30-minute expiry and built-in exchange exclusions', async () => {
  const e = engine();
  for (let i = 0; i < 4; i++) await e.check({ to: A, hash: 'a' + i }, 60000, 'ETH');
  e.advance(30 * 60000); await e.check({ to: A, hash: 'late' }, 60000, 'ETH'); assert.equal(e.alerts.length, 0);
  for (let i = 0; i < 7; i++) await e.check({ to: '0x28c6c06298d514db089934071355e5743bf21d60', hash: 'b' + i }, 60000, 'ETH');
  assert.equal(e.alerts.length, 0);
});
test('Telegram integration delivers buttons and only the owner can use callbacks or reply commands', async t => {
  const s = state(t), sent = [], handlers = {}, acknowledgements = [];
  const telegramState = new DurableState(path.join(path.dirname(s.file), 'telegram-state.json'));
  telegramState.update(data => { data.queue.push({ id: 'retired', alert: { alertId: 'evm:dormant:old', eventAt: Date.now() } }); });
  let tick, client;
  class Bot {
    constructor(token, options) { this.options = options; client = this; }
    on(event, fn) { handlers[event] = fn; }
    async startPolling() {}
    async sendMessage(chat, text, options) { sent.push({ chat, text, options }); return { message_id: sent.length }; }
    async answerCallbackQuery(id, options) { acknowledgements.push(options.text); }
  }
  const sandbox = { module: { exports: {} }, process: { env: { TELEGRAM_CHAT_ID: '123', TELEGRAM_DATA_DIR: path.dirname(s.file) } },
    setInterval: fn => { tick = fn; return 1; }, require: name => {
      if (name === 'node-telegram-bot-api') return Bot;
      if (name === 'path') return path;
      if (name === './durable') return { DurableState, Delivery };
      if (name === './walletAge') return require('../src/alerts/walletAge');
      if (name === './commands') return { commandHandler };
      if (name === '../utils/addresses') return require('../src/utils/addresses');
      return { warn() {}, error() {}, info() {} };
    } };
  vm.runInNewContext(fs.readFileSync(path.join(__dirname, '../src/alerts/telegram.js'), 'utf8') + '\nmodule.exports.buildMessage = buildMessage;', sandbox);
  const api = sandbox.module.exports;
  assert.equal(new DurableState(telegramState.file).data.queue.length, 0, 'queued wallet-resuming alert removed on startup');
  const unitText = api.buildMessage({chain:'UNIT',wallet:A,walletLink:true,txHash:'unit-tx',title:'Unit deposit',body:'Deposit'});
  assert.ok(unitText.includes(`[View on Explorer](https://explorer.hyperunit.xyz/addresses/${A})`));
  assert.ok(unitText.includes(`[Account on Hypurrscan](https://hypurrscan.io/address/${A})`));
  const thorText = api.buildMessage({chain:'THOR',walletChain:'ETH',wallet:A,walletLink:true,txHash:'thor-tx',title:'THOR swap',body:'Swap'});
  assert.ok(thorText.includes('[View on Explorer](https://thorchain.net/tx/thor-tx)'));
  assert.ok(thorText.includes(`[Wallet on Etherscan](https://etherscan.io/address/${A})`));
  api.startTelegram();
  assert.deepEqual(Array.from(client.options.polling.params.allowed_updates), ['message', 'callback_query']);
  api.sendAlert({ alertId: 'test', wallet: A, explorerWallet: A, walletLink: true, txHash: 'trigger-tx', title: 'Test', body: 'Body', chain: 'ETH' });
  await tick();
  assert.ok(sent[0].text.includes('[View on Explorer](https://etherscan.io/tx/trigger-tx)'));
  assert.ok(sent[0].text.includes(`[Wallet on Etherscan](https://etherscan.io/address/${A})`));
  assert.equal(sent[0].options.reply_markup.inline_keyboard[0][0].callback_data, 'block:'+A);
  handlers.callback_query({ id: 'evil', data: 'block-wallet', from: { id: 999 }, message: { message_id: 1, chat: { id: 123, type: 'private' } } });
  assert.equal(api.isBlocked(A), false);
  handlers.callback_query({ id: 'owner', data: 'block-wallet', from: { id: 123 }, message: { message_id: 1, chat: { id: 123, type: 'private' } } });
  assert.equal(api.isBlocked(A), true);
  handlers.message({ ...message('/unblock', 22), reply_to_message: { message_id: 1 } });
  assert.equal(api.isBlocked(A), false);
  assert.equal(acknowledgements[0], 'Not authorized');
  assert.equal(acknowledgements[1], 'Wallet blocked and saved');
  handlers.callback_query({id:'missing',data:'block-wallet',from:{id:123},message:{message_id:99999,chat:{id:123,type:'private'}}});
  assert.match(acknowledgements.at(-1),/could not be resolved/);
  handlers.callback_query({id:'new-button',data:'block:'+A,from:{id:123},message:{message_id:99999,chat:{id:123,type:'private'}}});
  assert.equal(api.isBlocked(A),true);
  assert.equal(acknowledgements.at(-1),'Wallet blocked and saved');
  assert.equal(new DurableState(path.join(path.dirname(s.file),'telegram-state.json')).isBlocked(A),true);
  handlers.callback_query({id:'evil-new',data:'block:'+B,from:{id:999},message:{message_id:99999,chat:{id:123,type:'private'}}});
  assert.equal(api.isBlocked(B),false);
});
