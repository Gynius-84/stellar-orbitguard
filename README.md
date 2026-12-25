# OrbitGuard

**An on-chain spending-policy vault for AI agents on Stellar.**

OrbitGuard is a Soroban smart contract (plus a Node CLI and a self-contained testnet demo)
that lets an owner keep funds in a vault and hand an AI agent a *scoped* budget instead of
a funded wallet: per-transaction limit, rolling-window budget, merchant allow-list, expiry,
instant revoke and a pause switch — all enforced by the contract, not by a backend.

- License: MIT
- Runs on **Stellar testnet** today, with real transactions linked below.
- No admin key over user funds, no backend, no database, no paid services.

---

## The problem

AI agents increasingly pay for things on their own: pay-per-call APIs (x402, MPP), data
purchases, compute, marketplace checkouts. The usual shortcut is to give the agent a key
to a wallet with some balance. That key usually sits in a config file, an MCP server or a
prompt-injected agent loop — so a single leak or bug can drain the entire wallet, and
there is no way to say *"this agent may spend at most 20 XLM per hour, only at these two
merchants, only until Friday"*.

Putting a small balance in a separate wallet is coarse and still drains completely. A
prepaid API key is centralised and cannot hold or pay on-chain assets.

## What OrbitGuard does

One deployed contract serves many owners (multi-tenant). Each owner:

1. **Deposits** a Stellar asset (native XLM SAC or any SAC token) and gets an internal
   vault balance credited to their address.
2. **Allow-lists merchants** for their own vault (per-owner list).
3. **Grants an agent key a policy**: max per call, max per rolling window (seconds),
   expiry timestamp. Setting a new policy resets the window.
4. Keeps working normally until they **revoke** the agent, **pause** all their agents, or
   **withdraw** their funds — at any time, without the agent's cooperation.

An agent holding a policy can only call `pay(agent, merchant, amount)`. The contract checks,
in order: amount > 0 → policy exists → policy active → owner not paused → not expired →
merchant allow-listed → amount ≤ per-tx limit → amount fits the rolling window → owner's
vault balance covers it. If any check fails the transaction reverts with a typed error.
On success the owner's balance is debited, the merchant is paid directly in the SAC token,
the window counter is updated and a `Paid` event is emitted.

The agent can call `can_pay(...)` for a free dry-run and `remaining(agent)` to see its
leftover budget before spending a fee on a transaction. Nobody can spend an owner's
balance except the owner (withdraw) and that owner's own policies. An agent key that
leaks can lose at most the remaining window budget, and only to allow-listed merchants.

### Who it is for

- **Developers of AI agents that pay on Stellar** (x402 / MPP clients, MCP servers,
  autonomous shopping or data-buying agents) who want a hard on-chain limit instead of
  trusting the agent's software.
- **Teams running bots or treasury automation** that need bounded, revocable, auditable
  spending keys rather than hot wallets.
- **Anyone who needs programmable allowances** (subscriptions, per-merchant caps,
  time-boxed budgets) without a custodian.

### Contract interface

| Function | Auth | Purpose |
|---|---|---|
| `initialize(admin, token)` | `admin` | One-time setup: bind the vault to one SAC token. No admin powers afterwards. |
| `deposit(owner, amount)` | `owner` | Move tokens into the contract, credit `owner`'s vault balance. |
| `withdraw(owner, to, amount)` | `owner` | Debit `owner`'s balance and send tokens to `to`. |
| `set_merchant(owner, merchant, allowed)` | `owner` | Add/remove a merchant from that owner's allow-list. |
| `set_policy(owner, agent, per_tx_limit, window_limit, window_secs, expires_at)` | `owner` | Grant or replace an agent policy (validates config; an agent can belong to one owner). |
| `revoke(owner, agent)` | `owner` | Deactivate the policy. |
| `set_paused(owner, paused)` | `owner` | Pause/resume all of that owner's agents. Withdrawals still work. |
| `pay(agent, merchant, amount)` | `agent` | Spend within policy; pays the merchant directly. |
| `can_pay(agent, merchant, amount)` | – (view) | Free dry-run of `pay`. |
| `balance(owner)` | – (view) | Owner's credited vault balance. |
| `remaining(agent)` | – (view) | What the agent may still spend right now. |
| `get_policy(agent)` | – (view) | Full policy record, `None` if never set. |
| `is_merchant_allowed(owner, merchant)` | – (view) | Allow-list lookup. |
| `is_paused(owner)` | – (view) | Owner pause flag. |
| `token()`, `total_balance()` | – (view) | Bound SAC address and contract's token balance. |

