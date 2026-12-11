// Short-lived blocks shared by Ethereum and Tornado recovery. Never used for
// explicit checkpoint verification; ancestry and log hashes remain checked.
const blocks=new Map();
let latest=null;
function put(block){
 const number=Number(BigInt(block.number));
 blocks.set(number,{block,at:Date.now()});
 latest={number:block.number,at:Date.now()};
 for(const [n,row]of blocks)if(Date.now()-row.at>120000||n<number-80)blocks.delete(n);
}
function get(number,full){const row=blocks.get(number);return row&&Date.now()-row.at<120000&&(!full||Array.isArray(row.block.transactions))?row.block:null;}
function head(){return latest&&Date.now()-latest.at<30000?{number:latest.number}:undefined;}
module.exports={put,get,head};
