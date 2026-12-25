#!/usr/bin/env node
// OrbitGuard CLI — spending-policy vault for AI agents on Stellar testnet.
//
// Usage:
//   node cli/orbitguard.mjs demo
//   node cli/orbitguard.mjs status <owner> <agent> --source <G...>
//   node cli/orbitguard.mjs can-pay <agent> <merchant> <xlm> --source <G...>
//   node cli/orbitguard.mjs deposit <xlm>                          (env ORBITGUARD_OWNER_SECRET)
//   node cli/orbitguard.mjs withdraw <to> <xlm>                    (env ORBITGUARD_OWNER_SECRET)
//   node cli/orbitguard.mjs set-merchant <merchant> <true|false>   (env ORBITGUARD_OWNER_SECRET)
//   node cli/orbitguard.mjs set-policy <agent> <perTxXlm> <windowXlm> <windowSecs> <expiry>  (env ORBITGUARD_OWNER_SECRET)
//   node cli/orbitguard.mjs revoke <agent>                         (env ORBITGUARD_OWNER_SECRET)
//   node cli/orbitguard.mjs pause <true|false>                     (env ORBITGUARD_OWNER_SECRET)
//   node cli/orbitguard.mjs pay <merchant> <xlm>                   (env ORBITGUARD_AGENT_SECRET)
//
// Environment (all optional, none required for `demo`):
//   ORBITGUARD_CONTRACT      contract id to use (defaults to the deployed testnet instance)
//   ORBITGUARD_RPC_URL       Soroban RPC endpoint (default https://soroban-testnet.stellar.org)
//   ORBITGUARD_OWNER_SECRET  S... secret of the vault owner, for owner commands
//   ORBITGUARD_AGENT_SECRET  S... secret of an agent key, for `pay`
//
// Secrets are only ever read from the environment, never from flags or files, and are
// never printed. `demo` needs no secrets at all: it uses throwaway testnet keys.

import assert from 'node:assert/strict';
import { pathToFileURL } from 'node:url';
import {
  Address,
  BASE_FEE,
  Contract,
  Keypair,
  TransactionBuilder,
  nativeToScVal,
  rpc,
  scValToNative,
} from '@stellar/stellar-sdk';
import {
  DEFAULT_RPC_URL,
  NETWORK_PASSPHRASE,
  accountUrl,
  contractErrorName,
  contractUrl,
  formatXlm,
  parseExpiry,
  short,
  toStroops,
  txUrl,
} from './lib.mjs';

/** Default testnet deployment of the OrbitGuard contract (see README for tx hashes). */
export const DEFAULT_CONTRACT_ID = 'CAGNFZYWTOT3UEBX24MNI4KHX7VKFARTH2HJPATW74OKEZUN7U6RT3RO';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

const addr = (a) => Address.fromString(String(a)).toScVal();
const i128 = (v) => nativeToScVal(BigInt(v), { type: 'i128' });
const u64 = (v) => nativeToScVal(BigInt(v), { type: 'u64' });
const bool = (b) => nativeToScVal(Boolean(b), { type: 'bool' });

class Chain {
  constructor({ rpcUrl = process.env.ORBITGUARD_RPC_URL || DEFAULT_RPC_URL, contractId } = {}) {
    this.rpcUrl = rpcUrl;
    this.contractId = contractId || process.env.ORBITGUARD_CONTRACT || DEFAULT_CONTRACT_ID;
    this.server = new rpc.Server(rpcUrl, { allowHttp: rpcUrl.startsWith('http://') });
    this.contract = new Contract(this.contractId);
    this._tokenId = null;
  }

  /** Fund a testnet account through friendbot (free). Returns the funding tx hash. */
  async fund(publicKey) {
    try {
      const res = await this.server.fundAddress(publicKey);
      return res.txHash ?? res.hash ?? null;
    } catch (first) {
      const r = await fetch(`https://friendbot.stellar.org?addr=${encodeURIComponent(publicKey)}`);
      if (!r.ok) throw new Error(`friendbot failed for ${short(publicKey)}: ${r.status}`);
      const body = await r.json().catch(() => ({}));
      return body.hash ?? body.id ?? null;
    }
  }

