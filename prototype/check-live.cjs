// Replay public calldata at confirmed microblocks, without broadcasting.
const assert = require('node:assert/strict');
const {execFileSync} = require('node:child_process');
const fs = require('node:fs');
const path = require('node:path');
const deps = require('node:module').createRequire(path.resolve(__dirname,'../../rpt-arena/package.json'));
const {AciContractCallEncoder} = deps('@aeternity/aepp-calldata');
const read = name => JSON.parse(fs.readFileSync(path.join(__dirname,name+'.json')));
const abi = new AciContractCallEncoder(read('LmsSpendGA.aci'));
const approve = read('first-approve-receipt').transaction;
const contract = approve.tx.contract_id;
const caller = read('balance-second').id;
const func = 'approve_spend';
const args = abi.decodeCall('LmsSpendGA',func,approve.tx.call_data).args;
const tampered = Buffer.from(args[0]);
tampered[0] ^= 1;
const checks = [
  ['duplicate','first-approve',func,args,'revert'],
  ['consumed','first-meta',func,args,'revert'],
  ['modified digest','attach',func,[tampered,...args.slice(1)],'revert'],
  ['expired','attach',func,[args[0],1,args[2]],'revert'],
  ['old approval after rotation','rotate',func,args,'revert'],
  ['ordinary authorize','second-meta','authorize',[1,1],'revert'],
  ['final policy','second-meta','policy',[],'ok']
];
const report = [];
for (const [label,step,fn,params,expected] of checks) {
  const top = read(step+'-receipt').transaction.block_hash;
  const calldata = abi.encodeCall('LmsSpendGA',fn,params);
  const input = {top,accounts:[{pub_key:caller,amount:1e18}],txs:[{call_req:{
    caller,nonce:1,contract,abi_version:3,gas:750000,calldata}}]};
  const output = execFileSync('curl.exe',['-fsS','--retry','2','--max-time','25','-H',
    'Content-Type: application/json','--data-binary','@-','https://testnet.aeternity.io/v3/dry-run'],
    {input:JSON.stringify(input),encoding:'utf8'});
  const row = JSON.parse(output).results[0];
  assert.ok(row.call_obj,JSON.stringify(row));
  const call = row.call_obj;
  assert.equal(call.return_type,expected,label);
  const value = abi.decodeResult('LmsSpendGA',fn,call.return_value,call.return_type);
  report.push({label,top,type:expected,value});
  console.log(label,expected,value);
}
fs.writeFileSync(path.join(__dirname,'live-checks.json'),JSON.stringify(report,(_,v)=>typeof v==='bigint'?v.toString():v,2));
