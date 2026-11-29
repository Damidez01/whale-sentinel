const {test}=require('node:test');
const assert=require('node:assert/strict');
const {scanFailure}=require('../src/utils/scanFailure');
test('scanner diagnostics distinguish reorg, receipts, provider quota and persistence failures',()=>{
 assert.equal(scanFailure(Error('Saved block changed; recovery paused')),'Saved block changed; recovery paused');
 assert.equal(scanFailure(Error('Transaction receipt unavailable or mismatched')),'Transaction receipt unavailable or mismatched');
 assert.match(scanFailure(Error('Exchange Ethereum RPC unavailable; provider 1 eth_blockNumber: HTTP 429 (quota/rate limit); provider 2 eth_chainId: RPC -32000 (authentication rejected)')),/quota\/rate limit/);
 assert.equal(scanFailure({code:'ENOSPC',message:'secret path'}),'State persistence failed (ENOSPC)');
});
test('unknown and malicious provider errors cannot expose credentials',()=>{
 for(const message of ['https://host/SECRET','Exchange Ethereum RPC unavailable; provider 1 eth_blockNumber: https://host/SECRET'])assert.doesNotMatch(scanFailure(Error(message)),/SECRET|https/);
 assert.match(scanFailure(new ReferenceError('SECRET')),/ReferenceError/);
});
