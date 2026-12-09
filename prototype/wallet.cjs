// Command-line wallet for an attached LMS GA on ae_uat.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync,spawn } = require('node:child_process');
const deps = require('node:module').createRequire(path.resolve(__dirname,'../package.json'));
const { Tag, AccountMemory, Encoding, encode, decode, buildTx, unpackTx, buildTxHash,
  buildAuthTxHash, defaultProtocolParameters, verifySignature, hash } = deps('@aeternity/aepp-sdk');
const { AciContractCallEncoder } = deps('@aeternity/aepp-calldata');
const abi = new AciContractCallEncoder(require('./LmsSpendGA.aci.json'));
const abi2 = new AciContractCallEncoder(require('./LmsSpendGA2.aci.json'));
const rlp = deps('rlp');
const api = 'https://testnet.aeternity.io/v3/';
const networkId = 'ae_uat';
const walletDirectory = process.env.AE_WALLET_DIR ?? path.join(__dirname,'.testwallet');
const pending = path.join(walletDirectory,'transfer.json');
const invoke = (...args) => execFileSync('python',[path.join(__dirname,'testwallet.py'),...args],{encoding:'utf8'}).trim();
const bytes = string => Buffer.from(string,'hex');
const account = name => new AccountMemory(encode(bytes(invoke('load',name)),Encoding.AccountSecretKey));
const call = (name,args) => abi.encodeCall('LmsSpendGA',name,args);
const u64 = value => {const b=Buffer.alloc(8); b.writeBigUInt64BE(BigInt(value)); return b;};
const sleep = ms => new Promise(resolve=>setTimeout(resolve,ms));

function rpc(route, data) {
  const args = ['-sS','--max-time','20','-H','Cache-Control: no-cache','-w','\n%{http_code}'];
  if (data !== undefined) args.push('-H','Content-Type: application/json','--data-binary','@-');
  const result = execFileSync('curl.exe',[...args,api+route],{encoding:'utf8',input:data===undefined?undefined:JSON.stringify(data)});
  const split = result.lastIndexOf('\n');
  const status = Number(result.slice(split+1));
  if (status === 404) return undefined;
  const body = JSON.parse(result.slice(0,split));
  if (status >= 400) throw Error(body.reason ?? ('HTTP '+status));
  return body;
}

function policy(contract,caller,nonce,accounts,method='policy',top) {
  const encoder = method==='policy'?abi:abi2;
  const result = rpc('dry-run',{accounts,top,txs:[{call_req:{caller,nonce,contract,
    abi_version:3,gas:50000,calldata:encoder.encodeCall('LmsSpendGA',method,[])}}]}).results[0];
  if (result.call_obj?.return_type !== 'ok') throw Error('Cannot read policy: '+JSON.stringify(result));
  return encoder.decodeResult('LmsSpendGA',method,result.call_obj.return_value,'ok');
}

function version(ga) {
  if (ga?.auth_fun!=='authorize') throw Error('Unexpected GA authorization entrypoint');
  const code=rpc('contracts/'+ga.contract_id+'/code')?.bytecode;
  for (const [v,file] of [[2,'LmsSpendGA2.aeb'],[1,'LmsSpendGA.aeb']]) {
    if (code===fs.readFileSync(path.join(__dirname,file),'utf8').trim()) return v;
  }
  throw Error('Unrecognized GA authorization bytecode');
}

