extern crate std;

use super::*;
use soroban_sdk::testutils::{Ledger as _, MockAuth};
use soroban_sdk::token::{StellarAssetClient, TokenClient};
use soroban_sdk::{contract, contractimpl, Address, Env, IntoVal};

/// Trivial contract used only to get extra contract addresses in tests
/// (contract addresses can hold SAC balances without a trustline).
#[contract]
pub struct Dummy;

#[contractimpl]
impl Dummy {
    pub fn ping() -> u32 {
        1
    }
}

const XLM: i128 = 10_000_000; // 1 XLM = 10^7 stroops
const T0: u64 = 1_800_000_000;
const HOUR: u64 = 3_600;
const DAY: u64 = 86_400;

struct Ctx {
    env: Env,
    vault_id: Address,
    sac_id: Address,
    owner: Address,
    agent: Address,
    merchant: Address,
    other: Address,
    outsider: Address,
}

fn setup() -> Ctx {
    let env = Env::default();
    env.mock_all_auths();
    env.ledger().with_mut(|li| li.timestamp = T0);

    let owner = env.register(Dummy, ());
    let agent = env.register(Dummy, ());
    let merchant = env.register(Dummy, ());
    let other = env.register(Dummy, ());
    let outsider = env.register(Dummy, ());

    let sac = env.register_stellar_asset_contract_v2(owner.clone());
    let sac_id = sac.address();
    let sac_admin = StellarAssetClient::new(&env, &sac_id);
    sac_admin.mint(&owner, &(1_000 * XLM));
    sac_admin.mint(&outsider, &(1_000 * XLM));

    let vault_id = env.register(OrbitGuard, ());
    OrbitGuardClient::new(&env, &vault_id).initialize(&owner, &sac_id);

    Ctx {
        env,
        vault_id,
        sac_id,
        owner,
        agent,
        merchant,
        other,
        outsider,
    }
}

impl Ctx {
    fn vault(&self) -> OrbitGuardClient<'_> {
        OrbitGuardClient::new(&self.env, &self.vault_id)
    }
    fn token(&self) -> TokenClient<'_> {
        TokenClient::new(&self.env, &self.sac_id)
    }
    fn set_time(&self, ts: u64) {
        self.env.ledger().with_mut(|li| li.timestamp = ts);
    }
    /// Deposits 100 XLM, sets a policy for `agent` (10 XLM / tx, 20 XLM per hour,
    /// 1 day expiry) and allow-lists the merchant.
    fn arm(&self) {
        let v = self.vault();
        v.deposit(&self.owner, &(100 * XLM));
        v.set_merchant(&self.owner, &self.merchant, &true);
        v.set_policy(
            &self.owner,
            &self.agent,
            &(10 * XLM),
            &(20 * XLM),
            &HOUR,
            &(T0 + DAY),
        );
    }
}

#[test]
fn initializes_with_token_and_empty_balances() {
    let c = setup();
    let v = c.vault();
    assert_eq!(v.token(), c.sac_id);
    assert_eq!(v.total_balance(), 0);
    assert_eq!(v.balance(&c.owner), 0);
    assert_eq!(v.balance(&c.outsider), 0);
    assert!(!v.is_paused(&c.owner));
    assert_eq!(v.get_policy(&c.agent), None);
    assert_eq!(v.remaining(&c.agent), 0);
    assert!(!v.is_merchant_allowed(&c.owner, &c.merchant));
}

#[test]
fn cannot_initialize_twice() {
    let c = setup();
    let res = c.vault().try_initialize(&c.owner, &c.sac_id);
    assert_eq!(res, Err(Ok(Error::AlreadyInitialized)));
}

#[test]
fn deposit_and_withdraw_move_tokens() {
    let c = setup();
    let v = c.vault();
    let t = c.token();

    assert_eq!(v.deposit(&c.owner, &(100 * XLM)), 100 * XLM);
    assert_eq!(v.balance(&c.owner), 100 * XLM);
    assert_eq!(v.total_balance(), 100 * XLM);
    assert_eq!(t.balance(&c.owner), 900 * XLM);

    assert_eq!(v.withdraw(&c.owner, &c.other, &(40 * XLM)), 60 * XLM);
    assert_eq!(v.balance(&c.owner), 60 * XLM);
    assert_eq!(v.total_balance(), 60 * XLM);
    assert_eq!(t.balance(&c.other), 40 * XLM);

    // Cannot withdraw more than the credited balance.
    assert_eq!(
        v.try_withdraw(&c.owner, &c.other, &(60 * XLM + 1)),
        Err(Ok(Error::InsufficientBalance))
    );
    assert_eq!(v.balance(&c.owner), 60 * XLM);
}

