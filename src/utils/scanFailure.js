// Only expose errors generated locally with known safe wording. Provider messages
// and URLs can contain API keys and must never be copied directly into logs.
function scanFailure(err) {
 const message=String(err?.message||'');
 const local=[ 'Saved block changed; recovery paused','Provider head behind saved cursor','Block ancestry mismatch','Block unavailable',
 'ETH price unavailable','Transaction receipt unavailable or mismatched','Tornado logs unavailable','Tornado log mismatch' ];
 if(local.includes(message))return message;
 if(message.startsWith('Exchange Ethereum RPC unavailable; ')) {
   const details=message.slice('Exchange Ethereum RPC unavailable; '.length);
   const safe=/^(?:provider \d+ [a-zA-Z_]+: (?:HTTP \d+ \([a-z /]+\)|RPC -?\d+ \([a-z /]+\)|Wrong Ethereum chain|RPC data not yet available|Invalid RPC response|connection\/timeout failure)(?:; )?)+$/;
   if(safe.test(details))return 'RPC unavailable; '+details;
   if(details==='no providers configured')return details;
 }
 if(['EACCES','EPERM','ENOSPC','EROFS','EIO'].includes(err?.code))return 'State persistence failed ('+err.code+')';
 return 'Unexpected scanner error ('+(['TypeError','ReferenceError','SyntaxError','RangeError'].includes(err?.name)?err.name:'Error')+')';
}
module.exports={scanFailure};