function current(owner, relay) {
  const node = rpc('status');
  if (node.network_id !== networkId) throw Error('Wrong network');
  const ga = rpc('accounts/'+owner.address+'?int-as-string=true');
  const payer = rpc('accounts/'+relay.address+'?int-as-string=true');
  if (ga?.kind !== 'generalized' || !payer) throw Error('Expected attached GA and funded fee payer');
  payer.nonce = Number(payer.nonce);
  const v=version(ga);
  const [epoch,seq,approval] = policy(ga.contract_id,relay.address,payer.nonce+1);
  const active=v===2?policy(ga.contract_id,relay.address,payer.nonce+1,undefined,'active_key'):null;
  const pricing = rpc('protocol-parameters');
  const protocol = pricing.protocols.find(p=>p.version===pricing.current_protocol_version);
  const floor = BigInt(protocol.minimum_gas_price);
  const recent = BigInt(rpc('recent-gas-prices')[0].min_gas_price);
  const price = recent > floor ? recent : floor;
  const params = {...defaultProtocolParameters,minGasPrice:floor,minMinerGasPrice:price,gasPerByte:protocol.gas_per_byte};
  return {ga,payer,epoch,seq,approval,height:node.top_block_height,price,params,v,active};
}

function amountOf(input) {
  if (!/^\d+(\.\d{1,18})?$/.test(input ?? '')) throw Error('Expected a decimal amount in AE');
  const [whole,fraction=''] = input.split('.');
  const amount = BigInt(whole)*10n**18n+BigInt(fraction.padEnd(18,'0'));
  if (amount === 0n) throw Error('Amount must be positive');
  return amount;
}

function replacementPath(job) {
  return path.join(path.dirname(pending),buildTxHash(job.txs[0])+'.replacement.json');
}

function readOperation() {
  let job = JSON.parse(fs.readFileSync(pending,'utf8'));
  const seen = new Set();
  while (fs.existsSync(replacementPath(job))) {
    const file = replacementPath(job);
    if (seen.has(file)) throw Error('Cyclic saved operation');
    seen.add(file);
    job = JSON.parse(fs.readFileSync(file,'utf8'));
  }
  if (!Array.isArray(job.txs) || ![1,2].includes(job.txs.length)) throw Error('Invalid saved operation');
  const first=unpackTx(job.txs[0],Tag.SignedTx).encodedTx;
  if (first.tag!==Tag.ContractCallTx || !Number.isSafeInteger(job.expiry) || job.expiry!==first.ttl)
    throw Error('Saved expiry differs from relay transaction');
  return job;
}

function writeDurable(file, value) {
  const fd=fs.openSync(file,'wx');
  try {fs.writeFileSync(fd,value);fs.fsyncSync(fd);} finally {fs.closeSync(fd);}
}

function checkRotationBackup(epoch, next) {
  const directory=process.env.AE_WALLET_BACKUP_DIR;
  if (!directory) throw Error('Set AE_WALLET_BACKUP_DIR before rotating');
  const backup=path.resolve(directory,'lms'+epoch+'-'+next.root+'.ae-backup');
  const verified=JSON.parse(invoke('portable-export','lms'+epoch,backup));
  if (verified.ident!==next.ident || verified.root!==next.root) throw Error('Backup public key mismatch');
  return backup;
}

function isBefore(previous,next) {
  if (previous.block_height!==next.block_height) return previous.block_height<next.block_height;
  if (previous.block_hash===next.block_hash) {
    const txs=rpc('micro-blocks/hash/'+next.block_hash+'/transactions').transactions;
    const order=txs.map(tx=>tx.hash);
    return order.includes(previous.hash) && order.indexOf(previous.hash)<order.indexOf(next.hash);
  }
  let hash=next.block_hash;
  while (hash.startsWith('mh_') && hash!==previous.block_hash) {
    hash=rpc('micro-blocks/hash/'+hash+'/header').prev_hash;
  }
  return hash===previous.block_hash;
}