  async waitForAccount(publicKey, attempts = 30) {
    for (let i = 0; i < attempts; i++) {
      try {
        return await this.server.getAccount(publicKey);
      } catch {
        await sleep(1000);
      }
    }
    throw new Error(`account ${short(publicKey)} did not appear on testnet`);
  }

  async buildTx(sourcePublicKey, fn, args) {
    const account = await this.server.getAccount(sourcePublicKey);
    return new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(this.contract.call(fn, ...args))
      .setTimeout(120)
      .build();
  }

  /** Simulate a call without submitting anything. Returns the raw simulation response. */
  async simulate(sourcePublicKey, fn, args) {
    const tx = await this.buildTx(sourcePublicKey, fn, args);
    return this.server.simulateTransaction(tx);
  }

  /** Read-only call: simulate and decode the return value. */
  async read(sourcePublicKey, fn, args) {
    const sim = await this.simulate(sourcePublicKey, fn, args);
    if (rpc.Api.isSimulationError(sim)) {
      throw new Error(`${fn} failed in simulation: ${sim.error}`);
    }
    if (!sim.result) return null;
    return scValToNative(sim.result.retval);
  }

  /**
   * Submit a state-changing call signed by `keypair`.
   * Simulation failures throw a `ContractCallError` carrying the contract error name.
   */
  async invoke(keypair, fn, args) {
    const unsigned = await this.buildTx(keypair.publicKey(), fn, args);
    let prepared;
    try {
      prepared = await this.server.prepareTransaction(unsigned);
    } catch (err) {
      throw new ContractCallError(fn, err);
    }
    prepared.sign(keypair);
    const sent = await this.server.sendTransaction(prepared);
    if (sent.status === 'ERROR') {
      throw new Error(`sendTransaction rejected ${fn}: ${JSON.stringify(sent.errorResult ?? sent)}`);
    }
    const done = await this.server.pollTransaction(sent.hash, { attempts: 60 });
    if (done.status !== 'SUCCESS') {
      throw new Error(`transaction ${sent.hash} (${fn}) finished with status ${done.status}`);
    }
    let result = null;
    try {
      if (done.returnValue) result = scValToNative(done.returnValue);
    } catch {
      result = null;
    }
    return { hash: sent.hash, ledger: done.ledger, result };
  }

  /** SAC address of the asset held by the vault (cached). */
  async tokenId(sourcePublicKey) {
    if (!this._tokenId) {
      this._tokenId = await this.read(sourcePublicKey, 'token', []);
    }
    return this._tokenId;
  }

  /** Token balance of any address, read through the SAC contract. */
  async tokenBalance(sourcePublicKey, holder) {
    const tokenId = await this.tokenId(sourcePublicKey);
    const token = new Contract(tokenId);
    const account = await this.server.getAccount(sourcePublicKey);
    const tx = new TransactionBuilder(account, {
      fee: BASE_FEE,
      networkPassphrase: NETWORK_PASSPHRASE,
    })
      .addOperation(token.call('balance', addr(holder)))
      .setTimeout(60)
      .build();
    const sim = await this.server.simulateTransaction(tx);
    if (rpc.Api.isSimulationError(sim)) throw new Error(`token balance failed: ${sim.error}`);
    return scValToNative(sim.result.retval);
  }
}

class ContractCallError extends Error {
  constructor(fn, cause) {
    const raw = [cause?.message, cause?.response?.data?.error, JSON.stringify(cause?.response?.data ?? {})]
      .filter(Boolean)
      .join(' ');
    const name = contractErrorName(raw);
    super(`${fn} was rejected by the contract${name ? `: ${name}` : ''}${name ? '' : ` (${raw.slice(0, 300)})`}`);
    this.name = 'ContractCallError';
    this.contractError = name;
    this.raw = raw;
  }
}

/** Simulate a call that must be rejected by the contract; returns the error name. */
async function expectBlocked(chain, source, fn, args) {
  const sim = await chain.simulate(source, fn, args);
  if (!rpc.Api.isSimulationError(sim)) {
    throw new Error(`expected ${fn} to be rejected, but the simulation succeeded`);
  }
  const name = contractErrorName(sim.error) ?? sim.error;
  return { name, raw: sim.error };
}

