#![no_std]
//! OrbitGuard — an on-chain spending-policy vault for AI agents on Stellar.
//!
//! One deployed contract serves many owners (multi-tenant). Each owner deposits a
//! Stellar asset (native XLM or any SAC token) and gets an internal balance, then
//! grants scoped budgets to agent keys. An agent can only pay allow-listed merchants,
//! only up to a per-transaction limit and a rolling-window budget, and only until the
//! policy expires. The owner can revoke a policy, pause their agents or withdraw at
//! any time — and nobody else can touch that owner's balance or policies.
//!
//! Limits, allow-lists and spend accounting are enforced by this contract, so they
//! hold no matter which wallet, MCP server or x402/MPP client holds the agent key.

use soroban_sdk::{
    contract, contracterror, contractevent, contractimpl, contracttype, token, Address, Env,
};

/// Ledger bump settings (ledger close time is ~5s -> 17_280 ledgers is ~1 day).
const BUMP_THRESHOLD: u32 = 17_280;
const BUMP_EXTEND: u32 = 518_400;

#[contracttype]
#[derive(Clone)]
pub enum DataKey {
    Token,
    Balance(Address),
    Paused(Address),
    /// Spending policy, keyed by the agent address.
    Policy(Address),
    /// Merchant allow-list entry, keyed by (owner, merchant).
    Merchant(Address, Address),
}

/// A spending policy granted by `owner` to one agent key. Amounts are token base
/// units (stroops for XLM, 10^7 per unit).
#[contracttype]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Policy {
    /// The account whose vault balance this agent may spend.
    pub owner: Address,
    /// Maximum amount for a single `pay` call.
    pub per_tx_limit: i128,
    /// Maximum amount the agent may spend inside one rolling window.
    pub window_limit: i128,
    /// Length of the rolling window in seconds.
    pub window_secs: u64,
    /// Start of the current window (ledger timestamp, seconds).
    pub window_start: u64,
    /// Amount already spent inside the current window.
    pub spent_in_window: i128,
    /// Unix timestamp (seconds) after which the policy stops working.
    pub expires_at: u64,
    /// `false` once the owner revoked the policy.
    pub active: bool,
}

