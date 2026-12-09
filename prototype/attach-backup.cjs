const fs = require('node:fs');
const path = require('node:path');
const {execFileSync} = require('node:child_process');
const deps = require('node:module').createRequire(path.resolve(__dirname,'../package.json'));
const {Tag,unpackTx,hash} = deps('@aeternity/aepp-sdk');
const {AciContractCallEncoder} = deps('@aeternity/aepp-calldata');
const abi = new AciContractCallEncoder(require('./LmsSpendGA2.aci.json'));
const invoke = (...args) => JSON.parse(execFileSync('python',[path.join(__dirname,'testwallet.py'),...args],{encoding:'utf8'}));

function checkAttach(raw, signed = false) {
  const tx = signed ? unpackTx(raw,Tag.SignedTx).encodedTx : unpackTx(raw,Tag.GaAttachTx);
  if (tx.tag !== Tag.GaAttachTx || tx.code !== fs.readFileSync(path.join(__dirname,'LmsSpendGA2.aeb'),'utf8').trim() ||
      !Buffer.from(tx.authFun).equals(Buffer.from(hash('authorize')))) throw Error('Unexpected attach policy');
  const [owner,ident,root,width] = abi.decodeCall('LmsSpendGA','init',tx.callData).args;
  if (owner !== tx.ownerId || width !== 2n || !process.env.AE_WALLET_BACKUP_DIR) throw Error('V2 attach needs an owner-bound backup');
  process.env.AE_LEAF_OWNER = owner;
  const current = invoke('status','lms0');
  const file = path.resolve(process.env.AE_WALLET_BACKUP_DIR,'lms0.ae-backup');
  if (signed && !fs.existsSync(file)) throw Error('Missing verified first-generation backup');
  const saved = invoke('portable-export','lms0',file);
  if (current.policy !== 2 || !current.sealed || current.root !== saved.root || saved.ident !== Buffer.from(ident).toString('hex') ||
      saved.root !== Buffer.from(root).toString('hex')) throw Error('Attach calldata differs from the backed-up first root');
}

module.exports = checkAttach;
if (require.main === module) checkAttach(JSON.parse(fs.readFileSync(process.argv[2],'utf8')).tx,true);