function txLine(label, hash) {
  console.log(`   ↳ ${label}: ${hash}`);
  console.log(`     ${txUrl(hash)}`);
}

// ---------------------------------------------------------------------------
// demo
// ---------------------------------------------------------------------------

async function commandDemo() {
  const chain = new Chain({});
  const contractId = chain.contractId;
  const txLog = [];

  console.log('OrbitGuard testnet demo');
  console.log('=======================');
  console.log(`Contract : ${contractId}`);
  console.log(`Explorer : ${contractUrl(contractId)}`);
  console.log(`RPC      : ${chain.rpcUrl}`);
  console.log('');
  console.log('Creating three throwaway testnet keys (owner, agent, merchant) and funding');
  console.log('them with friendbot. Their secrets stay in memory and are never printed.');
  console.log('');

  const owner = Keypair.random();
  const agent = Keypair.random();
  const merchant = Keypair.random();
  const now = Math.floor(Date.now() / 1000);

  for (const [role, kp] of [['owner', owner], ['agent', agent], ['merchant', merchant]]) {
    await chain.fund(kp.publicKey());
    await chain.waitForAccount(kp.publicKey());
    console.log(`  ${role.padEnd(8)} ${kp.publicKey()}`);
  }
  console.log('');

  const tokenId = await chain.tokenId(owner.publicKey());
  console.log(`Vault asset (SAC): ${tokenId}`);
  console.log('');

  const policy = () => chain.read(owner.publicKey(), 'get_policy', [addr(agent.publicKey())]);
  const remaining = () => chain.read(owner.publicKey(), 'remaining', [addr(agent.publicKey())]);
  const vaultBalance = () => chain.read(owner.publicKey(), 'balance', [addr(owner.publicKey())]);
  const canPay = (xlm) =>
    chain.read(owner.publicKey(), 'can_pay', [addr(agent.publicKey()), addr(merchant.publicKey()), i128(toStroops(xlm))]);

  // The merchant starts with its own friendbot balance, so payments are checked as a delta.
  const merchantStart = await chain.tokenBalance(owner.publicKey(), merchant.publicKey());
  const merchantReceived = async () =>
    (await chain.tokenBalance(owner.publicKey(), merchant.publicKey())) - merchantStart;

  // 1. Owner deposits 100 XLM into their vault balance.
  console.log('1) Owner deposits 100 XLM into the vault');
  let r = await chain.invoke(owner, 'deposit', [addr(owner.publicKey()), i128(toStroops('100'))]);
  txLog.push({ step: 'deposit 100 XLM', hash: r.hash });
  txLine('deposit', r.hash);
  assert.equal(await vaultBalance(), toStroops('100'));
  console.log(`   vault balance: ${formatXlm(await vaultBalance())}`);
  console.log('');

  // 2. Owner allow-lists the merchant.
  console.log('2) Owner allow-lists the merchant');
  r = await chain.invoke(owner, 'set_merchant', [addr(owner.publicKey()), addr(merchant.publicKey()), bool(true)]);
  txLog.push({ step: 'set_merchant allowed=true', hash: r.hash });
  txLine('set_merchant', r.hash);
  assert.equal(await chain.read(owner.publicKey(), 'is_merchant_allowed', [addr(owner.publicKey()), addr(merchant.publicKey())]), true);
  console.log('   merchant allowed: true');
  console.log('');

  // 3. Owner grants the agent a scoped policy: 10 XLM per call, 20 XLM per hour, 1 day.
  console.log('3) Owner grants the agent a policy: 10 XLM per call, 20 XLM per rolling hour, expires in 24h');
  const expiresAt = now + 86400;
  r = await chain.invoke(owner, 'set_policy', [
    addr(owner.publicKey()),
    addr(agent.publicKey()),
    i128(toStroops('10')),
    i128(toStroops('20')),
    u64(3600),
    u64(expiresAt),
  ]);
  txLog.push({ step: 'set_policy 10/tx 20/hour', hash: r.hash });
  txLine('set_policy', r.hash);
  let p = await policy();
  assert.equal(p.per_tx_limit, toStroops('10'));
  assert.equal(p.window_limit, toStroops('20'));
  assert.equal(p.spent_in_window, 0n);
  assert.equal(await remaining(), toStroops('20'));
  console.log(`   policy: per-tx ${formatXlm(p.per_tx_limit)}, window ${formatXlm(p.window_limit)} / ${p.window_secs}s, spent ${formatXlm(p.spent_in_window)}`);
  console.log(`   remaining this window: ${formatXlm(await remaining())}`);
  console.log('');

  // 4. Dry-run before spending.
  console.log('4) Agent dry-runs can_pay for 5 XLM (free simulation, no transaction)');
  assert.equal(await canPay('5'), true);
  console.log('   can_pay(5 XLM) -> true');
  console.log('');

  // 5. Agent pays 5 XLM.
  console.log('5) Agent pays the merchant 5 XLM');
  r = await chain.invoke(agent, 'pay', [addr(agent.publicKey()), addr(merchant.publicKey()), i128(toStroops('5'))]);
  txLog.push({ step: 'pay 5 XLM', hash: r.hash });
  txLine('pay', r.hash);
  assert.equal(await vaultBalance(), toStroops('95'));
  assert.equal(await merchantReceived(), toStroops('5'));
  assert.equal(await remaining(), toStroops('15'));
  p = await policy();
  assert.equal(p.spent_in_window, toStroops('5'));
  console.log(`   merchant received 5 XLM, vault balance 95 XLM, spent this hour ${formatXlm(p.spent_in_window)}, remaining ${formatXlm(await remaining())}`);
  console.log('');

  // 6. Over the per-transaction limit: rejected by the contract.
  console.log('6) Agent tries 11 XLM in one call (over the 10 XLM per-tx limit)');
  assert.equal(await canPay('11'), false);
  let blocked = await expectBlocked(chain, owner.publicKey(), 'pay', [addr(agent.publicKey()), addr(merchant.publicKey()), i128(toStroops('11'))]);
  assert.equal(blocked.name, 'ExceedsPerTxLimit');
  console.log(`   rejected by contract: ${blocked.name}`);
  console.log('');

  // 7. Agent pays 10 XLM: 15 of 20 XLM of the hourly budget is now used.
  console.log('7) Agent pays 10 XLM (total 15 of 20 XLM this hour)');
  r = await chain.invoke(agent, 'pay', [addr(agent.publicKey()), addr(merchant.publicKey()), i128(toStroops('10'))]);
  txLog.push({ step: 'pay 10 XLM', hash: r.hash });
  txLine('pay', r.hash);
  assert.equal(await vaultBalance(), toStroops('85'));
  assert.equal(await merchantReceived(), toStroops('15'));
  assert.equal(await remaining(), toStroops('5'));
  console.log(`   merchant total 15 XLM, vault balance 85 XLM, remaining ${formatXlm(await remaining())}`);
  console.log('');

  // 8. 6 XLM would fit the per-tx limit but breaks the hourly window.
  console.log('8) Agent tries 6 XLM (within per-tx limit, but over the 20 XLM hourly window)');
  assert.equal(await canPay('6'), false);
  blocked = await expectBlocked(chain, owner.publicKey(), 'pay', [addr(agent.publicKey()), addr(merchant.publicKey()), i128(toStroops('6'))]);
  assert.equal(blocked.name, 'ExceedsWindowLimit');
  console.log(`   rejected by contract: ${blocked.name}`);
  console.log('');

  // 9. Agent spends the last 5 XLM of the window.
  console.log('9) Agent pays the last 5 XLM of the window');
  r = await chain.invoke(agent, 'pay', [addr(agent.publicKey()), addr(merchant.publicKey()), i128(toStroops('5'))]);
  txLog.push({ step: 'pay 5 XLM', hash: r.hash });
  txLine('pay', r.hash);
  assert.equal(await vaultBalance(), toStroops('80'));
  assert.equal(await merchantReceived(), toStroops('20'));
  assert.equal(await remaining(), 0n);
  p = await policy();
  assert.equal(p.spent_in_window, toStroops('20'));
  console.log(`   merchant total 20 XLM, vault balance 80 XLM, remaining ${formatXlm(await remaining())}`);
  console.log('');

  // 10. Owner revokes: the agent key is now powerless, even though it still holds funds.
  console.log('10) Owner revokes the agent policy, then the agent tries 1 XLM');
  r = await chain.invoke(owner, 'revoke', [addr(owner.publicKey()), addr(agent.publicKey())]);
  txLog.push({ step: 'revoke agent', hash: r.hash });
  txLine('revoke', r.hash);
  p = await policy();
  assert.equal(p.active, false);
  assert.equal(await remaining(), 0n);
  blocked = await expectBlocked(chain, owner.publicKey(), 'pay', [addr(agent.publicKey()), addr(merchant.publicKey()), i128(toStroops('1'))]);
  assert.equal(blocked.name, 'PolicyInactive');
  console.log(`   policy active: false, remaining: ${formatXlm(await remaining())}`);
  console.log(`   pay after revoke rejected by contract: ${blocked.name}`);
  console.log('');

  // 11. Owner withdraws the remaining 80 XLM.
  console.log('11) Owner withdraws the remaining 80 XLM from the vault');
  r = await chain.invoke(owner, 'withdraw', [addr(owner.publicKey()), addr(owner.publicKey()), i128(toStroops('80'))]);
  txLog.push({ step: 'withdraw 80 XLM', hash: r.hash });
  txLine('withdraw', r.hash);
  assert.equal(await vaultBalance(), 0n);
  console.log(`   vault balance: ${formatXlm(await vaultBalance())}`);
  console.log('');

  console.log('✅ DEMO PASSED — every on-chain read matched the expected value.');
  console.log('');
  console.log(`Contract: ${contractId}`);
  console.log(`          ${contractUrl(contractId)}`);
  console.log(`Accounts: owner    ${owner.publicKey()}`);
  console.log(`          agent    ${agent.publicKey()}`);
  console.log(`          merchant ${merchant.publicKey()}`);
  console.log('');
  console.log('Transactions (all real, on Stellar testnet):');
  txLog.forEach((t, i) => {
    console.log(`  ${String(i + 1).padStart(2)}. ${t.step}`);
    console.log(`      ${txUrl(t.hash)}`);
  });
}