Errors (`#[contracterror]`): `AlreadyInitialized=1`, `NotInitialized=2`, `Paused=3`,
`PolicyNotFound=4`, `PolicyInactive=5`, `PolicyExpired=6`, `MerchantNotAllowed=7`,
`InvalidAmount=8`, `ExceedsPerTxLimit=9`, `ExceedsWindowLimit=10`, `InvalidConfig=11`,
`InsufficientBalance=12`, `AgentOwnedByOther=13`, `NotPolicyOwner=14`.

Events: `Initialized`, `Deposited`, `Withdrawn`, `PolicySet`, `PolicyRevoked`,
`MerchantSet`, `PauseSet`, `Paid` (topics: `agent`, `merchant`; data: `owner`, `amount`,
`spent_in_window`, `window_start`).

---

## Live on Stellar testnet

Deployed **2026-12-25** during the Stellar Hacks: Full Orbit hackathon, with Stellar CLI 30.1.0.

| Item | Value |
|---|---|
| Contract ID | `CAGNFZYWTOT3UEBX24MNI4KHX7VKFARTH2HJPATW74OKEZUN7U6RT3RO` |
| Explorer | https://stellar.expert/explorer/testnet/contract/CAGNFZYWTOT3UEBX24MNI4KHX7VKFARTH2HJPATW74OKEZUN7U6RT3RO |
| Vault asset | native XLM SAC `CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC` |
| Wasm hash | `fba77a8826eedae5704d5c51a7399fa2b0e51dc1f431cc3bc428ce34033f9143` (sha256 of `target/wasm32v1-none/release/orbitguard.wasm`) |
| Wasm size | 14,619 bytes |

Deployment transactions (all `successful: true` per Horizon):

| Step | Tx hash | Explorer |
|---|---|---|
| Upload wasm | `8c794bac3752756d8abaa7af8283a82703869502c9b17dd72b753b664875d86a` | https://stellar.expert/explorer/testnet/tx/8c794bac3752756d8abaa7af8283a82703869502c9b17dd72b753b664875d86a |
| Deploy contract | `14b01fa991785f0d943d988245d632b56d2aa0340c9a143f56dff3fb6c7798f4` | https://stellar.expert/explorer/testnet/tx/14b01fa991785f0d943d988245d632b56d2aa0340c9a143f56dff3fb6c7798f4 |
| `initialize(deployer, XLM SAC)` | `ea68abeba98368757fe2b15262411893746a0d761f0d81c8a2a603e3e6c755ed` | https://stellar.expert/explorer/testnet/tx/ea68abeba98368757fe2b15262411893746a0d761f0d81c8a2a603e3e6c755ed |

One full `npm run demo` run against that contract (8 real transactions; owner
`GDH5CDIH6O5PZXCVNU4QNZ2THNVESQIQVFJITCBNT2BT77TGLK2DRYOK`, agent
`GC2KV2TEA4B5GJ2MKF2TOEI2UADTJFQSELENGSAXEHWLJULRSJ7AFFZD`, merchant
`GDUOOAGBYZI7V6MJBRGSGL36VHUVHB5V7BCMALGUK3SLEIDEC53SSBA7` — all throwaway testnet keys):

| # | Step | Tx hash |
|---|---|---|
| 1 | `deposit` owner 100 XLM | `f3e558d3102f2bac5904c266e0dbe827cf2983b153b2f0e79e902fe7818481a7` |
| 2 | `set_merchant` owner → merchant | `90cdffc0067c9014c3aa7fb7dcf52e552aff0129155aa1fe1a64d656c7bca480` |
| 3 | `set_policy` agent: 10 XLM/tx, 20 XLM/hour, 24h expiry | `cf24db6046c104b47ace1a4d860357bd1ebad3b44985752cd4ca01963fd0a5a8` |
| 4 | `pay` agent → merchant 5 XLM | `8170fc25e955973b806875719f594f05ce222c1b97c44107624ce341e7b3f1eb` |
| 5 | `pay` agent → merchant 10 XLM | `aeecc5f980dab439e136ccb233e226883fdb5784277eeaad694f82d7ac54d22c` |
| 6 | `pay` agent → merchant 5 XLM (window exhausted) | `486e94f7c8935e7d1204c5ac0087ab61c47aa80c76e4eaee957947f23b6b1575` |
| 7 | `revoke` agent | `1be542161a87c20ccc89bcfdd6f44549b6723067985f1dc679d878ac99da7f71` |
| 8 | `withdraw` owner 80 XLM | `65e034d157fbdde4e655d002376502c53102a442fa19b7a53dc2a44c9e928d8d` |

Each link follows the pattern `https://stellar.expert/explorer/testnet/tx/<hash>`; the same
hashes can be checked on Horizon at `https://horizon-testnet.stellar.org/transactions/<hash>`.