#[contracterror]
#[derive(Copy, Clone, Debug, Eq, PartialEq, PartialOrd, Ord)]
#[repr(u32)]
pub enum Error {
    AlreadyInitialized = 1,
    NotInitialized = 2,
    Paused = 3,
    PolicyNotFound = 4,
    PolicyInactive = 5,
    PolicyExpired = 6,
    MerchantNotAllowed = 7,
    InvalidAmount = 8,
    ExceedsPerTxLimit = 9,
    ExceedsWindowLimit = 10,
    InvalidConfig = 11,
    InsufficientBalance = 12,
    AgentOwnedByOther = 13,
    NotPolicyOwner = 14,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Initialized {
    #[topic]
    pub admin: Address,
    pub token: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Deposited {
    #[topic]
    pub owner: Address,
    pub amount: i128,
    pub balance: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Withdrawn {
    #[topic]
    pub owner: Address,
    #[topic]
    pub to: Address,
    pub amount: i128,
    pub balance: i128,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicySet {
    #[topic]
    pub owner: Address,
    #[topic]
    pub agent: Address,
    pub per_tx_limit: i128,
    pub window_limit: i128,
    pub window_secs: u64,
    pub expires_at: u64,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PolicyRevoked {
    #[topic]
    pub owner: Address,
    #[topic]
    pub agent: Address,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct MerchantSet {
    #[topic]
    pub owner: Address,
    #[topic]
    pub merchant: Address,
    pub allowed: bool,
}

#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct PauseSet {
    #[topic]
    pub owner: Address,
    pub paused: bool,
}

/// Emitted on every agent payment: who paid whom, how much, and the window state
/// after the payment. Indexers can sum `amount` per owner/agent/merchant from these.
#[contractevent]
#[derive(Clone, Debug, Eq, PartialEq)]
pub struct Paid {
    #[topic]
    pub agent: Address,
    #[topic]
    pub merchant: Address,
    pub owner: Address,
    pub amount: i128,
    pub spent_in_window: i128,
    pub window_start: u64,
}

fn bump_instance(env: &Env) {
    env.storage().instance().extend_ttl(BUMP_THRESHOLD, BUMP_EXTEND);
}

fn bump_persistent(env: &Env, key: &DataKey) {
    env.storage()
        .persistent()
        .extend_ttl(key, BUMP_THRESHOLD, BUMP_EXTEND);
}

fn balance_of(env: &Env, owner: &Address) -> i128 {
    env.storage()
        .persistent()
        .get(&DataKey::Balance(owner.clone()))
        .unwrap_or(0)
}

fn write_balance(env: &Env, owner: &Address, value: i128) {
    let key = DataKey::Balance(owner.clone());
    env.storage().persistent().set(&key, &value);
    bump_persistent(env, &key);
}

fn is_paused_of(env: &Env, owner: &Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::Paused(owner.clone()))
        .unwrap_or(false)
}

fn merchant_allowed(env: &Env, owner: &Address, merchant: &Address) -> bool {
    env.storage()
        .persistent()
        .get(&DataKey::Merchant(owner.clone(), merchant.clone()))
        .unwrap_or(false)
}

#[contract]
pub struct OrbitGuard;

#[contractimpl]
impl OrbitGuard {
    /// One-time setup, callable once by the deployer. `token` is the SAC address of
    /// the asset the vault holds (for testnet XLM: the native asset contract).
    /// After this, the contract has no admin: each owner governs only their own funds.
    pub fn initialize(env: Env, admin: Address, token: Address) -> Result<(), Error> {
        if env.storage().instance().has(&DataKey::Token) {
            return Err(Error::AlreadyInitialized);
        }
        admin.require_auth();
        env.storage().instance().set(&DataKey::Token, &token);
        bump_instance(&env);
        Initialized { admin, token }.publish(&env);
        Ok(())
    }

    /// SAC address of the asset held by the vault.
    pub fn token(env: Env) -> Result<Address, Error> {
        env.storage()
            .instance()
            .get(&DataKey::Token)
            .ok_or(Error::NotInitialized)
    }

    /// Total amount of tokens the contract holds (all owners combined).
    pub fn total_balance(env: Env) -> Result<i128, Error> {
        let token = Self::token(env.clone())?;
        Ok(token::TokenClient::new(&env, &token).balance(&env.current_contract_address()))
    }

    /// An owner's credited balance inside the vault, in base units.
    pub fn balance(env: Env, owner: Address) -> i128 {
        balance_of(&env, &owner)
    }

    /// Is the owner's agent spending paused?
    pub fn is_paused(env: Env, owner: Address) -> bool {
        is_paused_of(&env, &owner)
    }

    /// Owner funds their own vault balance. Tokens move from `owner` to the contract.
    pub fn deposit(env: Env, owner: Address, amount: i128) -> Result<i128, Error> {
        let token = Self::token(env.clone())?;
        owner.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        token::TokenClient::new(&env, &token).transfer(
            &owner,
            &env.current_contract_address(),
            &amount,
        );
        let balance = balance_of(&env, &owner) + amount;
        write_balance(&env, &owner, balance);
        Deposited {
            owner,
            amount,
            balance,
        }
        .publish(&env);
        Ok(balance)
    }

    /// Owner withdraws from their own vault balance to any address.
    pub fn withdraw(env: Env, owner: Address, to: Address, amount: i128) -> Result<i128, Error> {
        let token = Self::token(env.clone())?;
        owner.require_auth();
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let current = balance_of(&env, &owner);
        if amount > current {
            return Err(Error::InsufficientBalance);
        }
        let balance = current - amount;
        write_balance(&env, &owner, balance);
        token::TokenClient::new(&env, &token).transfer(
            &env.current_contract_address(),
            &to,
            &amount,
        );
        Withdrawn {
            owner,
            to,
            amount,
            balance,
        }
        .publish(&env);
        Ok(balance)
    }

    /// Owner grants (or replaces) a spending policy for `agent`.
    /// An agent can belong to only one owner at a time. Re-setting a policy resets
    /// the rolling window and clears the spent counter.
    pub fn set_policy(
        env: Env,
        owner: Address,
        agent: Address,
        per_tx_limit: i128,
        window_limit: i128,
        window_secs: u64,
        expires_at: u64,
    ) -> Result<Policy, Error> {
        owner.require_auth();
        let now = env.ledger().timestamp();
        if per_tx_limit <= 0
            || window_limit < per_tx_limit
            || window_secs < 60
            || expires_at <= now
        {
            return Err(Error::InvalidConfig);
        }
        let key = DataKey::Policy(agent.clone());
        if let Some(existing) = env.storage().persistent().get::<DataKey, Policy>(&key) {
            if existing.owner != owner {
                return Err(Error::AgentOwnedByOther);
            }
        }
        let policy = Policy {
            owner: owner.clone(),
            per_tx_limit,
            window_limit,
            window_secs,
            window_start: now,
            spent_in_window: 0,
            expires_at,
            active: true,
        };
        env.storage().persistent().set(&key, &policy);
        bump_persistent(&env, &key);
        PolicySet {
            owner,
            agent,
            per_tx_limit,
            window_limit,
            window_secs,
            expires_at,
        }
        .publish(&env);
        Ok(policy)
    }

    /// Owner revokes their agent's policy (keeps the record, sets `active = false`).
    pub fn revoke(env: Env, owner: Address, agent: Address) -> Result<(), Error> {
        owner.require_auth();
        let key = DataKey::Policy(agent.clone());
        let mut policy: Policy = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::PolicyNotFound)?;
        if policy.owner != owner {
            return Err(Error::NotPolicyOwner);
        }
        policy.active = false;
        env.storage().persistent().set(&key, &policy);
        bump_persistent(&env, &key);
        PolicyRevoked { owner, agent }.publish(&env);
        Ok(())
    }

    /// Owner adds or removes a merchant from their own allow-list.
    pub fn set_merchant(
        env: Env,
        owner: Address,
        merchant: Address,
        allowed: bool,
    ) -> Result<(), Error> {
        owner.require_auth();
        let key = DataKey::Merchant(owner.clone(), merchant.clone());
        if allowed {
            env.storage().persistent().set(&key, &true);
            bump_persistent(&env, &key);
        } else {
            env.storage().persistent().remove(&key);
        }
        MerchantSet {
            owner,
            merchant,
            allowed,
        }
        .publish(&env);
        Ok(())
    }

    /// Owner pauses / resumes all of their agents' payments. Deposits and withdrawals
    /// keep working while paused.
    pub fn set_paused(env: Env, owner: Address, paused: bool) -> Result<(), Error> {
        owner.require_auth();
        let key = DataKey::Paused(owner.clone());
        if paused {
            env.storage().persistent().set(&key, &true);
            bump_persistent(&env, &key);
        } else {
            env.storage().persistent().remove(&key);
        }
        PauseSet { owner, paused }.publish(&env);
        Ok(())
    }

    /// Agent pays an allow-listed merchant out of its owner's vault balance.
    /// The agent key must authorise the call; the owner does not need to be online.
    ///
    /// Fails (and the whole transaction reverts) if the owner's vault is paused, the
    /// policy is missing / revoked / expired, the merchant is not allow-listed, the
    /// amount breaks the per-transaction or rolling-window limit, or the owner's
    /// balance is too low.
    pub fn pay(env: Env, agent: Address, merchant: Address, amount: i128) -> Result<(), Error> {
        agent.require_auth();
        let mut policy = Self::evaluate(&env, &agent, &merchant, amount)?;
        let token = Self::token(env.clone())?;

        let owner = policy.owner.clone();
        let balance = balance_of(&env, &owner);
        if amount > balance {
            return Err(Error::InsufficientBalance);
        }
        write_balance(&env, &owner, balance - amount);

        policy.spent_in_window += amount;
        let key = DataKey::Policy(agent.clone());
        env.storage().persistent().set(&key, &policy);
        bump_persistent(&env, &key);

        token::TokenClient::new(&env, &token).transfer(
            &env.current_contract_address(),
            &merchant,
            &amount,
        );
        Paid {
            agent,
            merchant,
            owner,
            amount,
            spent_in_window: policy.spent_in_window,
            window_start: policy.window_start,
        }
        .publish(&env);
        Ok(())
    }

    /// Free dry-run: would `pay(agent, merchant, amount)` succeed right now?
    /// Lets an agent check the policy before spending a fee on a real transaction.
    pub fn can_pay(env: Env, agent: Address, merchant: Address, amount: i128) -> bool {
        Self::evaluate(&env, &agent, &merchant, amount).is_ok()
    }

    /// Current policy of an agent, if one was ever set.
    pub fn get_policy(env: Env, agent: Address) -> Option<Policy> {
        env.storage().persistent().get(&DataKey::Policy(agent))
    }

    /// How much the agent can still spend right now inside its current window.
    pub fn remaining(env: Env, agent: Address) -> i128 {
        let Some(policy) = env
            .storage()
            .persistent()
            .get::<DataKey, Policy>(&DataKey::Policy(agent))
        else {
            return 0;
        };
        let now = env.ledger().timestamp();
        if !policy.active || now >= policy.expires_at || is_paused_of(&env, &policy.owner) {
            return 0;
        }
        if now >= policy.window_start.saturating_add(policy.window_secs) {
            return policy.window_limit;
        }
        (policy.window_limit - policy.spent_in_window).max(0)
    }

    /// Is this merchant allow-listed for this owner?
    pub fn is_merchant_allowed(env: Env, owner: Address, merchant: Address) -> bool {
        merchant_allowed(&env, &owner, &merchant)
    }

    /// Shared policy check used by `pay` and `can_pay`. Returns the stored policy
    /// (with its window already rolled over if needed) or the first violated rule.
    fn evaluate(
        env: &Env,
        agent: &Address,
        merchant: &Address,
        amount: i128,
    ) -> Result<Policy, Error> {
        if amount <= 0 {
            return Err(Error::InvalidAmount);
        }
        let key = DataKey::Policy(agent.clone());
        let mut policy: Policy = env
            .storage()
            .persistent()
            .get(&key)
            .ok_or(Error::PolicyNotFound)?;
        if !policy.active {
            return Err(Error::PolicyInactive);
        }
        if is_paused_of(env, &policy.owner) {
            return Err(Error::Paused);
        }
        let now = env.ledger().timestamp();
        if now >= policy.expires_at {
            return Err(Error::PolicyExpired);
        }
        if !merchant_allowed(env, &policy.owner, merchant) {
            return Err(Error::MerchantNotAllowed);
        }
        if amount > policy.per_tx_limit {
            return Err(Error::ExceedsPerTxLimit);
        }
        // Roll the window over if it already elapsed. The updated `window_start`
        // and zeroed `spent_in_window` are what `pay` persists.
        let rolled = now >= policy.window_start.saturating_add(policy.window_secs);
        let spent = if rolled { 0 } else { policy.spent_in_window };
        if spent + amount > policy.window_limit {
            return Err(Error::ExceedsWindowLimit);
        }
        if rolled {
            policy.window_start = now;
            policy.spent_in_window = 0;
        }
        Ok(policy)
    }
}

#[cfg(test)]
mod test;
