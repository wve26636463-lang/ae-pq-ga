const assert = require('node:assert/strict');
const { readFileSync } = require('node:fs');
const path = require('node:path');
const { createRequire } = require('node:module');
const deps = createRequire(path.resolve(__dirname, '../../rpt-arena/package.json'));
const { AciContractCallEncoder } = deps('@aeternity/aepp-calldata');
const read = name => JSON.parse(readFileSync(path.join(__dirname, name), 'utf8'));
const encoder = new AciContractCallEncoder(read('LmsGA.aci.json'));
for (const width of [1, 2]) {
  for (const [name, expected] of [['good', true], ['bad', false]]) {
    const response = read('w' + width + '-' + name + '-result.json');
    const call = response.results[1].call_obj;
    assert.equal(call.return_type, 'ok');
    assert.equal(encoder.decodeResult('LmsGA', 'verify', call.return_value, 'ok'), expected);
    console.log('W%d %s = %s, gas %d, height %d', width, name, expected, call.gas_used, call.height);
  }
}
