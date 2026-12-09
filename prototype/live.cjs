// Offline builder for fixed ae_uat test transactions. No network or secret output.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const deps = createRequire(path.resolve(__dirname, '../package.json'));
const { AccountMemory, Tag, buildTx, unpackTx, buildAuthTxHash, decode, encode, Encoding, hash,
  defaultProtocolParameters, buildContractIdByContractTx, buildTxHash } = deps('@aeternity/aepp-sdk');
const { AciContractCallEncoder } = deps('@aeternity/aepp-calldata');
const read = file => fs.readFileSync(path.join(__dirname, file), 'utf8').trim();
let encoder = new AciContractCallEncoder(JSON.parse(read('LmsSpendGA.aci.json')));
const call = (name, args) => encoder.encodeCall('LmsSpendGA', name, args);
const wallet = (...args) => execFileSync('python', [path.join(__dirname, 'testwallet.py'), ...args], {encoding:'utf8'}).trim();
const bytes = hex => Buffer.from(hex, 'hex');
const account = name => new AccountMemory(encode(bytes(wallet('init', name)), Encoding.AccountSecretKey));
const u64 = n => { const b = Buffer.alloc(8); b.writeBigUInt64BE(BigInt(n)); return b; };
const networkId = 'ae_uat';
const owner = account('owner'), relay = account('relay'), recipient = account('recipient');
process.env.AE_LEAF_OWNER = owner.address;
const walletDirectory = process.env.AE_WALLET_DIR ?? path.join(__dirname,'.testwallet');
const lms = name => JSON.parse(wallet('init', name));
const gasPrice = 30000000000n;
const fee = 10000000000000000n;
const spend = (from, to, amount, nonce) => buildTx({tag:Tag.SpendTx, senderId:from.address,
  recipientId:to.address, amount, nonce, fee:1000000000000000n});
