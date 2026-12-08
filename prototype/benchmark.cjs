// Builds unsigned dry-run inputs only. Every account and LMS tree is disposable.
const fs = require('node:fs');
const path = require('node:path');
const { execFileSync } = require('node:child_process');
const { createRequire } = require('node:module');
const deps = createRequire(path.resolve(__dirname, '../../rpt-arena/package.json'));
const { AccountMemory, Tag, buildTx, buildAuthTxHash, decode, hash,
  defaultProtocolParameters, buildContractIdByContractTx } = deps('@aeternity/aepp-sdk');
const { AciContractCallEncoder } = deps('@aeternity/aepp-calldata');
const read = name => fs.readFileSync(path.join(__dirname, name), 'utf8').trim();
const encoder = new AciContractCallEncoder(JSON.parse(read('LmsGA.aci.json')));
const call = (fn, args) => encoder.encodeCall('LmsGA', fn, args);
const network = 'ae_uat';
const asBytes = hex => Buffer.from(hex, 'hex');

async function build(width) {
  const owner = AccountMemory.generate().address;
  const recipient = AccountMemory.generate().address;
  const spend = buildTx({ tag: Tag.SpendTx, senderId: owner, recipientId: recipient,
    amount: 1000, nonce: 0 });
  const fee = 1000000000000000n;
  const gasPrice = 1000000000n;
  const digest = await buildAuthTxHash(spend, { fee, gasPrice,
    protocolParameters: defaultProtocolParameters, onNode: { getNodeInfo: async () => ({ nodeNetworkId: network }) } });
  const domain = Buffer.concat([asBytes('41452d4c4d5301010006'), Buffer.from(network),
    decode(owner), asBytes('00000000000000000000000000000001')]);
  const message = Buffer.concat([domain, digest]);
  const fixture = JSON.parse(execFileSync('python', [path.join(__dirname, 'fixture.py'),
    String(width), message.toString('hex')], { encoding: 'utf8' }));
  const init = call('init', [owner, asBytes(fixture.ident), asBytes(fixture.root), width]);
  const base = { ownerId: owner, nonce: 1, gasLimit: 100000, code: read('LmsGA.aeb'), callData: init };
  const create = buildTx({ ...base, tag: Tag.ContractCreateTx });
  const attach = buildTx({ ...base, tag: Tag.GaAttachTx, authFun: hash('authorize') });
  const sig = asBytes(fixture.sig);
  const meta = buildTx({ tag: Tag.GaMetaTx, gaId: owner, fee, gasPrice, gasLimit: 50000,
    authData: call('authorize', [sig]), tx: { tag: Tag.SignedTx, signatures: [], encodedTx: decode(spend) } });
  const contract = buildContractIdByContractTx(create);
  const diagnostic = msg => ({ call_req: { caller: owner, nonce: 2, contract, abi_version: 3,
    gas: 1200000, calldata: call('verify', [msg, sig]) } });
  const accounts = [{ pub_key: owner, amount: 1e18 }];
  const prefix = path.join(__dirname, 'w' + width);
  fs.writeFileSync(prefix + '-meta.json', JSON.stringify({ accounts, txs: [{ tx: attach }, { tx: meta }] }));
  for (const [label, msg] of [['good', message], ['bad', Buffer.concat([message, Buffer.of(1)])]]) {
    fs.writeFileSync(prefix + '-' + label + '.json', JSON.stringify({ accounts, txs: [{ tx: create }, diagnostic(msg)] }));
  }
  console.log({ width, signatureBytes: sig.length, unsignedMetaBytes: decode(meta).length });
}
Promise.all([build(1), build(2)]).catch(error => { console.error(error); process.exitCode = 1; });
