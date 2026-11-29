//! Integration tests: the compiled SBF program (target/deploy/lmsr_sol.so)
//! running inside LiteSVM with the real SPL Token program.
//! Build first: `cargo build-sbf --manifest-path program/Cargo.toml`.
use litesvm::LiteSVM;
use lmsr_math::{lmsr_max_loss, to_units_up, WAD};
use lmsr_sol::{state::Market, state::Position, LmsrInstruction};
use solana_account::Account;
use solana_address::Address;
use solana_instruction::{AccountMeta, Instruction};
use solana_keypair::Keypair;
use solana_message::Message;
use solana_signer::Signer;
use solana_transaction::Transaction;

const TOKEN: Address = Address::from_str_const("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const SYSTEM: Address = Address::from_str_const("11111111111111111111111111111111");
const CB: Address = Address::from_str_const("ComputeBudget111111111111111111111111111111");
const DECIMALS: u8 = 6;
const UNIT: u64 = 1_000_000; // one whole token in base units

fn a(p: solana_program::pubkey::Pubkey) -> Address {
    Address::new_from_array(p.to_bytes())
}
fn p(a: &Address) -> solana_program::pubkey::Pubkey {
    solana_program::pubkey::Pubkey::new_from_array(a.to_bytes())
}

struct Env {
    svm: LiteSVM,
    program: Address,
    mint: Address,
}

fn mint_data(decimals: u8) -> Vec<u8> {
    let mut d = vec![0u8; 82];
    d[36..44].copy_from_slice(&u64::MAX.to_le_bytes()[..8]); // supply (irrelevant)
    d[44] = decimals;
    d[45] = 1;
    d
}

fn token_account_data(mint: &Address, owner: &Address, amount: u64) -> Vec<u8> {
    let mut d = vec![0u8; 165];
    d[0..32].copy_from_slice(mint.as_ref());
    d[32..64].copy_from_slice(owner.as_ref());
    d[64..72].copy_from_slice(&amount.to_le_bytes());
    d[108] = 1; // AccountState::Initialized
    d
}

impl Env {
    fn new() -> Self {
        let mut svm = LiteSVM::new();
        let program = Address::new_unique();
        let so = concat!(env!("CARGO_MANIFEST_DIR"), "/../target/deploy/lmsr_sol.so");
        svm.add_program_from_file(program, so).expect("build the program with cargo build-sbf first");
        let mint = Address::new_unique();
        let rent = svm.minimum_balance_for_rent_exemption(82);
        svm.set_account(mint, Account { lamports: rent, data: mint_data(DECIMALS), owner: TOKEN, executable: false, rent_epoch: 0 })
            .unwrap();
        Env { svm, program, mint }
    }

    fn user(&mut self, tokens: u64) -> (Keypair, Address) {
        let kp = Keypair::new();
        self.svm.airdrop(&kp.pubkey(), 10_000_000_000).unwrap();
        let ta = Address::new_unique();
        let rent = self.svm.minimum_balance_for_rent_exemption(165);
        self.svm
            .set_account(ta, Account { lamports: rent, data: token_account_data(&self.mint, &kp.pubkey(), tokens), owner: TOKEN, executable: false, rent_epoch: 0 })
            .unwrap();
        (kp, ta)
    }

    fn balance(&self, ta: &Address) -> u64 {
        let d = self.svm.get_account(ta).unwrap().data;
        u64::from_le_bytes(d[64..72].try_into().unwrap())
    }

    fn send(&mut self, payer: &Keypair, ix: Instruction) -> Result<u64, String> {
        let cu = Instruction { program_id: CB, accounts: vec![], data: { let mut d = vec![2u8]; d.extend_from_slice(&1_400_000u32.to_le_bytes()); d } };
        self.svm.expire_blockhash();
        let msg = Message::new(&[cu, ix], Some(&payer.pubkey()));
        let tx = Transaction::new(&[payer], msg, self.svm.latest_blockhash());
        self.svm.send_transaction(tx).map(|m| m.compute_units_consumed).map_err(|e| format!("{:?} {:?}", e.err, e.meta.logs))
    }

    fn pdas(&self, authority: &Address, id: u64) -> (Address, Address) {
        let (m, _) = lmsr_sol::market_pda(&p(&self.program), &p(authority), id);
        let (v, _) = lmsr_sol::vault_pda(&p(&self.program), &m);
        (a(m), a(v))
    }

    fn pos(&self, market: &Address, owner: &Address) -> Address {
        a(lmsr_sol::position_pda(&p(&self.program), &p(market), &p(owner)).0)
    }

    fn create(&mut self, auth: &Keypair, auth_ta: &Address, id: u64, n: u8, b_wad: u128) -> Result<(Address, Address), String> {
        let (m, v) = self.pdas(&auth.pubkey(), id);
        let ix = Instruction {
            program_id: self.program,
            accounts: vec![
                AccountMeta::new(auth.pubkey(), true),
                AccountMeta::new(m, false),
                AccountMeta::new(v, false),
                AccountMeta::new_readonly(self.mint, false),
                AccountMeta::new(*auth_ta, false),
                AccountMeta::new_readonly(TOKEN, false),
                AccountMeta::new_readonly(SYSTEM, false),
            ],
            data: LmsrInstruction::CreateMarket { market_id: id, n, b_wad }.pack(),
        };
        self.send(auth, ix).map(|_| (m, v))
    }

    fn trade_ix(&self, trader: &Keypair, ta: &Address, m: &Address, v: &Address, data: Vec<u8>, with_system: bool) -> Instruction {
        let mut accounts = vec![
            AccountMeta::new(trader.pubkey(), true),
            AccountMeta::new(*m, false),
            AccountMeta::new(self.pos(m, &trader.pubkey()), false),
            AccountMeta::new(*v, false),
            AccountMeta::new(*ta, false),
            AccountMeta::new_readonly(TOKEN, false),
        ];
        if with_system {
            accounts.push(AccountMeta::new_readonly(SYSTEM, false));
        }
        Instruction { program_id: self.program, accounts, data }
    }

    fn buy(&mut self, t: &Keypair, ta: &Address, m: &Address, v: &Address, outcome: u8, amount: u64, max_cost: u64) -> Result<u64, String> {
        let ix = self.trade_ix(t, ta, m, v, LmsrInstruction::Buy { outcome, amount, max_cost }.pack(), true);
        self.send(t, ix)
    }
    fn sell(&mut self, t: &Keypair, ta: &Address, m: &Address, v: &Address, outcome: u8, amount: u64, min_payout: u64) -> Result<u64, String> {
        let ix = self.trade_ix(t, ta, m, v, LmsrInstruction::Sell { outcome, amount, min_payout }.pack(), false);
        self.send(t, ix)
    }
    fn redeem(&mut self, t: &Keypair, ta: &Address, m: &Address, v: &Address) -> Result<u64, String> {
        let ix = self.trade_ix(t, ta, m, v, LmsrInstruction::Redeem.pack(), false);
        self.send(t, ix)
    }
    fn resolve(&mut self, auth: &Keypair, m: &Address, winner: u8) -> Result<u64, String> {
        let ix = Instruction {
            program_id: self.program,
            accounts: vec![AccountMeta::new_readonly(auth.pubkey(), true), AccountMeta::new(*m, false)],
            data: LmsrInstruction::Resolve { winner }.pack(),
        };
        self.send(auth, ix)
    }
    fn market(&self, m: &Address) -> Market {
        Market::unpack(&self.svm.get_account(m).unwrap().data).unwrap()
    }
    fn position(&self, m: &Address, owner: &Address) -> Position {
        Position::unpack(&self.svm.get_account(&self.pos(m, owner)).unwrap().data).unwrap()
    }
}

fn custom(code: u32) -> String {
    format!("Custom({code})")
}

#[test]
fn full_lifecycle_create_buy_sell_resolve_redeem() {
    let mut e = Env::new();
    let (auth, auth_ta) = e.user(1_000 * UNIT);
    let b = 100 * WAD;
    let (m, v) = e.create(&auth, &auth_ta, 1, 3, b).unwrap();
    let subsidy = to_units_up(lmsr_max_loss(b, 3).unwrap(), 10u128.pow(12)).unwrap();
    assert_eq!(e.balance(&v), subsidy);
    assert!(subsidy >= 109_861_229); // 100 * ln 3 tokens, in base units
    assert_eq!(e.market(&m).subsidy, subsidy);

    let (alice, alice_ta) = e.user(500 * UNIT);
    let (bob, bob_ta) = e.user(500 * UNIT);
    e.buy(&alice, &alice_ta, &m, &v, 0, 40 * UNIT, u64::MAX).unwrap();
    e.buy(&bob, &bob_ta, &m, &v, 2, 25 * UNIT, u64::MAX).unwrap();
    assert_eq!(e.position(&m, &alice.pubkey()).shares[0], 40 * UNIT);
    e.sell(&alice, &alice_ta, &m, &v, 0, 10 * UNIT, 0).unwrap();
    assert_eq!(e.position(&m, &alice.pubkey()).shares[0], 30 * UNIT);
    let mk = e.market(&m);
    assert_eq!(mk.q[0], 30 * UNIT as u128 * 10u128.pow(12));

    e.resolve(&auth, &m, 0).unwrap();
    let before = e.balance(&alice_ta);
    e.redeem(&alice, &alice_ta, &m, &v).unwrap();
    assert_eq!(e.balance(&alice_ta), before + 30 * UNIT);
    // Bob held the losing outcome: nothing to redeem.
    assert!(e.redeem(&bob, &bob_ta, &m, &v).unwrap_err().contains(&custom(10)));
    // Double redeem is rejected.
    assert!(e.redeem(&alice, &alice_ta, &m, &v).unwrap_err().contains(&custom(10)));
    // Trading after resolution is rejected.
    assert!(e.buy(&bob, &bob_ta, &m, &v, 0, UNIT, u64::MAX).unwrap_err().contains(&custom(5)));
}

#[test]
fn round_trip_on_chain_loses_money() {
    let mut e = Env::new();
    let (auth, auth_ta) = e.user(1_000 * UNIT);
    let (m, v) = e.create(&auth, &auth_ta, 7, 4, 50 * WAD).unwrap();
    let (t, ta) = e.user(1_000 * UNIT);
    for amount in [1u64, 7, 999, UNIT, 13 * UNIT + 5, 120 * UNIT] {
        for outcome in 0..4u8 {
            let start = e.balance(&ta);
            e.buy(&t, &ta, &m, &v, outcome, amount, u64::MAX).unwrap();
            e.sell(&t, &ta, &m, &v, outcome, amount, 0).unwrap();
            assert!(e.balance(&ta) < start, "round trip of {amount} on {outcome} did not lose");
        }
    }
    assert_eq!(e.market(&m).q, [0u128; 8]);
}

#[test]
fn random_sequences_stay_solvent_and_pay_every_winner() {
    // Deterministic LCG so the sequence is reproducible without extra deps.
    let mut seed: u64 = 20261119;
    let mut rnd = move |hi: u64| {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (seed >> 33) % hi
    };
    for (round, n) in [2u8, 3, 5, 8].into_iter().enumerate() {
        let mut e = Env::new();
        let (auth, auth_ta) = e.user(10_000 * UNIT);
        let b = (5 + rnd(200) as u128) * WAD;
        let (m, v) = e.create(&auth, &auth_ta, round as u64, n, b).unwrap();
        let traders: Vec<(Keypair, Address)> = (0..4).map(|_| e.user(100_000 * UNIT)).collect();
        for _ in 0..40 {
            let (t, ta) = &traders[rnd(4) as usize];
            let o = rnd(n as u64) as u8;
            let held = e.svm.get_account(&e.pos(&m, &t.pubkey())).map(|_| e.position(&m, &t.pubkey()).shares[o as usize]).unwrap_or(0);
            if held > 0 && rnd(2) == 0 {
                let amt = 1 + rnd(held);
                e.sell(t, ta, &m, &v, o, amt, 0).unwrap();
            } else {
                let amt = 1 + rnd(3 * (b / WAD) as u64 * UNIT);
                e.buy(t, ta, &m, &v, o, amt, u64::MAX).unwrap();
            }
            let mk = e.market(&m);
            let worst = mk.q.iter().max().unwrap() / 10u128.pow(12);
            assert!(e.balance(&v) as u128 >= worst, "vault below largest outstanding outcome");
        }
        let winner = rnd(n as u64) as u8;
        e.resolve(&auth, &m, winner).unwrap();
        let owed: u64 = traders.iter().map(|(t, _)| e.svm.get_account(&e.pos(&m, &t.pubkey())).map(|_| e.position(&m, &t.pubkey()).shares[winner as usize]).unwrap_or(0)).sum();
        let vault_before = e.balance(&v);
        assert!(vault_before >= owed);
        for (t, ta) in &traders {
            let s = e.svm.get_account(&e.pos(&m, &t.pubkey())).map(|_| e.position(&m, &t.pubkey()).shares[winner as usize]).unwrap_or(0);
            if s > 0 {
                e.redeem(t, ta, &m, &v).unwrap();
            }
        }
        // Every winner was paid in full from the vault.
        assert_eq!(e.balance(&v), vault_before - owed);
    }
}

#[test]
fn guards_and_errors() {
    let mut e = Env::new();
    let (auth, auth_ta) = e.user(1_000 * UNIT);
    // Outcome count and liquidity bounds.
    assert!(e.create(&auth, &auth_ta, 1, 1, WAD).unwrap_err().contains(&custom(1)));
    assert!(e.create(&auth, &auth_ta, 1, 9, WAD).unwrap_err().contains(&custom(1)));
    assert!(e.create(&auth, &auth_ta, 1, 2, 0).unwrap_err().contains(&custom(2)));
    let (m, v) = e.create(&auth, &auth_ta, 1, 2, 10 * WAD).unwrap();
    // Same market id twice fails.
    assert!(e.create(&auth, &auth_ta, 1, 2, 10 * WAD).is_err());
    let (t, ta) = e.user(100 * UNIT);
    // Slippage: max_cost too low / min_payout too high.
    assert!(e.buy(&t, &ta, &m, &v, 0, 5 * UNIT, 1).unwrap_err().contains(&custom(4)));
    e.buy(&t, &ta, &m, &v, 0, 5 * UNIT, u64::MAX).unwrap();
    assert!(e.sell(&t, &ta, &m, &v, 0, 5 * UNIT, u64::MAX).unwrap_err().contains(&custom(4)));
    // Bad outcome, zero amount, selling more than held.
    assert!(e.buy(&t, &ta, &m, &v, 2, UNIT, u64::MAX).unwrap_err().contains(&custom(3)));
    assert!(e.buy(&t, &ta, &m, &v, 0, 0, u64::MAX).unwrap_err().contains(&custom(10)));
    assert!(e.sell(&t, &ta, &m, &v, 0, 6 * UNIT, 0).unwrap_err().contains(&custom(9)));
    assert!(e.sell(&t, &ta, &m, &v, 1, 1, 0).unwrap_err().contains(&custom(9)));
    // Redeem before resolution; resolve by a stranger.
    assert!(e.redeem(&t, &ta, &m, &v).unwrap_err().contains(&custom(6)));
    assert!(e.resolve(&t, &m, 0).unwrap_err().contains(&custom(7)));
    assert!(e.resolve(&auth, &m, 2).unwrap_err().contains(&custom(3)));
    e.resolve(&auth, &m, 1).unwrap();
    assert!(e.resolve(&auth, &m, 0).unwrap_err().contains(&custom(5)));
}

#[test]
fn compute_units_n8() {
    let mut e = Env::new();
    let (auth, auth_ta) = e.user(10_000 * UNIT);
    let (m, v) = e.create(&auth, &auth_ta, 3, 8, 100 * WAD).unwrap();
    let (t, ta) = e.user(10_000 * UNIT);
    let buy = e.buy(&t, &ta, &m, &v, 3, 50 * UNIT, u64::MAX).unwrap();
    let sell = e.sell(&t, &ta, &m, &v, 3, 20 * UNIT, 0).unwrap();
    println!("compute units, n=8: buy(first, creates position) = {buy}, sell = {sell}");
    assert!(buy < 600_000 && sell < 600_000, "client requests 600k CU");
}

// ---------------------------------------------------------------------------
// v0.2: trade fees, Pyth-settled price markets, fee withdrawal.
// ---------------------------------------------------------------------------
use lmsr_sol::MarketConfig;

const PYTH_RECEIVER: Address = Address::from_str_const("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
const FEED: [u8; 32] = [0xef; 32];
const T0: i64 = 1_800_000_000;

fn set_time(e: &mut Env, t: i64) {
    let mut c = e.svm.get_sysvar::<solana_clock::Clock>();
    c.unix_timestamp = t;
    e.svm.set_sysvar(&c);
}

/// A PriceUpdateV2 account as the Pyth receiver writes it (Full verification).
fn price_update(e: &mut Env, feed: [u8; 32], price: i64, expo: i32, prev: i64, publish: i64, owner: Address) -> Address {
    price_update_at(e, Address::new_unique(), feed, price, expo, prev, publish, owner)
}

#[allow(clippy::too_many_arguments)]
fn price_update_at(e: &mut Env, addr: Address, feed: [u8; 32], price: i64, expo: i32, prev: i64, publish: i64, owner: Address) -> Address {
    let mut d = Vec::with_capacity(134);
    d.extend_from_slice(&lmsr_sol::PRICE_UPDATE_V2_DISC);
    d.extend_from_slice(&[7u8; 32]); // write authority
    d.push(1); // VerificationLevel::Full
    d.extend_from_slice(&feed);
    d.extend_from_slice(&price.to_le_bytes());
    d.extend_from_slice(&1_000u64.to_le_bytes()); // conf
    d.extend_from_slice(&expo.to_le_bytes());
    d.extend_from_slice(&publish.to_le_bytes());
    d.extend_from_slice(&prev.to_le_bytes());
    d.extend_from_slice(&price.to_le_bytes()); // ema price
    d.extend_from_slice(&1_000u64.to_le_bytes()); // ema conf
    d.extend_from_slice(&123u64.to_le_bytes()); // posted slot
    d.resize(134, 0);
    let rent = e.svm.minimum_balance_for_rent_exemption(134);
    e.svm.set_account(addr, Account { lamports: rent, data: d, owner, executable: false, rent_epoch: 0 }).unwrap();
    addr
}

fn create_v2(e: &mut Env, auth: &Keypair, auth_ta: &Address, id: u64, n: u8, b_wad: u128, cfg: MarketConfig) -> Result<(Address, Address), String> {
    let (m, v) = e.pdas(&auth.pubkey(), id);
    let ix = Instruction {
        program_id: e.program,
        accounts: vec![
            AccountMeta::new(auth.pubkey(), true),
            AccountMeta::new(m, false),
            AccountMeta::new(v, false),
            AccountMeta::new_readonly(e.mint, false),
            AccountMeta::new(*auth_ta, false),
            AccountMeta::new_readonly(TOKEN, false),
            AccountMeta::new_readonly(SYSTEM, false),
        ],
        data: LmsrInstruction::CreateMarketV2 { market_id: id, n, b_wad, cfg }.pack(),
    };
    e.send(auth, ix).map(|_| (m, v))
}

fn resolve_oracle(e: &mut Env, payer: &Keypair, m: &Address, upd: &Address) -> Result<u64, String> {
    let ix = Instruction {
        program_id: e.program,
        accounts: vec![AccountMeta::new(*m, false), AccountMeta::new_readonly(*upd, false)],
        data: LmsrInstruction::ResolveWithOracle.pack(),
    };
    e.send(payer, ix)
}

fn withdraw_fees(e: &mut Env, auth: &Keypair, m: &Address, v: &Address, dst: &Address) -> Result<u64, String> {
    let ix = Instruction {
        program_id: e.program,
        accounts: vec![
            AccountMeta::new_readonly(auth.pubkey(), true),
            AccountMeta::new(*m, false),
            AccountMeta::new(*v, false),
            AccountMeta::new(*dst, false),
            AccountMeta::new_readonly(TOKEN, false),
        ],
        data: LmsrInstruction::WithdrawFees.pack(),
    };
    e.send(auth, ix)
}

/// "SOL >= $150.00 at T0+3600": strike 15000 * 10^-2, Pyth price expo -8.
fn sol_cfg(fee_bps: u16) -> MarketConfig {
    MarketConfig { fee_bps, oracle: 1, feed_id: FEED, strike: 15_000, strike_expo: -2, expiry: T0 + 3_600, max_delay: 60 }
}

#[test]
fn instruction_v2_roundtrip() {
    for ix in [
        LmsrInstruction::CreateMarketV2 { market_id: 9, n: 2, b_wad: 5 * WAD, cfg: sol_cfg(30) },
        LmsrInstruction::ResolveWithOracle,
        LmsrInstruction::WithdrawFees,
    ] {
        assert_eq!(LmsrInstruction::unpack(&ix.pack()).unwrap(), ix);
    }
    // Same bytes as app/lmsr.js ixCreateMarketV2 (checked in app/test-lmsr.mjs).
    let cfg = MarketConfig { expiry: 1_800_003_600, fee_bps: 30, ..sol_cfg(0) };
    let js = "050900000000000000020000f4448291634500000000000000001e0001efefefefefefefefefefefefefefefefefefefefefefefefefefefefefefefef983a000000000000feffffff10e0496b000000003c00000000";
    let rs: String = LmsrInstruction::CreateMarketV2 { market_id: 9, n: 2, b_wad: 5 * WAD, cfg }.pack().iter().map(|b| format!("{b:02x}")).collect();
    assert_eq!(rs, js);
    assert!(lmsr_sol::at_or_above(15_000_000_000, -8, 15_000, -2).unwrap());
    // SOL/USD sponsored push feed, as read live on devnet and mainnet on 29 Nov 2026.
    let sol: [u8; 32] = core::array::from_fn(|i| u8::from_str_radix(&"ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d"[2 * i..2 * i + 2], 16).unwrap());
    assert_eq!(lmsr_sol::push_feed_address(&sol).to_string(), "7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE");
    assert!(!lmsr_sol::at_or_above(14_999_999_999, -8, 15_000, -2).unwrap());
}

#[test]
fn fees_accrue_outside_reserve_and_winners_still_paid() {
    let mut e = Env::new();
    let (auth, auth_ta) = e.user(1_000 * UNIT);
    let (m, v) = create_v2(&mut e, &auth, &auth_ta, 1, 3, 10 * WAD, MarketConfig { fee_bps: 100, ..Default::default() }).unwrap();
    let (t, ta) = e.user(1_000 * UNIT);
    let before = e.balance(&ta);
    e.buy(&t, &ta, &m, &v, 1, 5 * UNIT, u64::MAX).unwrap();
    let paid = before - e.balance(&ta);
    let fee1 = e.market(&m).fees_accrued;
    assert!(fee1 > 0 && fee1 * 100 >= paid - fee1, "1% fee on top of cost");
    // Slippage bound includes the fee.
    let err = e.buy(&t, &ta, &m, &v, 1, UNIT, 1).unwrap_err();
    assert!(err.contains(&custom(4)), "{err}");
    e.sell(&t, &ta, &m, &v, 1, 2 * UNIT, 0).unwrap();
    let fee2 = e.market(&m).fees_accrued;
    assert!(fee2 > fee1);
    // Only the authority can take fees; it gets exactly fees_accrued.
    let err = withdraw_fees(&mut e, &t, &m, &v, &ta).unwrap_err();
    assert!(err.contains(&custom(7)), "{err}");
    let a0 = e.balance(&auth_ta);
    withdraw_fees(&mut e, &auth, &m, &v, &auth_ta).unwrap();
    assert_eq!(e.balance(&auth_ta) - a0, fee2);
    assert_eq!(e.market(&m).fees_accrued, 0);
    // Winner is still paid in full after fees were withdrawn.
    e.resolve(&auth, &m, 1).unwrap();
    e.redeem(&t, &ta, &m, &v).unwrap();
    assert_eq!(e.position(&m, &t.pubkey()).shares, [0; 8]);
    // Fee cap.
    let err = create_v2(&mut e, &auth, &auth_ta, 2, 2, WAD, MarketConfig { fee_bps: 1_001, ..Default::default() }).unwrap_err();
    assert!(err.contains(&custom(13)), "{err}");
}

#[test]
fn pyth_market_settles_itself_from_covering_update() {
    let mut e = Env::new();
    set_time(&mut e, T0);
    let (auth, auth_ta) = e.user(1_000 * UNIT);
    let (m, v) = create_v2(&mut e, &auth, &auth_ta, 7, 2, 10 * WAD, sol_cfg(25)).unwrap();
    let (yes, yes_ta) = e.user(1_000 * UNIT);
    let (no, no_ta) = e.user(1_000 * UNIT);
    e.buy(&yes, &yes_ta, &m, &v, 1, 8 * UNIT, u64::MAX).unwrap();
    e.buy(&no, &no_ta, &m, &v, 0, 3 * UNIT, u64::MAX).unwrap();
    let exp = T0 + 3_600;
    // Creator cannot resolve an oracle market by hand.
    let err = e.resolve(&auth, &m, 0).unwrap_err();
    assert!(err.contains(&custom(20)), "{err}");
    // Settlement before expiry is refused.
    let early = price_update(&mut e, FEED, 16_000_000_000, -8, exp - 1, exp, PYTH_RECEIVER);
    let err = resolve_oracle(&mut e, &yes, &m, &early).unwrap_err();
    assert!(err.contains(&custom(16)), "{err}");
    // Trading stops at expiry.
    set_time(&mut e, exp + 5);
    let err = e.buy(&yes, &yes_ta, &m, &v, 1, UNIT, u64::MAX).unwrap_err();
    assert!(err.contains(&custom(15)), "{err}");
    // Wrong program owner (a spoofed account) is refused.
    let fake = price_update(&mut e, FEED, 1, -8, exp - 1, exp + 1, Address::new_unique());
    let err = resolve_oracle(&mut e, &yes, &m, &fake).unwrap_err();
    assert!(err.contains(&custom(17)), "{err}");
    // Wrong feed is refused.
    let other = price_update(&mut e, [1; 32], 16_000_000_000, -8, exp - 1, exp + 1, PYTH_RECEIVER);
    let err = resolve_oracle(&mut e, &yes, &m, &other).unwrap_err();
    assert!(err.contains(&custom(18)), "{err}");
    // An update that does not cover the expiry instant (cherry-picked later price) is refused.
    let later = price_update(&mut e, FEED, 20_000_000_000, -8, exp + 2, exp + 3, PYTH_RECEIVER);
    let err = resolve_oracle(&mut e, &yes, &m, &later).unwrap_err();
    assert!(err.contains(&custom(19)), "{err}");
    // A covering update published too late (> max_delay) is refused.
    let slow = price_update(&mut e, FEED, 20_000_000_000, -8, exp - 1, exp + 61, PYTH_RECEIVER);
    let err = resolve_oracle(&mut e, &yes, &m, &slow).unwrap_err();
    assert!(err.contains(&custom(19)), "{err}");
    // The covering update: $149.99 < $150.00, so NO (outcome 0) wins. Anyone can submit it.
    let cover = price_update(&mut e, FEED, 14_999_000_000, -8, exp - 1, exp + 1, PYTH_RECEIVER);
    let (keeper, _) = e.user(0);
    resolve_oracle(&mut e, &keeper, &m, &cover).unwrap();
    let mk = e.market(&m);
    assert_eq!((mk.status, mk.winner), (1, 0));
    let err = resolve_oracle(&mut e, &keeper, &m, &cover).unwrap_err();
    assert!(err.contains(&custom(5)), "{err}");
    let b0 = e.balance(&no_ta);
    e.redeem(&no, &no_ta, &m, &v).unwrap();
    assert_eq!(e.balance(&no_ta) - b0, 3 * UNIT);
    let err = e.redeem(&yes, &yes_ta, &m, &v).unwrap_err();
    assert!(err.contains(&custom(10)), "{err}");
    // Vault still covers the fees after paying the winner.
    assert!(e.balance(&v) >= e.market(&m).fees_accrued);
}

#[test]
fn pyth_market_config_guards_and_fallback() {
    let mut e = Env::new();
    set_time(&mut e, T0);
    let (auth, auth_ta) = e.user(1_000 * UNIT);
    for (id, n, cfg) in [
        (20, 3, sol_cfg(0)),                                            // price markets are binary
        (21, 2, MarketConfig { expiry: T0 - 1, ..sol_cfg(0) }),        // expiry in the past
        (22, 2, MarketConfig { max_delay: 0, ..sol_cfg(0) }),          // no settlement window
        (23, 2, MarketConfig { feed_id: [0; 32], ..sol_cfg(0) }),      // no feed
        (24, 2, MarketConfig { oracle: 0, ..sol_cfg(0) }),             // stray oracle fields on a manual market
        (25, 2, MarketConfig { oracle: 9, ..sol_cfg(0) }),             // unknown oracle kind
    ] {
        let err = create_v2(&mut e, &auth, &auth_ta, id, n, WAD, cfg).unwrap_err();
        assert!(err.contains(&custom(14)), "id {id}: {err}");
    }
    // If no covering update is ever posted, the creator can resolve only after the fallback delay.
    let (m, _) = create_v2(&mut e, &auth, &auth_ta, 30, 2, WAD, sol_cfg(0)).unwrap();
    set_time(&mut e, T0 + 3_600 + 60 + lmsr_sol::FALLBACK_SECS);
    let err = e.resolve(&auth, &m, 1).unwrap_err();
    assert!(err.contains(&custom(20)), "{err}");
    set_time(&mut e, T0 + 3_600 + 60 + lmsr_sol::FALLBACK_SECS + 1);
    e.resolve(&auth, &m, 1).unwrap();
    assert_eq!(e.market(&m).winner, 1);
}

#[test]
fn random_sequences_with_fees_stay_solvent_after_fee_withdrawal() {
    let mut seed: u64 = 20261201;
    let mut rnd = move |hi: u64| {
        seed = seed.wrapping_mul(6364136223846793005).wrapping_add(1442695040888963407);
        (seed >> 33) % hi
    };
    for (round, n) in [2u8, 3, 8].into_iter().enumerate() {
        let mut e = Env::new();
        let (auth, auth_ta) = e.user(10_000 * UNIT);
        let b = (5 + rnd(200) as u128) * WAD;
        let fee_bps = [10u16, 100, 1_000][round];
        let (m, v) = create_v2(&mut e, &auth, &auth_ta, round as u64, n, b, MarketConfig { fee_bps, ..Default::default() }).unwrap();
        let traders: Vec<(Keypair, Address)> = (0..4).map(|_| e.user(100_000 * UNIT)).collect();
        for _ in 0..40 {
            let (t, ta) = &traders[rnd(4) as usize];
            let o = rnd(n as u64) as u8;
            let held = e.svm.get_account(&e.pos(&m, &t.pubkey())).map(|_| e.position(&m, &t.pubkey()).shares[o as usize]).unwrap_or(0);
            if held > 0 && rnd(2) == 0 {
                e.sell(t, ta, &m, &v, o, 1 + rnd(held), 0).unwrap();
            } else {
                e.buy(t, ta, &m, &v, o, 1 + rnd(3 * (b / WAD) as u64 * UNIT), u64::MAX).unwrap();
            }
            let mk = e.market(&m);
            let worst = mk.q.iter().max().unwrap() / 10u128.pow(12);
            assert!(e.balance(&v) as u128 >= worst + mk.fees_accrued as u128, "reserve + fees not covered");
            if rnd(10) == 0 && mk.fees_accrued > 0 {
                withdraw_fees(&mut e, &auth, &m, &v, &auth_ta).unwrap();
            }
        }
        let winner = rnd(n as u64) as u8;
        e.resolve(&auth, &m, winner).unwrap();
        if e.market(&m).fees_accrued > 0 {
            withdraw_fees(&mut e, &auth, &m, &v, &auth_ta).unwrap();
        }
        for (t, ta) in &traders {
            let s = e.svm.get_account(&e.pos(&m, &t.pubkey())).map(|_| e.position(&m, &t.pubkey()).shares[winner as usize]).unwrap_or(0);
            if s > 0 {
                let b0 = e.balance(ta);
                e.redeem(t, ta, &m, &v).unwrap();
                assert_eq!(e.balance(ta) - b0, s);
            }
        }
    }
}

#[test]
fn pyth_push_feed_market_settles_from_sponsored_account_only() {
    let mut e = Env::new();
    set_time(&mut e, T0);
    let (auth, auth_ta) = e.user(1_000 * UNIT);
    let cfg = MarketConfig { oracle: 2, max_delay: 45, ..sol_cfg(0) };
    let (m, v) = create_v2(&mut e, &auth, &auth_ta, 40, 2, 10 * WAD, cfg).unwrap();
    let (yes, yes_ta) = e.user(1_000 * UNIT);
    e.buy(&yes, &yes_ta, &m, &v, 1, 4 * UNIT, u64::MAX).unwrap();
    let exp = T0 + 3_600;
    set_time(&mut e, exp + 20);
    let push = a(lmsr_sol::push_feed_address(&FEED));
    // A look-alike account at another address is refused, even with valid data.
    let other = price_update(&mut e, FEED, 15_100_000_000, -8, exp + 9, exp + 10, PYTH_RECEIVER);
    let err = resolve_oracle(&mut e, &yes, &m, &other).unwrap_err();
    assert!(err.contains(&custom(19)), "{err}");
    // The sponsored account still holding a pre-expiry push is refused.
    price_update_at(&mut e, push, FEED, 15_100_000_000, -8, exp - 13, exp - 12, PYTH_RECEIVER);
    let err = resolve_oracle(&mut e, &yes, &m, &push).unwrap_err();
    assert!(err.contains(&custom(19)), "{err}");
    // First push inside the window ($151.00 >= $150.00): YES wins.
    price_update_at(&mut e, push, FEED, 15_100_000_000, -8, exp + 9, exp + 10, PYTH_RECEIVER);
    resolve_oracle(&mut e, &yes, &m, &push).unwrap();
    assert_eq!(e.market(&m).winner, 1);
    let b0 = e.balance(&yes_ta);
    e.redeem(&yes, &yes_ta, &m, &v).unwrap();
    assert_eq!(e.balance(&yes_ta) - b0, 4 * UNIT);
}