#[test]
fn deposit_rejects_non_positive_amount() {
    let c = setup();
    let v = c.vault();
    assert_eq!(v.try_deposit(&c.owner, &0), Err(Ok(Error::InvalidAmount)));
    assert_eq!(v.try_deposit(&c.owner, &-5), Err(Ok(Error::InvalidAmount)));
}

#[test]
fn every_entry_point_requires_its_own_authorisation() {
    let c = setup();
    c.arm();
    // Wipe mocked auths: every require_auth now fails.
    c.env.mock_auths(&[]);
    assert!(c.vault().try_deposit(&c.owner, &XLM).is_err());
    assert!(c.vault().try_withdraw(&c.owner, &c.other, &XLM).is_err());
    assert!(c
        .vault()
        .try_set_policy(&c.owner, &c.agent, &XLM, &(2 * XLM), &HOUR, &(T0 + DAY))
        .is_err());
    assert!(c.vault().try_set_merchant(&c.owner, &c.other, &true).is_err());
    assert!(c.vault().try_revoke(&c.owner, &c.agent).is_err());
    assert!(c.vault().try_set_paused(&c.owner, &true).is_err());
    assert!(c.vault().try_pay(&c.agent, &c.merchant, &XLM).is_err());
}

#[test]
fn agent_must_authorise_pay() {
    let c = setup();
    c.arm();
    // Only the owner authorised this call, but `pay` needs the agent's signature.
    c.env.mock_auths(&[MockAuth {
        address: &c.owner,
        invoke: &soroban_sdk::testutils::MockAuthInvoke {
            contract: &c.vault_id,
            fn_name: "pay",
            args: (c.agent.clone(), c.merchant.clone(), XLM).into_val(&c.env),
            sub_invokes: &[],
        },
    }]);
    assert!(c.vault().try_pay(&c.agent, &c.merchant, &XLM).is_err());
}

#[test]
fn pay_transfers_to_merchant_and_tracks_spend() {
    let c = setup();
    c.arm();
    let v = c.vault();

    assert!(v.can_pay(&c.agent, &c.merchant, &(5 * XLM)));
    v.pay(&c.agent, &c.merchant, &(5 * XLM));

    assert_eq!(c.token().balance(&c.merchant), 5 * XLM);
    assert_eq!(v.balance(&c.owner), 95 * XLM);
    assert_eq!(v.total_balance(), 95 * XLM);
    let p = v.get_policy(&c.agent).unwrap();
    assert_eq!(p.owner, c.owner);
    assert_eq!(p.spent_in_window, 5 * XLM);
    assert_eq!(p.window_start, T0);
    assert_eq!(v.remaining(&c.agent), 15 * XLM);

    v.pay(&c.agent, &c.merchant, &(10 * XLM));
    assert_eq!(c.token().balance(&c.merchant), 15 * XLM);
    assert_eq!(v.balance(&c.owner), 85 * XLM);
    assert_eq!(v.remaining(&c.agent), 5 * XLM);
}

#[test]
fn can_pay_is_a_view_and_changes_nothing() {
    let c = setup();
    c.arm();
    let v = c.vault();
    assert!(v.can_pay(&c.agent, &c.merchant, &(10 * XLM)));
    // Dry-run must not consume budget or move tokens.
    assert_eq!(v.get_policy(&c.agent).unwrap().spent_in_window, 0);
    assert_eq!(v.remaining(&c.agent), 20 * XLM);
    assert_eq!(c.token().balance(&c.merchant), 0);
}

#[test]
fn rejects_amount_above_per_tx_limit() {
    let c = setup();
    c.arm();
    let v = c.vault();
    assert_eq!(
        v.try_pay(&c.agent, &c.merchant, &(10 * XLM + 1)),
        Err(Ok(Error::ExceedsPerTxLimit))
    );
    assert!(!v.can_pay(&c.agent, &c.merchant, &(11 * XLM)));
    assert_eq!(c.token().balance(&c.merchant), 0);
    assert_eq!(v.balance(&c.owner), 100 * XLM);
}

#[test]
fn rejects_amount_above_window_limit() {
    let c = setup();
    c.arm();
    let v = c.vault();
    v.pay(&c.agent, &c.merchant, &(10 * XLM));
    v.pay(&c.agent, &c.merchant, &(9 * XLM));
    // 19 XLM spent in this hour, only 1 XLM left -> 5 XLM must fail.
    assert_eq!(
        v.try_pay(&c.agent, &c.merchant, &(5 * XLM)),
        Err(Ok(Error::ExceedsWindowLimit))
    );
    v.pay(&c.agent, &c.merchant, &XLM);
    assert_eq!(v.remaining(&c.agent), 0);
    assert_eq!(c.token().balance(&c.merchant), 20 * XLM);
    assert_eq!(
        v.try_pay(&c.agent, &c.merchant, &XLM),
        Err(Ok(Error::ExceedsWindowLimit))
    );
}