Between steps 3 and 7 the demo also proves the *rejections* (11 XLM per call →
`ExceedsPerTxLimit`; 6 XLM when only 5 XLM of window is left → `ExceedsWindowLimit`;
1 XLM after `revoke` → `PolicyInactive`). Rejections are shown via simulation, so they
cost no transaction; the contract logic itself is covered by the unit tests below.

---

## How to run

Prerequisite: **Node.js ≥ 22.12** (developed and tested on Node 24.21.0). Nothing else.
No wallet, no secret, no environment variable, no Stellar CLI is needed for the demo — it
creates throwaway keys and funds them from the free Stellar testnet friendbot.

**One command**, from the repository root:

```bash
npm install && npm run demo
```

The demo takes about one minute (11 steps, 8 real transactions on Stellar testnet,
~8-15s per transaction). It prints every address, transaction hash and explorer link,
reads the state back after each step and fails loudly if anything does not match.

<details>
<summary>What the demo does, step by step</summary>

1. Generates ephemeral `owner`, `agent`, `merchant` keys (secrets never printed) and
   funds them via friendbot.
2. Owner deposits 100 XLM into the vault → reads back balance 100 XLM.
3. Owner allow-lists the merchant.
4. Owner grants the agent: 10 XLM per call, 20 XLM per rolling hour, 24h expiry.
5. Agent calls `can_pay(5 XLM)` (free dry-run) → true.
6. Agent pays 5 XLM → merchant's token balance +5 XLM, owner balance 95 XLM, remaining 15 XLM.
7. Agent tries 11 XLM → contract rejects: `ExceedsPerTxLimit`.
8. Agent pays 10 XLM → remaining 5 XLM.
9. Agent tries 6 XLM → contract rejects: `ExceedsWindowLimit`.
10. Agent pays 5 XLM → remaining 0 XLM.
11. Owner revokes the agent; agent tries 1 XLM → contract rejects: `PolicyInactive`.
12. Owner withdraws the remaining 80 XLM → vault balance 0 XLM.
13. Prints `✅ DEMO PASSED` and a summary of the 8 transactions with explorer links.

</details>

### Environment variables

All optional. Nothing secret is required for the demo or the tests.

| Variable | Used by | Meaning |
|---|---|---|
| `ORBITGUARD_CONTRACT` | CLI/demo | Contract ID to talk to. Defaults to the deployed testnet instance above. |
| `ORBITGUARD_RPC_URL` | CLI/demo | Soroban RPC endpoint. Default `https://soroban-testnet.stellar.org`. |
| `ORBITGUARD_SOURCE` | `status`, `can-pay` | Funded `G...` account used as the simulation source for read calls (alternative to `--source`). |
| `ORBITGUARD_OWNER_SECRET` | owner commands | `S...` secret of the vault owner. Read from the environment only, never printed, never from flags. |
| `ORBITGUARD_AGENT_SECRET` | `pay` | `S...` secret of the agent key. Read from the environment only. |

There is no `.env` file in the repo and no example secret to fill in. Never commit real
keys; `.gitignore` already excludes `.env*`, `*.secret`, `*.pem`, `*.key`.

### Using the CLI with your own keys (optional)

```bash
export ORBITGUARD_OWNER_SECRET=...        # testnet key funded via friendbot
export ORBITGUARD_SOURCE=G...             # any funded testnet account (for reads)

node cli/orbitguard.mjs deposit 50
node cli/orbitguard.mjs set-merchant G<MERCHANT> true
node cli/orbitguard.mjs set-policy G<AGENT> 5 20 3600 24h     # 5/tx, 20 per 3600s, expires in 24h

export ORBITGUARD_AGENT_SECRET=...
node cli/orbitguard.mjs pay G<MERCHANT> 3

node cli/orbitguard.mjs status G<OWNER> G<AGENT> --source G<ANY_FUNDED>
node cli/orbitguard.mjs can-pay G<AGENT> G<MERCHANT> 3 --source G<ANY_FUNDED>
node cli/orbitguard.mjs revoke G<AGENT>
```

`set-policy` accepts expiry as a relative duration (`24h`, `30m`, `2d`), a unix timestamp
or an ISO-8601 date. Amounts are XLM strings with at most 7 decimals.

---

## Tests

Both suites need no network and no secrets.

```bash
npm test                 # Node: CLI helpers and error decoding — 11 tests
npm run test:contract    # Rust: Soroban contract unit tests — 19 tests (runs `cargo test`)
```

Contract tests cover: initialisation and double-init guard, deposit/withdraw and balance
accounting, auth on every entry point (owner-only calls and agent-only `pay`), per-tx limit,
window limit, window rollover reset, expiry, revoke, pause (payments blocked, withdrawals
still allowed), insufficient vault balance, policy config validation, the non-mutating
`can_pay` dry-run, and multi-tenant isolation (tenants cannot touch each other's balance,
policies, allow-list or pause flag).