async function save(label, raw) {
  const dest = path.join(walletDirectory,label + '.json');
  if (['fund','attach'].includes(label) && fs.existsSync(dest)) {
    if (JSON.parse(fs.readFileSync(dest,'utf8')).tx!==raw) throw Error('Existing setup transaction differs: '+label);
  } else fs.writeFileSync(dest, JSON.stringify({tx:raw}), {flag:'wx',flush:true});
  console.log(label, buildTxHash(raw));
}
async function main() {
  const [mode, height, observedGasPrice, relayNonce] = process.argv.slice(2);
  if (mode==='addresses') {
    console.log({owner:owner.address,relay:relay.address,recipient:recipient.address});
    return;
  }
  const oldKey = mode==='init' ? JSON.parse(wallet('new-v2','lms0')) : lms('lms0');
  const v2 = oldKey.policy===2;
  if (v2) encoder = new AciContractCallEncoder(JSON.parse(read('LmsSpendGA2.aci.json')));
  const attach = buildTx({tag:Tag.GaAttachTx, ownerId:owner.address, nonce:1,
    code:read(v2?'LmsSpendGA2.aeb':'LmsSpendGA.aeb'), authFun:hash('authorize'), fee, gasPrice, gasLimit:100000,
    callData:call('init',[owner.address, bytes(oldKey.ident), bytes(oldKey.root), 2])});
  const contractId = buildContractIdByContractTx(attach);
  if (mode === 'init') {
    require('./attach-backup.cjs')(attach);
    console.log({owner:owner.address, relay:relay.address, recipient:recipient.address, contractId});
    await save('fund', await relay.signTransaction(spend(relay,owner,500000000000000000n,1),{networkId}));
    await save('attach', await owner.signTransaction(attach,{networkId}));
    return;
  }
  if (mode === 'low-fee') {
    if (!/^\d+$/.test(height ?? '') || !/^\d+$/.test(observedGasPrice ?? '') ||
        !/^\d+$/.test(relayNonce ?? '')) throw Error('expected height, observed gas price in aettos, and next relay nonce');
    for (const phase of ['approve','meta']) {
      if (fs.existsSync(path.join(__dirname,'.testwallet', 'low-fee-'+phase+'.json'))) {
        throw Error('Low-fee trial already prepared. Reuse the saved transactions.');
      }
    }
    const price = BigInt(observedGasPrice);
    const protocolParameters = {...defaultProtocolParameters, minGasPrice:1000000n, minMinerGasPrice:price};
    const epoch = 1, sequence = 2; // Confirmed on-chain policy after the second demo transfer.
    const expiry = Number(height) + 300;
    const authData = call('authorize',[epoch,sequence]);
    const inner = buildTx({tag:Tag.SpendTx, senderId:owner.address, recipientId:recipient.address,
      amount:1000000000000000n, nonce:0, protocolParameters});
    const meta = buildTx({tag:Tag.GaMetaTx, gaId:owner.address, authData,
      gasPrice:price, gasLimit:12000, protocolParameters,
      tx:{tag:Tag.SignedTx, signatures:[], encodedTx:decode(inner)}});
    const metaFee = unpackTx(meta,Tag.GaMetaTx).fee;
    const digest = await buildAuthTxHash(inner,{fee:metaFee, gasPrice:price, protocolParameters,
      onNode:{getNodeInfo:async()=>({nodeNetworkId:networkId})}});
    const message = Buffer.concat([bytes(v2?'41452d4c4d5302030006':'41452d4c4d5301030006'),Buffer.from(networkId),
      decode(owner.address), u64(epoch),u64(sequence),digest,u64(expiry)]);
    const sig = bytes(wallet('sign','lms1',message.toString('hex')));
    const approval = buildTx({tag:Tag.ContractCallTx, callerId:relay.address, contractId,
      nonce:Number(relayNonce), gasPrice:price, gasLimit:750000, protocolParameters,
      callData:call('approve_spend',[digest,expiry,sig])});
    console.log({approvalFee:unpackTx(approval,Tag.ContractCallTx).fee,
      metaFee, innerFee:unpackTx(inner,Tag.SpendTx).fee, gasPrice:price.toString()});
    await save('low-fee-approve',await relay.signTransaction(approval,{networkId}));
    await save('low-fee-meta',buildTx({tag:Tag.SignedTx,signatures:[],encodedTx:decode(meta)}));
    return;
  }
  if (!['first','rotate','second'].includes(mode) || !Number.isSafeInteger(+height) || +height <= 0) throw Error('expected mode and chain height');
  const epoch = mode === 'second' ? 1 : 0;
  const sequence = mode === 'rotate' ? 2 : 1;
  const domain = Buffer.concat([bytes(v2?'41452d4c4d5302':'41452d4c4d5301'), Buffer.of(mode === 'rotate' ? 2 : 3),
    bytes('0006'),Buffer.from(networkId),decode(owner.address),u64(epoch),u64(sequence)]);
  const relayCall = async (method, args, nonce) => relay.signTransaction(buildTx({tag:Tag.ContractCallTx,
    callerId:relay.address, contractId, nonce, fee, gasPrice, gasLimit:750000, callData:call(method,args)}), {networkId});
  if (mode === 'rotate') {
    if (v2) throw Error('Use wallet.cjs rotate and resume for time-limited v2 rotation');
    const newKey = lms('lms1');
    if (!process.env.AE_WALLET_BACKUP_DIR) throw Error('Use wallet.cjs rotate with an independent allocator and portable backup directory.');
    const args = [bytes(newKey.ident),bytes(newKey.root)];
    const backup = path.resolve(process.env.AE_WALLET_BACKUP_DIR,'lms1.ae-backup');
    const verified = JSON.parse(wallet('portable-export','lms1',backup));
    if (verified.ident!==newKey.ident || verified.root!==newKey.root) throw Error('Rotation backup differs from staged root.');
    fs.writeFileSync(path.join(walletDirectory,'demo-rotation-intent.json'),
      JSON.stringify({networkId,owner:owner.address,epoch,sequence,ident:newKey.ident,root:newKey.root,backup}),{flag:'wx',flush:true});
    const sig = bytes(wallet('rotate','lms0',Buffer.concat([domain,...args]).toString('hex')));
    await save('rotate',await relayCall('rotate',[...args,sig],3));
    return;
  }
  const inner = spend(owner,recipient,1000000000000000n,0);
  const digest = await buildAuthTxHash(inner,{fee,gasPrice,protocolParameters:defaultProtocolParameters,
    onNode:{getNodeInfo:async()=>({nodeNetworkId:networkId})}});
  const expiry = +height + 300;
  const sig = bytes(wallet('sign','lms'+epoch,Buffer.concat([domain,digest,u64(expiry)]).toString('hex')));
  await save(mode+'-approve',await relayCall('approve_spend',[digest,expiry,sig],epoch === 0 ? 2 : 4));
  const meta = buildTx({tag:Tag.GaMetaTx, gaId:owner.address, authData:call('authorize',[epoch,sequence]),
    fee,gasPrice,gasLimit:12000,tx:{tag:Tag.SignedTx,signatures:[],encodedTx:decode(inner)}});
  await save(mode+'-meta',buildTx({tag:Tag.SignedTx,signatures:[],encodedTx:decode(meta)}));
}
main().catch(e=>{console.error(e.message);process.exitCode=1});