function recover(file,address,hashes) {
  if (!file || !address) throw Error('Use recover-portable FILE GA [v1 history]');
  if (rpc('status').network_id!==networkId) throw Error('Wrong network');
  const ga=rpc('accounts/'+address);
  if (ga?.kind!=='generalized' || ga.auth_fun!=='authorize') throw Error('GA policy missing');
  const caller=AccountMemory.generate().address;
  if (version(ga)===2) {
    const read=top=>policy(ga.contract_id,caller,1,[{pub_key:caller,amount:1e18}],'active_key',top);
    // The key block commits its predecessor's state. Compare that root with the current tip.
    const top=rpc('status').top_key_block_hash;
    if (!top?.startsWith('kh_')) throw Error('Missing confirmed key block');
    const [v,owner,epoch,ident,root]=read(top);
    const latest=read();
    if (v!==2n || owner!==address || latest[2]!==epoch || !Buffer.from(latest[3]).equals(ident) ||
        !Buffer.from(latest[4]).equals(root)) throw Error('Wait for the next key block to recover the confirmed root');
    console.log(invoke('portable-import','lms'+epoch,file,address,Buffer.from(ident).toString('hex'),Buffer.from(root).toString('hex'),'2'));
    return;
  }
  const readEpoch=()=>policy(ga.contract_id,caller,1,[{pub_key:caller,amount:1e18}])[0];
  const epoch=readEpoch();
  if (BigInt(hashes.length-1)!==epoch) throw Error('Provide the attach hash and every successful rotate hash in chain order.');
  let previous, ident, root;
  for (const [index,id] of hashes.entries()) {
    if (!/^th_[1-9A-HJ-NP-Za-km-z]+$/.test(id)) throw Error('Expected transaction hash');
    const included=rpc('transactions/'+id);
    const info=rpc('transactions/'+id+'/info')?.call_info;
    if (included?.hash!==id || included.block_height<0 || info?.return_type!=='ok' ||
        info.contract_id!==ga.contract_id || (previous && !isBefore(previous,included))) {
      throw Error('Transaction is missing, out of order or belongs to a different contract: '+id);
    }
    const tx=included.tx;
    if (index===0) {
      const expectedCode=fs.readFileSync(path.join(__dirname,'LmsSpendGA.aeb'),'utf8').trim();
      if (tx.type!=='GAAttachTx' || tx.owner_id!==address || tx.code!==expectedCode) {
        throw Error('Attach owner or authorization bytecode differs from the expected LMS GA.');
      }
      const [owner,initialIdent,initialRoot,width]=abi.decodeCall('LmsSpendGA','init',tx.call_data).args;
      if (owner!==address || width!==2n) throw Error('Unexpected attach parameters');
      ident=initialIdent;
      root=initialRoot;
    } else {
      if (tx.type!=='ContractCallTx' || tx.contract_id!==ga.contract_id ||
          abi.decodeFunction(tx.call_data).functionName!=='rotate') throw Error('Wrong rotate transaction');
      [ident,root]=abi.decodeCall('LmsSpendGA','rotate',tx.call_data).args;
    }
    previous=included;
  }
  if (readEpoch()!==epoch) throw Error('GA changed while reading on-chain root. Retry with current history.');
  console.log(invoke('portable-import','lms'+epoch,file,address,Buffer.from(ident).toString('hex'),Buffer.from(root).toString('hex')));
}