// ---------------------------------------------------------------------------
// Non-demo commands
// ---------------------------------------------------------------------------

function keypairFromEnv(varName, role) {
  const secret = process.env[varName];
  if (!secret) {
    throw new Error(`Missing ${varName}: set it to the ${role} secret key (S...) to use this command`);
  }
  const kp = Keypair.fromSecret(secret.trim());
  return kp;
}

function requireSource(flags) {
  const source = flags.source || process.env.ORBITGUARD_SOURCE;
  if (!source || !/^G[A-Z2-7]{55}$/.test(source)) {
    throw new Error('This read command needs a funded source account for simulation: pass --source <G...> or set ORBITGUARD_SOURCE');
  }
  return source;
}

async function commandStatus(positional, flags) {
  const [owner, agent] = positional;
  if (!owner || !agent) throw new Error('Usage: status <owner> <agent> --source <G...>');
  const chain = new Chain({});
  const source = requireSource(flags);
  const [balance, paused, policy, remaining, total, allowed] = await Promise.all([
    chain.read(source, 'balance', [addr(owner)]),
    chain.read(source, 'is_paused', [addr(owner)]),
    chain.read(source, 'get_policy', [addr(agent)]),
    chain.read(source, 'remaining', [addr(agent)]),
    chain.read(source, 'total_balance', []),
    chain.read(source, 'is_merchant_allowed', [addr(owner), addr(agent)]),
  ]);
  const report = {
    contract: chain.contractId,
    owner,
    agent,
    ownerBalanceXlm: formatXlm(balance),
    ownerPaused: paused,
    totalContractBalanceXlm: formatXlm(total),
    policy: policy
      ? {
          owner: policy.owner,
          perTxXlm: formatXlm(policy.per_tx_limit),
          windowXlm: formatXlm(policy.window_limit),
          windowSecs: Number(policy.window_secs),
          spentInWindowXlm: formatXlm(policy.spent_in_window),
          expiresAt: Number(policy.expires_at),
          active: policy.active,
        }
      : null,
    agentRemainingXlm: formatXlm(remaining),
    merchantAllowlisted: allowed,
  };
  if (flags.json) {
    console.log(JSON.stringify(report, null, 2));
    return;
  }
  console.log(`Contract        ${report.contract}`);
  console.log(`Owner           ${owner}`);
  console.log(`  vault balance ${report.ownerBalanceXlm}`);
  console.log(`  paused        ${report.ownerPaused}`);
  console.log(`Agent           ${agent}`);
  if (report.policy) {
    console.log(`  policy        ${report.policy.perTxXlm} per tx, ${report.policy.windowXlm} per ${report.policy.windowSecs}s, spent ${report.policy.spentInWindowXlm}, active ${report.policy.active}, expires ${new Date(report.policy.expiresAt * 1000).toISOString()}`);
  } else {
    console.log('  policy        none');
  }
  console.log(`  remaining     ${report.agentRemainingXlm}`);
  console.log(`Contract total  ${report.totalContractBalanceXlm}`);
}

