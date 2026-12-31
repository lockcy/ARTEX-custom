'use strict';
const {makeFixture}=require('./fixture');
function build(f) {
  const keys=['format','trust','chainId','blockNumber','blockHash','source','accounts','canonicalPayloadSha256'];
  if (!f || typeof f!=='object' || Array.isArray(f) || Object.keys(f).length!==keys.length || keys.some(k=>!Object.hasOwn(f,k))) throw Error('invalid fixture fields');
  if(f.format!=='web3-state-fixture/v1'||f.trust!=='caller-supplied-unverified'||typeof f.canonicalPayloadSha256!=='string'|| !/^[0-9a-f]{64}$(?![\s\S])/.test(f.canonicalPayloadSha256)) throw Error('invalid fixture metadata');
  const canonical=makeFixture({chainId:f.chainId,blockNumber:f.blockNumber,blockHash:f.blockHash,source:f.source,accounts:f.accounts});
  if(canonical.canonicalPayloadSha256!==f.canonicalPayloadSha256) throw Error('digest mismatch');
  // Require already-normalized fixture values; property order is not semantically significant.
  if(f.blockHash!==canonical.blockHash || f.accounts.some((a,i)=>a.address!==canonical.accounts[i].address || a.code!==canonical.accounts[i].code || a.storage.some((s,j)=>s.slot!==canonical.accounts[i].storage[j].slot || s.value!==canonical.accounts[i].storage[j].value))) throw Error('fixture must be canonical');
  const src='// SPDX-License-Identifier: UNLICENSED\npragma solidity 0.8.30;\ninterface Vm { function etch(address, bytes calldata) external; function store(address,bytes32,bytes32) external; function load(address,bytes32) external view returns(bytes32); function deal(address,uint256) external; function setNonce(address,uint64) external; function getNonce(address) external view returns(uint64); function chainId(uint256) external; function roll(uint256) external; }\n';
  let t='// SPDX-License-Identifier: UNLICENSED\npragma solidity 0.8.30;\nimport "../src/FixtureVm.sol";\ncontract SyntheticSnapshotTest {\nVm constant vm = Vm(address(uint160(uint256(keccak256("hevm cheat code")))));\nfunction setUp() public {\n';
  t+='vm.chainId('+canonical.chainId+');\nvm.roll('+canonical.blockNumber+');\n';
  const addr=a=>'address(bytes20(hex"'+a.address.slice(2)+'"))';
  for(const a of canonical.accounts){ const x=addr(a); t+='require('+x+'!=address(vm) && '+x+'!=address(this),"reserved address");\nvm.etch('+x+',hex"'+a.code.slice(2)+'");\nvm.deal('+x+','+a.balance+');\nvm.setNonce('+x+',uint64('+a.nonce+'));\n'; for(const s of a.storage)t+='vm.store('+x+',bytes32(hex"'+s.slot.slice(2)+'"),bytes32(hex"'+s.value.slice(2)+'"));\n'; }
  t+='}\nfunction testSyntheticSnapshot() public view {\nrequire(block.chainid == '+canonical.chainId+',"chain id");\nrequire(block.number == '+canonical.blockNumber+',"block number");\n';
  for(const a of canonical.accounts){const x=addr(a);t+='require(keccak256('+x+'.code)==keccak256(hex"'+a.code.slice(2)+'"),"code");\nrequire('+x+'.balance=='+a.balance+',"balance");\nrequire(vm.getNonce('+x+')==uint64('+a.nonce+'),"nonce");\n';for(const s of a.storage)t+='require(vm.load('+x+',bytes32(hex"'+s.slot.slice(2)+'"))==bytes32(hex"'+s.value.slice(2)+'"),"storage");\n';}
  t+='}\n}\n';
  if(Buffer.byteLength(t)>131072)throw Error('generated test exceeds forge_test per-file limit');
  return {sources:[{name:'FixtureVm.sol',content:src}],tests:[{name:'SyntheticSnapshotTest.sol',content:t}]};
}
module.exports={build};
