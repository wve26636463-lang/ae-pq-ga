// Command-line wallet for an attached LMS GA on ae_uat.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const deps = require('node:module').createRequire(path.resolve(__dirname,'../../rpt-arena/package.json'));
const { Tag, AccountMemory, Encoding, encode, decode, buildTx, unpackTx, buildTxHash,
  buildAuthTxHash, defaultProtocolParameters } = deps('@aeternity/aepp-sdk');
const { AciContractCallEncoder } = deps('@aeternity/aepp-calldata');
const abi = new AciContractCallEncoder(require('./LmsSpendGA.aci.json'));
const api = 'https://testnet.aeternity.io/v3/';
const networkId = 'ae_uat';
const pending = path.join(__dirname,'.testwallet','transfer.json');
const invoke = (...args) => execFileSync('python',[path.join(__dirname,'testwallet.py'),...args],{encoding:'utf8'}).trim();
const bytes = string => Buffer.from(string,'hex');
const account = name => new AccountMemory(encode(bytes(invoke('load',name)),Encoding.AccountSecretKey));
const call = (name,args) => abi.encodeCall('LmsSpendGA',name,args);
const u64 = value => {const b=Buffer.alloc(8); b.writeBigUInt64BE(BigInt(value)); return b;};
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));

function rpc(route, data) {
  const args = ['-sS','--max-time','20','-w','\n%{http_code}'];
  if (data !== undefined) args.push('-H','Content-Type: application/json','--data-binary','@-');
  const result = execFileSync('curl.exe',[...args,api+route],{encoding:'utf8',input:data===undefined?undefined:JSON.stringify(data)});
  const split = result.lastIndexOf('\n');
  const status = Number(result.slice(split+1));
  if (status === 404) return undefined;
  const body = JSON.parse(result.slice(0,split));
  if (status >= 400) throw Error(body.reason ?? ('HTTP '+status));
  return body;
}

function current(owner, relay) {
  const node = rpc('status');
  if (node.network_id !== networkId) throw Error('Wrong network');
  const ga = rpc('accounts/'+owner.address);
  const payer = rpc('accounts/'+relay.address);
  if (ga?.kind !== 'generalized' || !payer) throw Error('Expected attached GA and funded fee payer');
  const result = rpc('dry-run',{txs:[{call_req:{caller:relay.address,nonce:payer.nonce+1,contract:ga.contract_id,
    abi_version:3,gas:50000,calldata:call('policy',[])}}]}).results[0];
  if (result.call_obj?.return_type !== 'ok') throw Error('Cannot read policy: '+JSON.stringify(result));
  const [epoch,seq,approval] = abi.decodeResult('LmsSpendGA','policy',result.call_obj.return_value,'ok');
  const pricing = rpc('protocol-parameters');
  const protocol = pricing.protocols.find(p=>p.version===pricing.current_protocol_version);
  const floor = BigInt(protocol.minimum_gas_price);
  const recent = BigInt(rpc('recent-gas-prices')[0].min_gas_price);
  const price = recent > floor ? recent : floor;
  const params = {...defaultProtocolParameters,minGasPrice:floor,minMinerGasPrice:price,gasPerByte:protocol.gas_per_byte};
  return {ga,payer,epoch,seq,approval,height:node.top_block_height,price,params};
}

function amountOf(input) {
  if (!/^\d+(\.\d{1,18})?$/.test(input ?? '')) throw Error('Expected a decimal amount in AE');
  const [whole,fraction=''] = input.split('.');
  const amount = BigInt(whole)*10n**18n+BigInt(fraction.padEnd(18,'0'));
  if (amount === 0n) throw Error('Amount must be positive');
  return amount;
}