async function commandCanPay(positional, flags) {
  const [agent, merchant, xlm] = positional;
  if (!agent || !merchant || !xlm) throw new Error('Usage: can-pay <agent> <merchant> <xlm> --source <G...>');
  const chain = new Chain({});
  const source = requireSource(flags);
  const ok = await chain.read(source, 'can_pay', [addr(agent), addr(merchant), i128(toStroops(xlm))]);
  console.log(`can_pay: ${ok}`);
  process.exitCode = ok ? 0 : 2;
}

async function commandOwner(positional) {
  const [sub, ...rest] = positional;
  const owner = keypairFromEnv('ORBITGUARD_OWNER_SECRET', 'owner');
  const chain = new Chain({});
  const me = owner.publicKey();

  switch (sub) {
    case 'deposit': {
      const [xlm] = rest;
      if (!xlm) throw new Error('Usage: deposit <xlm>');
      const r = await chain.invoke(owner, 'deposit', [addr(me), i128(toStroops(xlm))]);
      console.log(`deposited ${xlm} XLM`);
      txLine('deposit', r.hash);
      return;
    }
    case 'withdraw': {
      const [to, xlm] = rest;
      if (!to || !xlm) throw new Error('Usage: withdraw <to> <xlm>');
      const r = await chain.invoke(owner, 'withdraw', [addr(me), addr(to), i128(toStroops(xlm))]);
      console.log(`withdrew ${xlm} XLM to ${to}`);
      txLine('withdraw', r.hash);
      return;
    }
    case 'set-merchant': {
      const [merchant, allowed] = rest;
      if (!merchant || !['true', 'false'].includes(allowed)) throw new Error('Usage: set-merchant <merchant> <true|false>');
      const r = await chain.invoke(owner, 'set_merchant', [addr(me), addr(merchant), bool(allowed === 'true')]);
      console.log(`set_merchant ${merchant} allowed=${allowed}`);
      txLine('set_merchant', r.hash);
      return;
    }
    case 'set-policy': {
      const [agent, perTx, windowXlm, windowSecs, expiry] = rest;
      if (!agent || !perTx || !windowXlm || !windowSecs || !expiry) {
        throw new Error('Usage: set-policy <agent> <perTxXlm> <windowXlm> <windowSecs> <expiry (24h | ISO | unix)>');
      }
      const expiresAt = parseExpiry(expiry);
      const r = await chain.invoke(owner, 'set_policy', [
        addr(me),
        addr(agent),
        i128(toStroops(perTx)),
        i128(toStroops(windowXlm)),
        u64(Number(windowSecs)),
        u64(expiresAt),
      ]);
      console.log(`set_policy agent=${agent} perTx=${perTx} XLM window=${windowXlm} XLM/${windowSecs}s expires=${new Date(expiresAt * 1000).toISOString()}`);
      txLine('set_policy', r.hash);
      return;
    }
    case 'revoke': {
      const [agent] = rest;
      if (!agent) throw new Error('Usage: revoke <agent>');
      const r = await chain.invoke(owner, 'revoke', [addr(me), addr(agent)]);
      console.log(`revoked agent ${agent}`);
      txLine('revoke', r.hash);
      return;
    }
    case 'pause': {
      const [paused] = rest;
      if (!['true', 'false'].includes(paused)) throw new Error('Usage: pause <true|false>');
      const r = await chain.invoke(owner, 'set_paused', [addr(me), bool(paused === 'true')]);
      console.log(`paused=${paused}`);
      txLine('set_paused', r.hash);
      return;
    }
    default:
      throw new Error(`Unknown owner command "${sub}". Try: demo, status, can-pay, deposit, withdraw, set-merchant, set-policy, revoke, pause, pay`);
  }
}