#[test]
fn rejects_unlisted_merchant() {
    let c = setup();
    c.arm();
    let v = c.vault();
    assert_eq!(
        v.try_pay(&c.agent, &c.other, &XLM),
        Err(Ok(Error::MerchantNotAllowed))
    );
    // Removing a merchant from the allow-list blocks it again.
    v.set_merchant(&c.owner, &c.merchant, &false);
    assert!(!v.is_merchant_allowed(&c.owner, &c.merchant));
    assert_eq!(
        v.try_pay(&c.agent, &c.merchant, &XLM),
        Err(Ok(Error::MerchantNotAllowed))
    );
}

#[test]
fn window_rolls_over_and_resets_budget() {
    let c = setup();
    c.arm();
    let v = c.vault();
    v.pay(&c.agent, &c.merchant, &(10 * XLM));
    v.pay(&c.agent, &c.merchant, &(10 * XLM));
    assert_eq!(v.remaining(&c.agent), 0);
    assert_eq!(
        v.try_pay(&c.agent, &c.merchant, &XLM),
        Err(Ok(Error::ExceedsWindowLimit))
    );

    // One second before the window ends: still blocked.
    c.set_time(T0 + HOUR - 1);
    assert_eq!(
        v.try_pay(&c.agent, &c.merchant, &XLM),
        Err(Ok(Error::ExceedsWindowLimit))
    );

    // Once the hour elapsed, the full 20 XLM window is available again.
    c.set_time(T0 + HOUR);
    assert_eq!(v.remaining(&c.agent), 20 * XLM);
    assert!(v.can_pay(&c.agent, &c.merchant, &(10 * XLM)));
    assert!(!v.can_pay(&c.agent, &c.merchant, &(10 * XLM + 1)));
    v.pay(&c.agent, &c.merchant, &(7 * XLM));
    let p = v.get_policy(&c.agent).unwrap();
    assert_eq!(p.window_start, T0 + HOUR);
    assert_eq!(p.spent_in_window, 7 * XLM);
    assert_eq!(v.remaining(&c.agent), 13 * XLM);
}

#[test]
fn expired_policy_stops_payments() {
    let c = setup();
    c.arm();
    let v = c.vault();
    c.set_time(T0 + DAY);
    assert_eq!(v.remaining(&c.agent), 0);
    assert_eq!(
        v.try_pay(&c.agent, &c.merchant, &XLM),
        Err(Ok(Error::PolicyExpired))
    );
    // Owner can still reclaim the funds.
    v.withdraw(&c.owner, &c.owner, &(100 * XLM));
    assert_eq!(v.balance(&c.owner), 0);
    assert_eq!(v.total_balance(), 0);
}

#[test]
fn revoked_policy_stops_payments() {
    let c = setup();
    c.arm();
    let v = c.vault();
    v.pay(&c.agent, &c.merchant, &XLM);
    v.revoke(&c.owner, &c.agent);
    assert!(!v.get_policy(&c.agent).unwrap().active);
    assert_eq!(v.remaining(&c.agent), 0);
    assert_eq!(
        v.try_pay(&c.agent, &c.merchant, &XLM),
        Err(Ok(Error::PolicyInactive))
    );
    // Revoking twice is harmless.
    v.revoke(&c.owner, &c.agent);
}

#[test]
fn unknown_agent_policy_is_rejected() {
    let c = setup();
    c.arm();
    let v = c.vault();
    assert_eq!(
        v.try_pay(&c.other, &c.merchant, &XLM),
        Err(Ok(Error::PolicyNotFound))
    );
    assert_eq!(
        v.try_revoke(&c.owner, &c.other),
        Err(Ok(Error::PolicyNotFound))
    );
}

#[test]
fn pause_stops_agent_payments_but_not_withdrawals() {
    let c = setup();
    c.arm();
    let v = c.vault();
    v.set_paused(&c.owner, &true);
    assert!(v.is_paused(&c.owner));
    assert_eq!(v.remaining(&c.agent), 0);
    assert_eq!(v.try_pay(&c.agent, &c.merchant, &XLM), Err(Ok(Error::Paused)));
    assert!(!v.can_pay(&c.agent, &c.merchant, &XLM));
    // Owner can still get the money out while paused.
    v.withdraw(&c.owner, &c.owner, &(10 * XLM));
    v.set_paused(&c.owner, &false);
    assert_eq!(v.remaining(&c.agent), 20 * XLM);
    v.pay(&c.agent, &c.merchant, &XLM);
    assert_eq!(c.token().balance(&c.merchant), XLM);
}