async function prepare(mode, destination, value, owner, relay, state) {
  if (fs.existsSync(pending)) throw Error('A saved operation exists. Use resume or archive.');
  const {ga,payer,epoch,seq,approval,height,price,params} = state;
  if (approval && approval[1] >= height) throw Error('A live approval already exists on chain');
  const rotating = mode === 'rotate';
  const expiry = height+20;
  const name = 'lms'+epoch;
  const slots = JSON.parse(invoke('status',name)).remaining;
  if (slots <= (rotating?0:2)) throw Error('Rotate the LMS root before another transfer');
  const domain = Buffer.concat([bytes('41452d4c4d5301'),Buffer.of(rotating?2:3),bytes('0006'),
    Buffer.from(networkId),decode(owner.address),u64(epoch),u64(seq)]);
  const cost = tx => BigInt(unpackTx(tx).fee);
  const gasLimit = 750000;
  const contractTx = data => buildTx({tag:Tag.ContractCallTx,callerId:relay.address,contractId:ga.contract_id,
    nonce:payer.nonce+1,ttl:expiry,gasLimit,gasPrice:price,protocolParameters:params,callData:data});
  let method, args, message, inner, meta, total, amount;
  if (rotating) {
    const next = JSON.parse(invoke('new','lms'+(epoch+1n)));
    method = 'rotate';
    args = [bytes(next.ident),bytes(next.root)];
    message = Buffer.concat([domain,...args]);
  } else {
    amount = amountOf(value);
    if (!destination?.startsWith('ak_') || decode(destination).length !== 32) throw Error('Expected an ak_ recipient');
    inner = buildTx({tag:Tag.SpendTx,senderId:owner.address,recipientId:destination,
      amount,nonce:0,ttl:expiry,protocolParameters:params});
    meta = buildTx({tag:Tag.GaMetaTx,gaId:owner.address,gasPrice:price,gasLimit:12000,protocolParameters:params,
      authData:call('authorize',[epoch,seq]),tx:{tag:Tag.SignedTx,signatures:[],encodedTx:decode(inner)}});
    const metaFee = cost(meta);
    if (BigInt(ga.balance) < amount+cost(inner)+metaFee+12000n*price) throw Error('Insufficient GA balance');
    const digest = await buildAuthTxHash(inner,{fee:metaFee,gasPrice:price,protocolParameters:params,
      onNode:{getNodeInfo:async()=>({nodeNetworkId:networkId})}});
    method = 'approve_spend';
    args = [digest,expiry];
    message = Buffer.concat([domain,digest,u64(expiry)]);
  }
  const unsigned = contractTx(call(method,[...args,Buffer.alloc(4460)]));
  const relayMax = cost(unsigned)+BigInt(gasLimit)*price;
  if (BigInt(payer.balance)<relayMax) throw Error('Insufficient relay balance');
  total = relayMax+(meta?cost(inner)+cost(meta)+12000n*price:0n);
  console.log({destination,amountAettos:amount?.toString(),maxFeeAettos:total.toString(),expiry,remainingBeforeSigning:slots});
  if (mode === 'quote') return;
  const sig = bytes(invoke(rotating?'rotate':'spend',name,message.toString('hex')));
  const first = await relay.signTransaction(contractTx(call(method,[...args,sig])),{networkId});
  const txs = [first];
  if (meta) txs.push(buildTx({tag:Tag.SignedTx,signatures:[],encodedTx:decode(meta)}));
  const job = JSON.stringify({expiry,txs,destination,value},null,2);
  const temp = fs.mkdtempSync(path.join(path.dirname(pending),'prepare-'));
  const draft = path.join(temp,'operation.json');
  try {
    const fd = fs.openSync(draft,'wx');
    try { fs.writeFileSync(fd,job); fs.fsyncSync(fd); } finally {fs.closeSync(fd);}
    fs.linkSync(draft,pending);
  } finally {fs.rmSync(draft,{force:true}); fs.rmdirSync(temp);}
  console.log('Saved',txs.map(buildTxHash));
}

async function resume(expiry,txs,maxLegs) {
  for (const [index,raw] of txs.entries()) {
    if (index>=maxLegs) return;
    const id = buildTxHash(raw);
    let tx = rpc('transactions/'+id);
    if (!tx) {
      if (rpc('status').top_block_height>expiry) throw Error('Operation expired. Archive it before preparing a replacement.');
      try { rpc('transactions',{tx:raw}); }
      catch (error) { if (!rpc('transactions/'+id)) throw error; }
    }
    for (let attempt=0; (tx?.block_height??-1)<0 && attempt<30; attempt++) {
      await sleep(3000);
      tx = rpc('transactions/'+id);
    }
    if ((tx?.block_height??-1)<0) throw Error('Still awaiting confirmation. Resume with the saved operation.');
    const outcome = rpc('transactions/'+id+'/info');
    const info = outcome?.call_info ?? outcome?.ga_info;
    if (info?.return_type!=='ok' || (index===1 && info.inner_object?.tx_info!=='spend_tx')) throw Error('Execution failed: '+id);
    console.log(index===1?'Transfer confirmed':'Contract call confirmed',id,tx.block_height,info.gas_used);
  }
}

async function main() {
  const [mode,to,value]=process.argv.slice(2);
  if (['resume','approve-only','archive'].includes(mode)) {
    const job=JSON.parse(fs.readFileSync(pending,'utf8'));
    if(mode==='archive') {
      const complete=job.txs.every(raw=>(rpc('transactions/'+buildTxHash(raw))?.block_height??-1)>=0);
      if (!complete && rpc('status').top_block_height<=job.expiry) throw Error('Operation is still live');
      fs.renameSync(pending,path.join(path.dirname(pending),buildTxHash(job.txs[0])+'.json'));
      return;
    }
    await resume(job.expiry,job.txs,mode==='approve-only'?1:Infinity);
    return;
  }
  const owner=account('owner'),relay=account('relay');
  const state=current(owner,relay);
  if(mode==='retry-expired') {
    const job=JSON.parse(fs.readFileSync(pending,'utf8'));
    if(!job.destination || state.height<=job.expiry) throw Error('Expected an expired transfer');
    const transfer=rpc('transactions/'+buildTxHash(job.txs[1]));
    if ((transfer?.block_height??-1)>=0) throw Error('The saved transfer is already in a block. Review its receipt.');
    fs.renameSync(pending,path.join(path.dirname(pending),buildTxHash(job.txs[0])+'.json'));
    await prepare('prepare',job.destination,job.value,owner,relay,state);
    return;
  }
  if(mode==='enroll' || mode==='status') {
    const key=JSON.parse(invoke(mode,'lms'+state.epoch));
    console.log({address:owner.address,epoch:String(state.epoch),sequence:String(state.seq),
      remaining:key.remaining,reserveForRotation:2,rotateSoon:key.remaining<=5,pendingApproval:!!state.approval});
    return;
  }
  if (!['quote','prepare','rotate'].includes(mode)) throw Error('Use enroll, status, quote, prepare, approve-only, resume, archive, retry-expired or rotate');
  await prepare(mode,to,value,owner,relay,state);
}
main().catch(e=>{console.error(e.message);process.exitCode=1;});