async function commandPay(positional) {
  const [merchant, xlm] = positional;
  if (!merchant || !xlm) throw new Error('Usage: pay <merchant> <xlm> (env ORBITGUARD_AGENT_SECRET)');
  const agent = keypairFromEnv('ORBITGUARD_AGENT_SECRET', 'agent');
  const chain = new Chain({});
  const ok = await chain.read(agent.publicKey(), 'can_pay', [addr(agent.publicKey()), addr(merchant), i128(toStroops(xlm))]);
  if (!ok) {
    const sim = await chain.simulate(agent.publicKey(), 'pay', [addr(agent.publicKey()), addr(merchant), i128(toStroops(xlm))]);
    const name = contractErrorName(sim.error) ?? sim.error ?? 'policy check failed';
    throw new Error(`pay would be rejected by the contract: ${name}`);
  }
  const r = await chain.invoke(agent, 'pay', [addr(agent.publicKey()), addr(merchant), i128(toStroops(xlm))]);
  console.log(`paid ${xlm} XLM from agent ${short(agent.publicKey())} to ${merchant}`);
  txLine('pay', r.hash);
}

function usage() {
  console.log(`OrbitGuard CLI — spending-policy vault for AI agents on Stellar testnet

  demo                                  run the full self-contained testnet demo (no secrets needed)
  status <owner> <agent> --source <G>   show vault balance, policy and remaining budget
  can-pay <agent> <merchant> <xlm> --source <G>   free dry-run of a payment
  deposit <xlm>                         deposit into your vault balance   [ORBITGUARD_OWNER_SECRET]
  withdraw <to> <xlm>                   withdraw from your vault balance  [ORBITGUARD_OWNER_SECRET]
  set-merchant <merchant> <true|false>  allow-list a merchant             [ORBITGUARD_OWNER_SECRET]
  set-policy <agent> <perTx> <window> <windowSecs> <expiry>
                                        grant an agent a scoped budget    [ORBITGUARD_OWNER_SECRET]
  revoke <agent>                        revoke an agent policy            [ORBITGUARD_OWNER_SECRET]
  pause <true|false>                    pause / resume your agents' pay   [ORBITGUARD_OWNER_SECRET]
  pay <merchant> <xlm>                  pay from an agent key             [ORBITGUARD_AGENT_SECRET]

Environment: ORBITGUARD_CONTRACT, ORBITGUARD_RPC_URL, ORBITGUARD_SOURCE,
             ORBITGUARD_OWNER_SECRET, ORBITGUARD_AGENT_SECRET (secrets are never printed).`);
}