#[test]
fn vault_cannot_pay_more_than_the_owners_balance() {
    let c = setup();
    let v = c.vault();
    v.set_merchant(&c.owner, &c.merchant, &true);
    // Policy allows 20 XLM per hour but the owner only deposited 3 XLM.
    v.set_policy(
        &c.owner,
        &c.agent,
        &(10 * XLM),
        &(20 * XLM),
        &HOUR,
        &(T0 + DAY),
    );
    v.deposit(&c.owner, &(3 * XLM));
    assert!(v.try_pay(&c.agent, &c.merchant, &(5 * XLM)).is_err());
    assert_eq!(c.token().balance(&c.merchant), 0);
    // The window budget was not consumed by the rejected payment.
    assert_eq!(v.remaining(&c.agent), 20 * XLM);
    v.pay(&c.agent, &c.merchant, &(3 * XLM));
    assert_eq!(c.token().balance(&c.merchant), 3 * XLM);
    assert_eq!(v.balance(&c.owner), 0);
}

#[test]
fn set_policy_validates_configuration() {
    let c = setup();
    let v = c.vault();
    // per-tx limit must be > 0
    assert_eq!(
        v.try_set_policy(&c.owner, &c.agent, &0, &(10 * XLM), &HOUR, &(T0 + DAY)),
        Err(Ok(Error::InvalidConfig))
    );
    // window limit must be >= per-tx limit
    assert_eq!(
        v.try_set_policy(&c.owner, &c.agent, &(10 * XLM), &(5 * XLM), &HOUR, &(T0 + DAY)),
        Err(Ok(Error::InvalidConfig))
    );
    // window must be at least 60 seconds
    assert_eq!(
        v.try_set_policy(&c.owner, &c.agent, &XLM, &XLM, &59, &(T0 + DAY)),
        Err(Ok(Error::InvalidConfig))
    );
    // expiry must be in the future
    assert_eq!(
        v.try_set_policy(&c.owner, &c.agent, &XLM, &XLM, &HOUR, &T0),
        Err(Ok(Error::InvalidConfig))
    );
    // a new policy resets the rolling window
    v.set_policy(
        &c.owner,
        &c.agent,
        &(10 * XLM),
        &(20 * XLM),
        &HOUR,
        &(T0 + DAY),
    );
    v.set_merchant(&c.owner, &c.merchant, &true);
    v.deposit(&c.owner, &(50 * XLM));
    v.pay(&c.agent, &c.merchant, &(10 * XLM));
    c.set_time(T0 + 600);
    let p = v.set_policy(
        &c.owner,
        &c.agent,
        &(5 * XLM),
        &(5 * XLM),
        &HOUR,
        &(T0 + DAY),
    );
    assert_eq!(p.spent_in_window, 0);
    assert_eq!(p.window_start, T0 + 600);
    assert_eq!(p.per_tx_limit, 5 * XLM);
    assert_eq!(v.remaining(&c.agent), 5 * XLM);
}

#[test]
fn tenants_are_isolated_from_each_other() {
    let c = setup();
    c.arm();
    let v = c.vault();

    // The outsider deposits 50 XLM: the owner's balance is untouched.
    v.deposit(&c.outsider, &(50 * XLM));
    assert_eq!(v.balance(&c.owner), 100 * XLM);
    assert_eq!(v.balance(&c.outsider), 50 * XLM);
    assert_eq!(v.total_balance(), 150 * XLM);

    // The outsider cannot touch the owner's agent policy.
    assert_eq!(
        v.try_revoke(&c.outsider, &c.agent),
        Err(Ok(Error::NotPolicyOwner))
    );
    assert_eq!(
        v.try_set_policy(
            &c.outsider,
            &c.agent,
            &(10 * XLM),
            &(100 * XLM),
            &HOUR,
            &(T0 + DAY)
        ),
        Err(Ok(Error::AgentOwnedByOther))
    );

    // Merchant allow-listing is per owner: the outsider must allow-list it too.
    assert!(v.is_merchant_allowed(&c.owner, &c.merchant));
    assert!(!v.is_merchant_allowed(&c.outsider, &c.merchant));

    // The outsider's own agent pays out of the outsider's balance only.
    v.set_merchant(&c.outsider, &c.merchant, &true);
    v.set_policy(
        &c.outsider,
        &c.other,
        &(5 * XLM),
        &(10 * XLM),
        &HOUR,
        &(T0 + DAY),
    );
    v.pay(&c.other, &c.merchant, &(5 * XLM));
    assert_eq!(v.balance(&c.owner), 100 * XLM);
    assert_eq!(v.balance(&c.outsider), 45 * XLM);
    assert_eq!(c.token().balance(&c.merchant), 5 * XLM);

    // The owner pausing their vault does not pause the outsider.
    v.set_paused(&c.owner, &true);
    assert!(!v.is_paused(&c.outsider));
    v.pay(&c.other, &c.merchant, &(5 * XLM));
    assert_eq!(v.balance(&c.outsider), 40 * XLM);
}