### Rebuilding the contract from source

Requires Rust (stable) + `wasm32v1-none` target + Stellar CLI ≥ 30.1.0:

```bash
rustup target add wasm32v1-none
stellar contract build          # writes target/wasm32v1-none/release/orbitguard.wasm
cargo test                      # 19 contract tests
```

The committed source reproduces a wasm with the same behaviour as the deployed instance;
new builds may differ byte-wise across toolchain patch versions. To deploy your own
instance: `stellar contract deploy --wasm target/wasm32v1-none/release/orbitguard.wasm --source <key> --network testnet`,
then `stellar contract invoke --id <new_id> --source <key> --network testnet -- initialize --admin <G...> --token CDLZFC3SYJYDZT7K67VZ75HPJVIEUVNIXF47ZG2FB2RMQQVU2HHGCYSC`.

---

## Repository layout

```
contracts/orbitguard/        Soroban contract (Rust, no_std)
  src/lib.rs                 contract: DataKey, Policy, Error, events, OrbitGuard impl
  src/test.rs                19 unit tests using soroban_sdk::testutils
  Cargo.toml
cli/
  orbitguard.mjs             CLI + scripted testnet demo (Node, ESM)
  lib.mjs                    pure helpers (amount parsing, error decoding, explorer URLs)
test/
  lib.test.mjs               11 Node tests (node --test)
package.json                 npm scripts: demo, test, test:contract
Cargo.toml / Cargo.lock      Rust workspace and locked dependencies
LICENSE                      MIT
```

---

## What is finished — and what is not

**Working today (verified on Stellar testnet):**

- Soroban contract with the full policy model, deployed and initialised on testnet
  (contract ID and 3 deployment txs above).
- 19 contract unit tests + 11 Node tests, all passing.
- Node CLI with owner commands, agent `pay`, and read-only `status` / `can-pay`; the CLI
  was used against the deployed instance.
- `npm run demo`: one command, no secrets, 8 real transactions, real state read-backs and
  contract-enforced rejections — the transcript in the table above is from this command.
- Typed contract errors, events on every state change, TTL bumping for instance and
  persistent storage.

**Not done (honest list):**

- **No web UI / dashboard.** The product is a contract + CLI; there is no browser frontend.
- **No MCP server or x402/MPP HTTP integration yet.** The intended integration points are
  an MCP tool and an x402 client that signs `pay` calls; neither is written. Agents today
  use the CLI or `@stellar/stellar-sdk` directly against the contract.
- **Not published to npm**; the CLI runs from the checkout (`node cli/orbitguard.mjs`).
- **One asset per deployment.** The SAC token is bound at `initialize`; supporting several
  assets in one contract is not implemented (deploy another instance per asset).
- **Rolling window is fixed windows per policy**, starting at the policy's `window_start`
  and resetting when it elapses; it is not a true sliding window per transaction.
- **No admin/emergency power**: by design there is no global pause; each owner can pause
  only their own agents.
- **Not audited.** Testnet-only code; do not put real funds on it without an audit.
- **Demo leaves dust on testnet**: each run leaves the ephemeral accounts with their
  friendbot balances and the merchant's received XLM; ephemeral secrets are discarded.
- Only the happy path of the CLI is exercised in the demo; `withdraw` to arbitrary
  addresses, multi-asset vaults and dozens of concurrent agents were not load-tested.
- `npm audit` reports 2 high-severity advisories in `axios`, a transitive dependency of
  `@stellar/stellar-sdk@17.4.0` (GHSA-26pv-57r2-4g6r); the only offered fix downgrades
  the SDK to a breaking major version, so it was not applied. The CLI uses that dependency
  only against the fixed testnet RPC URL.

## Security notes

- All checks happen inside the contract, so they hold regardless of which wallet, script,
  MCP server or framework holds the agent key.
- The contract is **custodial per owner in the technical sense**: tokens sit in the
  contract and are credited to an internal per-owner balance; the owner's key can withdraw
  the whole balance at any time. The owner cannot withdraw another owner's balance, and no
  third party (including the deployer) has any admin function after `initialize`.
- Auth uses Soroban's native `require_auth`: `pay` needs the agent's signature; every
  owner function needs the owner's signature; `deposit` needs the depositor's.
- An agent that is revoked or expired cannot pay, even though its key still exists; the
  owner does not need to move funds to stop it.
- Known trade-off: an agent calling `pay` must pay the Stellar transaction fee from its
  own XLM balance (small on testnet); the demo funds the agent with friendbot.
- Testnet only; no mainnet deployment was made and no real-value keys were used.

## License

MIT — see [LICENSE](LICENSE).