async function prepare(mode, destination, value, owner, relay, state, ttlBlocks, previous) {
  if (!previous && fs.existsSync(pending)) throw Error('A saved operation exists. Use resume or archive.');
  const {ga,payer,epoch,seq,approval,height,price,params} = state;
  const rescue = mode==='succession';
  const rotating = mode === 'rotate' || rescue;
  if (approval && approval[1] >= height && !rescue) throw Error('A live approval already exists on chain');
  const expiry = rescue?Math.min(height+ttlBlocks,(Math.floor(height/256)+1)*256-1):height+ttlBlocks;
  const name = 'lms'+epoch;
  const key=JSON.parse(invoke('status',name));
  const slots=key.remaining;
  if (state.v===2 && (key.policy!==2 || state.active[1]!==owner.address || state.active[2]!==epoch ||
      Buffer.from(state.active[3]).toString('hex')!==key.ident || Buffer.from(state.active[4]).toString('hex')!==key.root)) throw Error('Local key differs from active v2 root');
  if (rescue && state.v!==2) throw Error('Succession requires a v2 GA');
  if (!rescue && slots <= (rotating?0:state.v===2?1:2)) throw Error('Use rotate or the v2 succession path');
  const domain = Buffer.concat([bytes(state.v===2?'41452d4c4d5302':'41452d4c4d5301'),Buffer.of(rotating?2:3),bytes('0006'),
    Buffer.from(networkId),decode(owner.address),u64(epoch),u64(seq)]);
  const cost = tx => BigInt(unpackTx(tx).fee);
  const gasLimit = 750000;
  const contractTx = data => buildTx({tag:Tag.ContractCallTx,callerId:relay.address,contractId:ga.contract_id,
    nonce:payer.nonce+1,ttl:expiry,gasLimit,gasPrice:price,protocolParameters:params,callData:data});
  let method, args, message, inner, meta, total, amount, backup, proof;
  const encodeCall=(method,args)=>(state.v===2?abi2:abi).encodeCall('LmsSpendGA',method,args);
  if (rotating) {
    const next = JSON.parse(invoke(rescue?'successor-key':state.v===2?'new-v2':'new','lms'+(epoch+1n)));
    method = state.v===2?'rotate_until':'rotate';
    args = [bytes(next.ident),bytes(next.root)];
    message = Buffer.concat([domain,...args,...(state.v===2?[u64(expiry)]:[])]);
    if (state.v===2) args.push(expiry);
    backup = checkRotationBackup(epoch+1n,next);
    if (rescue) {
      method='succession';
      const window=Math.floor(height/256);
      proof=JSON.parse(invoke('succession-proof',name,String(window)));
      if (proof.root!==next.root || proof.ident!==next.ident) throw Error('Succession target mismatch');
      args=[bytes(next.ident),bytes(next.root),window,bytes(proof.token),bytes(proof.path)];
    }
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
  const unsigned = contractTx(encodeCall(method,[...args,Buffer.alloc(4460)]));
  const relayMax = cost(unsigned)+BigInt(gasLimit)*price;
  if (BigInt(payer.balance)<relayMax) throw Error('Insufficient relay balance');
  total = relayMax+(meta?cost(inner)+cost(meta)+12000n*price:0n);
  console.log({destination,amountAettos:amount?.toString(),maxFeeAettos:total.toString(),expiry,remainingBeforeSigning:slots});
  if (mode === 'quote') return;
  if (rotating) {
    const staged=fs.mkdtempSync(path.join(walletDirectory,'rotation-'));
    writeDurable(path.join(staged,'intent.json'),JSON.stringify({
      networkId,ga:owner.address,epoch:String(epoch),sequence:String(seq),expiry,backup,
      ident:args[0].toString('hex'),root:args[1].toString('hex')
    }));
  }
  const sig = bytes(proof?.sig ?? invoke(rotating?'rotate':'spend',name,message.toString('hex')));
  const first = await relay.signTransaction(contractTx(encodeCall(method,[...args,sig])),{networkId});
  const txs = [first];
  if (meta) txs.push(buildTx({tag:Tag.SignedTx,signatures:[],encodedTx:decode(meta)}));
  const job = JSON.stringify({expiry,txs,destination,value,backup,
    epoch:epoch.toString(),sequence:seq.toString(),nextKey:rotating?'lms'+(epoch+1n):undefined},null,2);
  publishJob(job,previous);
  console.log('Saved',txs.map(buildTxHash));
}

function publishJob(job,previous) {
  const temp = fs.mkdtempSync(path.join(path.dirname(pending),'prepare-'));
  const draft = path.join(temp,'operation.json');
  try {
    writeDurable(draft,job);
    if (previous && process.env.AE_WALLET_RETRY_STOP === 'after-draft') {
      console.error('Injected process exit before publishing replacement');
      process.exit(91);
    }
    // The original operation remains readable until the new signed job is durable.
    fs.linkSync(draft,previous?replacementPath(previous):pending);
  } finally {fs.rmSync(draft,{force:true}); fs.rmdirSync(temp);}
}

async function resume({expiry,txs,backup,nextKey},maxLegs) {
  if (rpc('status').network_id !== networkId) throw Error('Wrong network');
  for (const [index,raw] of txs.entries()) {
    if (index>=maxLegs) return;
    const id = buildTxHash(raw);
    let tx = rpc('transactions/'+id);
    if (!tx) {
      if (rpc('status').top_block_height>expiry) throw Error('Operation expired before broadcast. Use retry-expired for a transfer.');
      if (txs.length===1) {
        if (!backup || !nextKey || !fs.existsSync(backup)) throw Error('Verified portable rotation backup is required');
        process.env.AE_LEAF_OWNER=account('owner').address;
        const ga=rpc('accounts/'+process.env.AE_LEAF_OWNER);
        const encoder=version(ga)===2?abi2:abi;
        const rotation=signedRelay(raw,account('relay'),{ga});
        const name=encoder.decodeFunction(rotation.callData).functionName;
        if (!['rotate','rotate_until','succession'].includes(name)) throw Error('Expected key change');
        const [ident,root]=encoder.decodeCall('LmsSpendGA',name,rotation.callData).args;
        const backed=JSON.parse(invoke('portable-export',nextKey,backup));
        if (backed.root!==Buffer.from(root).toString('hex') || backed.ident!==Buffer.from(ident).toString('hex'))
          throw Error('Verified backup differs from signed rotation');
        if (process.env.AE_WALLET_ROTATE_STOP === 'before-post') {
          console.error('Injected connection failure before rotation POST');
          process.exit(92);
        }
      }
      try { rpc('transactions',{tx:raw}); }
      catch (error) { if (!rpc('transactions/'+id)) throw error; }
    }
    for (let attempt=0; (tx?.block_height??-1)<0 && attempt<30; attempt++) {
      await sleep(3000);
      tx = rpc('transactions/'+id);
    }
    if ((tx?.block_height??-1)<0) throw Error('Still awaiting confirmation. Resume with the saved operation.');
    const receipt=inspectLeg(id,index,tx);
    if (receipt.state!=='executed') throw Error('Execution '+receipt.state+': '+id);
    console.log(index===1?'Transfer included':'Contract call included',id,tx.block_height,receipt.gas);
  }
}

function inspectLeg(id,index,tx,read=rpc) {
  if (!tx || tx.block_height<0) return {id,state:'pending'};
  const generation=read('generations/height/'+tx.block_height);
  if (!generation?.micro_blocks?.includes(tx.block_hash)) return {id,state:'unconfirmed'};
  const outcome=read('transactions/'+id+'/info');
  const info=index===1?outcome?.ga_info:outcome?.call_info;
  if (!['ok','error','revert'].includes(info?.return_type)) return {id,state:'unconfirmed'};
  if (index===1 && info.return_type==='ok' && !info.inner_object?.tx_info && info.inner_object?.result!=='error')
    return {id,state:'unconfirmed'};
  const ok=info.return_type==='ok' && (index!==1 ||
    (info.inner_object?.tx_info==='spend_tx' && info.inner_object?.result!=='error'));
  return {id,state:ok?'executed':'failed',height:tx.block_height,block:tx.block_hash,gas:info.gas_used};
}

function signedRelay(raw,relay,state) {
  const first=rlp.decode(decode(raw));
  const auth=unpackTx(raw,Tag.SignedTx).encodedTx;
  if (auth.tag!==Tag.ContractCallTx || auth.callerId!==relay.address || auth.contractId!==state.ga.contract_id ||
      first[2].length!==1 || !verifySignature(Buffer.concat([Buffer.from(networkId),hash(first[3])]),first[2][0],relay.address))
    throw Error('Invalid saved relay approval');
  return auth;
}
function retryIntent(job,owner,relay,state) {
  const auth=signedRelay(job.txs[0],relay,state);
  const second=rlp.decode(decode(job.txs[1]));
  const meta=unpackTx(job.txs[1],Tag.SignedTx).encodedTx;
  const inner=meta.tx?.encodedTx;
  if (meta.tag!==Tag.GaMetaTx || meta.gaId!==owner.address || inner?.tag!==Tag.SpendTx || inner.senderId!==owner.address ||
      inner.nonce!==0 || inner.payload!==encode(Buffer.alloc(0),Encoding.Bytearray) ||
      !inner.recipientId.startsWith('ak_') || inner.ttl!==job.expiry || auth.ttl!==inner.ttl)
    throw Error('Invalid saved spend intent');
  const [approved,expiry]=abi.decodeCall('LmsSpendGA','approve_spend',auth.callData).args;
  const signedInner=rlp.decode(second[3]).at(-1);
  const innerRaw=rlp.decode(signedInner)[3];
  // Verify the original fee commitment independently of the current fee floor.
  const digest=hash(rlp.encode([810,1,rlp.decode(second[3])[5],rlp.decode(second[3])[7],
    hash(Buffer.concat([Buffer.from(networkId),innerRaw]))]));
  if (!Buffer.from(approved).equals(digest) || expiry!==BigInt(inner.ttl) ||
      inner.recipientId!==job.destination || BigInt(inner.amount)!==amountOf(job.value))
    throw Error('Saved recipient, amount, expiry or digest differs from signed approval');
  const a=BigInt(inner.amount);
  const value=(a/10n**18n)+'.'+(a%10n**18n).toString().padStart(18,'0');
  return {destination:inner.recipientId,value};
}

async function main() {
  const args=process.argv.slice(2);
  const ttlIndex=args.indexOf('--ttl-blocks');
  const ttlBlocks=ttlIndex<0?20:Number(args.splice(ttlIndex,2)[1]);
  if (!Number.isSafeInteger(ttlBlocks) || ttlBlocks<1 || ttlBlocks>300) throw Error('Expected --ttl-blocks from 1 to 300');
  const [mode,to,value]=args;
  if (mode==='recover-portable') {
    recover(to,value,args.slice(3));
    return;
  }
  if (['resume','approve-only','archive'].includes(mode)) {
    const job=readOperation();
    if(mode==='archive') {
      const receipts=job.txs.map((raw,i)=>{const id=buildTxHash(raw);return inspectLeg(id,i,rpc('transactions/'+id));});
      const height=rpc('status').top_block_height;
      if (receipts.some(r=>r.state==='unconfirmed' || (r.height!=null && height<r.height+2))) throw Error('Wait for two key blocks before archiving');
      const complete=receipts.every(r=>r.state==='executed');
      const failed=receipts.some(r=>r.state==='failed');
      if (!complete && !failed && height<=job.expiry+2) throw Error('Operation is still live or awaiting expiry confirmation');
      const result={outcome:complete?'executed':failed?'failed':'expired',height,receipts};
      const receiptFile=path.join(path.dirname(pending),buildTxHash(job.txs[0])+'.outcome.json');
      if (!fs.existsSync(receiptFile)) writeDurable(receiptFile,JSON.stringify(result));
      fs.renameSync(pending,path.join(path.dirname(pending),buildTxHash(job.txs[0])+'.json'));
      console.log(JSON.stringify(result));
      return;
    }
    await resume(job,mode==='approve-only'?1:Infinity);
    return;
  }
  const owner=account('owner'),relay=account('relay');
  process.env.AE_LEAF_OWNER=owner.address;
  const state=current(owner,relay);
  if (mode==='retry-rotation') {
    const job=readOperation();
    if (state.v!==2 || job.txs.length!==1 || job.nextKey!=='lms'+(state.epoch+1n) ||
        job.epoch!==String(state.epoch)) throw Error('Rotation job differs from current epoch');
    const old=signedRelay(job.txs[0],relay,state);
    const name=abi2.decodeFunction(old.callData).functionName;
    if (!['rotate_until','succession'].includes(name)) throw Error('Expected signed v2 key change');
    const tx=rpc('transactions/'+buildTxHash(job.txs[0]));
    if ((tx?.block_height??-1)>=0) throw Error('Rotation already included; review receipt');
    const [ident,root,limit]=abi2.decodeCall('LmsSpendGA',name,old.callData).args;
    const verified=JSON.parse(invoke('portable-export',job.nextKey,job.backup));
    if (verified.ident!==Buffer.from(ident).toString('hex') || verified.root!==Buffer.from(root).toString('hex'))
      throw Error('Rotation target differs from backup');
    if (name==='rotate_until' && job.sequence!==String(state.seq)) throw Error('Rotation sequence has changed');
    const end=name==='rotate_until'?Number(limit):(Number(limit)+1)*256-1;
    if (state.height>end) {
      await prepare(name==='succession'?'succession':'rotate',null,null,owner,relay,state,ttlBlocks,job);
      return;
    }
    const expiry=Math.min(end,state.height+ttlBlocks);
    const raw=buildTx({tag:Tag.ContractCallTx,callerId:relay.address,contractId:state.ga.contract_id,
      nonce:state.payer.nonce+1,ttl:expiry,gasLimit:old.gasLimit,gasPrice:state.price,protocolParameters:state.params,callData:old.callData});
    const signed=await relay.signTransaction(raw,{networkId});
    if (signed===job.txs[0]) {console.log('Existing rotation is current. Use resume.');return;}
    publishJob(JSON.stringify({...job,expiry,txs:[signed]}),job);
    console.log('Saved',buildTxHash(signed));
    return;
  }
  if(mode==='retry-expired') {
    const job=readOperation();
    if(!job.destination || state.height<=job.expiry) throw Error('Expected an expired transfer');
    const transfer=rpc('transactions/'+buildTxHash(job.txs[1]));
    if ((transfer?.block_height??-1)>=0) throw Error('The saved transfer is already in a block. Review its receipt.');
    const meta=unpackTx(job.txs[1],Tag.SignedTx).encodedTx;
    const [epoch,seq]=abi.decodeCall('LmsSpendGA','authorize',meta.authData).args;
    if (epoch!==state.epoch || seq!==state.seq) throw Error('The saved authorization no longer matches the active epoch and sequence. Review chain history before paying again.');
    const intent=retryIntent(job,owner,relay,state);
    await prepare('prepare',intent.destination,intent.value,owner,relay,state,ttlBlocks,job);
    return;
  }
  if(['enroll','enroll-remote','status'].includes(mode)) {
    const key=JSON.parse(invoke(mode,'lms'+state.epoch));
    console.log({address:owner.address,epoch:String(state.epoch),sequence:String(state.seq),
      remaining:key.remaining,reserveForRotation:state.v===2?1:2,rotateSoon:key.remaining<=5,pendingApproval:!!state.approval});
    return;
  }
  if (!['quote','prepare','rotate','succession'].includes(mode)) throw Error('Unknown wallet operation');
  await prepare(mode,to,value,owner,relay,state,ttlBlocks);
}
module.exports={retryIntent,inspectLeg};
async function lockedMain() {
  const helper=spawn('python',[path.join(__dirname,'testwallet.py'),'lock-wallet'],{stdio:['pipe','pipe','inherit'],windowsHide:true});
  let released=false;
  try {
    await new Promise((resolve,reject)=>{
      helper.once('error',reject);
      helper.once('exit',()=>reject(Error('Could not acquire wallet operation lock')));
      helper.stdout.once('data',chunk=>chunk.toString().trim()==='locked'?resolve():reject(Error('Wallet lock handshake failed')));
    });
    helper.once('exit',()=>{if(!released) process.exit(1);});
    await main();
  } finally {
    released=true;
    helper.stdin.end();
  }
}
if (require.main===module) lockedMain().catch(e=>{console.error(e.message);process.exitCode=1;});
