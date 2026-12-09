// Verify only public transactions and receipts. Run without arguments to check the bundled trial.
const fs=require('node:fs');
const path=require('node:path');
const {createHash}=require('node:crypto');
const {execFileSync}=require('node:child_process');
const assert=require('node:assert/strict');
const deps=require('node:module').createRequire(path.resolve(__dirname,'../package.json'));
const {hash,decode,encode,Encoding,buildTxHash,buildContractIdByContractTx,unpackTx,Tag}=deps('@aeternity/aepp-sdk');
const rlp=deps('rlp');
const {AciContractCallEncoder}=deps('@aeternity/aepp-calldata');
const abi=new AciContractCallEncoder(require('./LmsSpendGA2.aci.json'));
const names=['attach','epoch-zero-approve','epoch-zero-meta','rotate','succession','approve','meta'];
const read=(dir,name)=>JSON.parse(fs.readFileSync(path.join(dir,name+'.json'),'utf8').replace(/^\uFEFF/,''));
const args=(name,raw)=>abi.decodeCall('LmsSpendGA',name,raw).args;
const num=(n,size=8)=>Buffer.from(BigInt(n).toString(16).padStart(size*2,'0'),'hex');
const sha=(...values)=>createHash('sha256').update(Buffer.concat(values)).digest();
const evidencePath=path.join(__dirname,'v2-testnet-evidence.json');