function parseArgv(argv) {
  const positional = [];
  const flags = {};
  for (let i = 0; i < argv.length; i++) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      if (key.includes('=')) {
        const [k, ...v] = key.split('=');
        flags[k] = v.join('=');
      } else if (i + 1 < argv.length && !argv[i + 1].startsWith('--')) {
        flags[key] = argv[++i];
      } else {
        flags[key] = true;
      }
    } else {
      positional.push(token);
    }
  }
  return { positional, flags };
}

async function main() {
  const { positional, flags } = parseArgv(process.argv.slice(2));
  const [command = 'help', ...rest] = positional;
  switch (command) {
    case 'demo':
      await commandDemo();
      break;
    case 'status':
      await commandStatus(rest, flags);
      break;
    case 'can-pay':
      await commandCanPay(rest, flags);
      break;
    case 'pay':
      await commandPay(rest);
      break;
    case 'deposit':
    case 'withdraw':
    case 'set-merchant':
    case 'set-policy':
    case 'revoke':
    case 'pause':
      await commandOwner([command, ...rest]);
      break;
    case 'help':
    case '--help':
    case '-h':
      usage();
      break;
    default:
      usage();
      process.exitCode = 1;
  }
}

const isDirectRun = process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url;
if (isDirectRun) {
  main().catch((err) => {
    console.error(`\n❌ ${err.message}`);
    if (process.env.ORBITGUARD_DEBUG) console.error(err);
    process.exitCode = 1;
  });
}
