// Verifies that the deployed OrbitGuard testnet contract actually runs the
// wasm built from this repository.
//
//   node scripts/check-deploy.mjs
//
// Reads the contract instance from Soroban RPC, prints the wasm hash that is
// live on-chain, and compares it with the sha256 of
// target/wasm32v1-none/release/orbitguard.wasm when that file is present.
import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { existsSync } from 'node:fs';
import { rpc, xdr } from '@stellar/stellar-sdk';

const RPC_URL = process.env.ORBITGUARD_RPC_URL || 'https://soroban-testnet.stellar.org';
const CONTRACT = process.env.ORBITGUARD_CONTRACT || 'CAGNFZYWTOT3UEBX24MNI4KHX7VKFARTH2HJPATW74OKEZUN7U6RT3RO';
const LOCAL_WASM = 'target/wasm32v1-none/release/orbitguard.wasm';

const server = new rpc.Server(RPC_URL);
const entry = await server.getContractData(CONTRACT, xdr.ScVal.scvLedgerKeyContractInstance(), rpc.Durability.Persistent);

// stellar-sdk 17 returns the entry already parsed; JSON round-trip gives the
// same shape the Soroban RPC sends over the wire.
const parsed = JSON.parse(JSON.stringify(entry.val));
const ci = parsed.contract_data.val.contract_instance;
if (!ci.executable.wasm) {
  console.error(`Contract ${CONTRACT} is not a wasm contract: ${JSON.stringify(ci.executable)}`);
  process.exit(1);
}
const onchain = ci.executable.wasm;

console.log(`contract   ${CONTRACT}`);
console.log(`rpc        ${RPC_URL}`);
console.log(`wasm hash  ${onchain}  (live on-chain)`);
for (const item of ci.storage || []) {
  console.log(`storage    ${JSON.stringify(item.key)} = ${JSON.stringify(item.val)}`);
}
if (entry.liveUntilLedgerSeq) console.log(`live until ledger ${entry.liveUntilLedgerSeq}`);

if (existsSync(LOCAL_WASM)) {
  const local = createHash('sha256').update(await readFile(LOCAL_WASM)).digest('hex');
  console.log(`wasm hash  ${local}  (${LOCAL_WASM})`);
  if (local === onchain) {
    console.log('MATCH — the deployed contract runs exactly the wasm committed in this repo.');
  } else {
    console.log('DIFFERENT — a rebuild with another toolchain can differ byte-wise; compare behaviour with `npm run demo` and `npm run test:contract`.');
  }
} else {
  console.log(`(${LOCAL_WASM} not found: run \`stellar contract build\` to compare byte-for-byte)`);
}