function collect(dir) {
  const rows={};
  for(const name of names) {
    const {transaction,info}=read(dir,name+'-receipt');
    const call=info.call_info??info.ga_info;
    rows[name]={hash:transaction.hash,height:transaction.block_height,block:transaction.block_hash,
      raw:transaction.encoded_tx,result:call.return_type,gas:call.gas_used,inner:call.inner_object?.tx_info};
  }
  const before=read(dir,'recipient-before'),after=read(dir,'recipient-after');
  assert.equal(before.id,after.id);
  return {network:'ae_uat',rows,recipient:after.id,beforeLast:String(before.balance),afterLast:String(after.balance),
    ordinarySlotsBeforeSuccession:read(dir,'exhausted').remaining};
}
const checkChain=process.argv[2]==='--check-chain';
const evidence=process.argv[2] && !checkChain?collect(process.argv[2]):JSON.parse(fs.readFileSync(evidencePath));
let confirmed;
if(checkChain) {
  const get=route=>JSON.parse(execFileSync('curl.exe',['-fsS','--retry','2','--max-time','20','-H','Cache-Control: no-cache',
    'https://testnet.aeternity.io/v3/'+route],{encoding:'utf8'}));
  const status=get('status');
  assert.equal(status.network_id,evidence.network);
  confirmed={network:status.network_id,observedHeight:status.top_block_height,transactions:{}};
  for(const name of names) {
    const row=evidence.rows[name], tx=get('transactions/'+row.hash);
    assert.equal(tx.encoded_tx,row.raw);
    assert.equal(tx.hash,row.hash);
    assert(status.top_block_height>=tx.block_height+2);
    assert(get('generations/height/'+tx.block_height).micro_blocks.includes(tx.block_hash));
    const info=get('transactions/'+row.hash+'/info');
    const call=info.ga_info??info.call_info;
    confirmed.transactions[name]={hash:row.hash,height:tx.block_height,block:tx.block_hash,gas:call.gas_used,
      originalHeight:row.height,originalBlock:row.block};
    Object.assign(row,{height:tx.block_height,block:tx.block_hash,gas:call.gas_used,result:call.return_type,inner:call.inner_object?.tx_info});
  }
  confirmed.recipientBalance=String(get('accounts/'+evidence.recipient+'?int-as-string=true').balance);
}
assert.equal(evidence.network,'ae_uat');
assert.equal(evidence.ordinarySlotsBeforeSuccession,0);
const tx={},fees={};
for(const name of names) {
  const r=evidence.rows[name];
  assert.equal(buildTxHash(r.raw),r.hash);
  assert.equal(r.result,'ok');
  assert(r.height>0 && r.block.startsWith('mh_'));
  tx[name]=unpackTx(r.raw,Tag.SignedTx).encodedTx;
  fees[name]=BigInt(tx[name].fee)+BigInt(r.gas)*BigInt(tx[name].gasPrice);
}
const attachBytes=rlp.decode(decode(evidence.rows.attach.raw))[3];
const ct=buildContractIdByContractTx(encode(attachBytes,Encoding.Transaction));
assert.equal(tx.attach.tag,Tag.GaAttachTx);
assert.equal(tx.attach.code,fs.readFileSync(path.join(__dirname,'LmsSpendGA2.aeb'),'utf8').trim());
const [owner,initialIdent,initialRoot,width]=args('init',tx.attach.callData);
assert.equal(owner,tx.attach.ownerId);
assert.equal(width,2n);
let ident=initialIdent,root=initialRoot;
const signatures=[];
function domain(tag,epoch,seq) {
  const parts=[Buffer.from('AE-LMS'),num(2,1),num(tag,1),num(6,2),Buffer.from('ae_uat'),decode(owner),num(epoch)];
  if(seq!=null) parts.push(num(seq));
  return Buffer.concat(parts);
}
function record(message,sig) {
  const key=Buffer.concat([num(5,4),num(2,4),ident,root]);
  signatures.push([key.toString('hex'),message.toString('hex'),Buffer.from(sig).toString('hex')]);
}
function verifySpend(approval,metaName,epoch) {
  const meta=tx[metaName], inner=meta.tx.encodedTx;
  assert.equal(tx[approval].contractId,ct);
  assert.equal(meta.gaId,owner);
  assert.equal(inner.tag,Tag.SpendTx);
  assert.equal(inner.senderId,owner);
  assert.equal(inner.recipientId,evidence.recipient);
  assert.equal(BigInt(inner.amount),1000000000000000n);
  assert.equal(evidence.rows[metaName].inner,'spend_tx');
  const [generation,seq]=args('authorize',meta.authData);
  assert.deepEqual([generation,seq],[BigInt(epoch),1n]);
  const [approved,expiry,sig]=args('approve_spend',tx[approval].callData);
  const packed=rlp.decode(rlp.decode(decode(evidence.rows[metaName].raw))[3]);
  const spend=rlp.decode(packed[8])[3];
  const digest=hash(rlp.encode([810,1,packed[5],packed[7],hash(Buffer.concat([Buffer.from('ae_uat'),spend]))]));
  assert(Buffer.from(approved).equals(digest));
  assert(expiry>=BigInt(evidence.rows[metaName].height) && expiry===BigInt(inner.ttl));
  assert(Buffer.from(sig).readUInt32BE()<31);
  record(Buffer.concat([domain(3,epoch,seq),digest,num(expiry)]),sig);
  return String(fees[approval]+fees[metaName]+BigInt(inner.fee));
}
const firstCost=verifySpend('epoch-zero-approve','epoch-zero-meta',0);
assert.equal(tx.rotate.contractId,ct);
const [nextIdent,nextRoot,expiry,normalSig]=args('rotate_until',tx.rotate.callData);
assert(expiry>=BigInt(evidence.rows.rotate.height));
assert(Buffer.from(normalSig).readUInt32BE()<31);
record(Buffer.concat([domain(2,0,2),nextIdent,nextRoot,num(expiry)]),normalSig);
ident=nextIdent; root=nextRoot;
assert.equal(tx.succession.contractId,ct);
const [lastIdent,lastRoot,window,token,proof,cert]=args('succession',tx.succession.callData);
assert.equal(window,BigInt(Math.floor(evidence.rows.succession.height/256)));
assert.equal(proof.length,512);
let node=sha(Buffer.of(0),token);
for(let n=0;n<16;n++) {
  const sibling=proof.slice(n*32,n*32+32);
  node=(Number(window)>>n)&1?sha(Buffer.of(1),sibling,node):sha(Buffer.of(1),node,sibling);
}
assert.equal(Buffer.from(cert).readUInt32BE(),31);
record(Buffer.concat([domain(4,1),lastIdent,lastRoot,node]),cert);
ident=lastIdent; root=lastRoot;
const lastCost=verifySpend('approve','meta',2);
assert.equal(evidence.beforeLast,'1000000000000000');
assert.equal(evidence.afterLast,'2000000000000000');
const verifyPython=[
  'import json,sys',
  'sys.path.insert(0,sys.argv[1])',
  'from pyhsslms import LmsPublicKey',
  'for key,message,sig in json.load(sys.stdin):',
  '    if not LmsPublicKey.deserialize(bytes.fromhex(key)).verify(bytes.fromhex(message),bytes.fromhex(sig)): raise ValueError("Invalid LMS signature")'
].join('\n');
execFileSync('python',['-c',verifyPython,path.resolve(__dirname,'../tools-lib')],{input:JSON.stringify(signatures)});
if(process.argv[3]==='--save') fs.writeFileSync(checkChain?path.join(__dirname,'v2-confirmations.json'):evidencePath,
  JSON.stringify(checkChain?confirmed:evidence,null,2)+'\n',{flag:'wx'});
if(checkChain) console.log(JSON.stringify(confirmed));
console.log(JSON.stringify({ga:owner,firstCostAettos:firstCost,lastCostAettos:lastCost,
  rotationCostAettos:String(fees.rotate),successionCostAettos:String(fees.succession),lmsVerified:signatures.length}));
