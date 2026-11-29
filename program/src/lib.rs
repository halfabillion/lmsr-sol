//! lmsr-sol: an N-outcome LMSR prediction-market maker as a native Solana
//! program. Collateral is any SPL token (devnet uses a test mint). Shares are
//! denominated in the collateral's base units: one winning share redeems for
//! one base unit.
//!
//! Instructions (first byte is the tag, little-endian fields follow):
//! * 0 `CreateMarket { market_id: u64, n: u8, b_wad: u128 }`
//! * 1 `Buy  { outcome: u8, amount: u64, max_cost: u64 }`
//! * 2 `Sell { outcome: u8, amount: u64, min_payout: u64 }`
//! * 3 `Resolve { winner: u8 }`
//! * 4 `Redeem`
//! * 5 `CreateMarketV2 { market_id, n, b_wad, fee_bps: u16, oracle: u8, feed_id: [u8;32],
//!   strike: i64, strike_expo: i32, expiry: i64, max_delay: u32 }`
//! * 6 `ResolveWithOracle` (permissionless; Pyth PriceUpdateV2 account)
//! * 7 `WithdrawFees` (market authority)
//!
//! Fees: `fee_bps` is charged on top of a buy's cost and out of a sell's
//! payout, rounded up, and kept in the vault outside the LMSR reserve, so the
//! solvency argument for winners is unchanged.
//!
//! Oracle markets (`oracle = 1`, n = 2): trading stops at `expiry`. Anyone can
//! then settle with the verified Pyth update that covers the expiry instant,
//! i.e. `prev_publish_time < expiry <= publish_time`, published within
//! `max_delay` seconds. That update is unique, so the settler cannot pick a
//! favourable price. Outcome 1 wins if price >= strike, else outcome 0.
//! `oracle = 2` uses Pyth's sponsored push-feed account instead (no Hermes
//! key needed): the first push published in `[expiry, expiry + max_delay]`
//! settles it; anyone can submit it, so either side can race to settle.
//! The creator can only resolve by hand if no covering update was posted and
//! `FALLBACK_SECS` have passed after `expiry + max_delay`.
//!
//! Rounding: costs are computed in WAD by `lmsr-math` (buy rounds up, sell
//! rounds down) and then converted to base units with the same policy
//! (buy cost ceil, sell payout floor).
#![allow(unexpected_cfgs)]

pub mod state;

use lmsr_math::{
    lmsr_buy_cost_n, lmsr_max_loss, lmsr_sell_payout_n, to_units_down, to_units_up, MathError,
    MAX_OUTCOMES, WAD,
};
use solana_program::{
    account_info::{next_account_info, AccountInfo},
    entrypoint::ProgramResult,
    instruction::{AccountMeta, Instruction},
    log::sol_log_64,
    msg,
    program::{invoke, invoke_signed},
    program_error::ProgramError,
    pubkey,
    pubkey::Pubkey,
    rent::Rent,
    clock::Clock,
    sysvar::Sysvar,
};
use state::{Market, Position, MARKET_LEN, ORACLE_NONE, ORACLE_PYTH, ORACLE_PYTH_PUSH, POSITION_LEN, STATUS_OPEN, STATUS_RESOLVED};

#[cfg(not(feature = "no-entrypoint"))]
solana_program::entrypoint!(process_instruction);

/// SPL Token program (classic).
pub const TOKEN_PROGRAM_ID: Pubkey = pubkey!("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
/// System program.
pub const SYSTEM_PROGRAM_ID: Pubkey = pubkey!("11111111111111111111111111111111");
/// SPL token account size.
pub const TOKEN_ACCOUNT_LEN: u64 = 165;

pub const MARKET_SEED: &[u8] = b"market";
pub const VAULT_SEED: &[u8] = b"vault";
pub const POSITION_SEED: &[u8] = b"position";

/// Pyth Solana Receiver program (same id on devnet and mainnet).
pub const PYTH_RECEIVER_ID: Pubkey = pubkey!("rec5EKMGg6MxZYaMdyBfgwp4d5rB9T1VQH5pJv5LtFJ");
/// Pyth push-oracle program; sponsored feed accounts are PDAs [shard u16 LE, feed_id].
pub const PYTH_PUSH_ORACLE_ID: Pubkey = pubkey!("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");

/// Address of the sponsored push-feed account (shard 0) for a feed id.
pub fn push_feed_address(feed_id: &[u8; 32]) -> Pubkey {
    Pubkey::find_program_address(&[&0u16.to_le_bytes(), feed_id], &PYTH_PUSH_ORACLE_ID).0
}
/// Anchor discriminator of `PriceUpdateV2` = sha256("account:PriceUpdateV2")[..8].
pub const PRICE_UPDATE_V2_DISC: [u8; 8] = [34, 241, 35, 99, 157, 126, 244, 205];
/// Highest allowed trade fee (10%).
pub const MAX_FEE_BPS: u16 = 1_000;
/// Longest allowed settlement delay after expiry.
pub const MAX_DELAY_CAP: u32 = 3_600;
/// After expiry + max_delay + this, the creator may resolve an oracle market by hand.
pub const FALLBACK_SECS: i64 = 3 * 86_400;

/// Liquidity bounds: 0.000001 .. 1e12 tokens (WAD).
pub const MIN_B: u128 = WAD / 1_000_000;
pub const MAX_B: u128 = 1_000_000_000_000 * WAD;

/// Program errors (`ProgramError::Custom(code)`).
#[repr(u32)]
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub enum LmsrError {
    InvalidInstruction = 0,
    BadOutcomeCount = 1,
    BadLiquidity = 2,
    BadOutcome = 3,
    SlippageExceeded = 4,
    MarketNotOpen = 5,
    MarketNotResolved = 6,
    Unauthorized = 7,
    WrongAccount = 8,
    InsufficientShares = 9,
    ZeroAmount = 10,
    MathOverflow = 11,
    BadMint = 12,
    FeeTooHigh = 13,
    BadOracleConfig = 14,
    MarketExpired = 15,
    TooEarly = 16,
    BadPriceUpdate = 17,
    WrongFeed = 18,
    PriceNotAtExpiry = 19,
    OracleMarket = 20,
}

impl From<LmsrError> for ProgramError {
    fn from(e: LmsrError) -> Self {
        ProgramError::Custom(e as u32)
    }
}

fn math(e: MathError) -> ProgramError {
    match e {
        MathError::BadOutcome => LmsrError::BadOutcome.into(),
        MathError::InsufficientShares => LmsrError::InsufficientShares.into(),
        _ => LmsrError::MathOverflow.into(),
    }
}

/// Decoded instruction.
#[derive(Debug, Clone, PartialEq, Eq)]
pub enum LmsrInstruction {
    CreateMarket { market_id: u64, n: u8, b_wad: u128 },
    Buy { outcome: u8, amount: u64, max_cost: u64 },
    Sell { outcome: u8, amount: u64, min_payout: u64 },
    Resolve { winner: u8 },
    Redeem,
    CreateMarketV2 { market_id: u64, n: u8, b_wad: u128, cfg: MarketConfig },
    ResolveWithOracle,
    WithdrawFees,
}

/// v0.2 market options.
#[derive(Debug, Clone, Copy, PartialEq, Eq, Default)]
pub struct MarketConfig {
    pub fee_bps: u16,
    pub oracle: u8,
    pub feed_id: [u8; 32],
    pub strike: i64,
    pub strike_expo: i32,
    pub expiry: i64,
    pub max_delay: u32,
}

fn rd_u64(d: &[u8], at: usize) -> Result<u64, ProgramError> {
    d.get(at..at + 8)
        .map(|s| u64::from_le_bytes(s.try_into().unwrap()))
        .ok_or_else(|| LmsrError::InvalidInstruction.into())
}

impl LmsrInstruction {
    pub fn unpack(data: &[u8]) -> Result<Self, ProgramError> {
        let (&tag, rest) = data.split_first().ok_or(LmsrError::InvalidInstruction)?;
        let byte = |at: usize| rest.get(at).copied().ok_or(LmsrError::InvalidInstruction);
        Ok(match tag {
            0 => {
                let b = rest.get(9..25).ok_or(LmsrError::InvalidInstruction)?;
                LmsrInstruction::CreateMarket {
                    market_id: rd_u64(rest, 0)?,
                    n: byte(8)?,
                    b_wad: u128::from_le_bytes(b.try_into().unwrap()),
                }
            }
            1 => LmsrInstruction::Buy { outcome: byte(0)?, amount: rd_u64(rest, 1)?, max_cost: rd_u64(rest, 9)? },
            2 => LmsrInstruction::Sell { outcome: byte(0)?, amount: rd_u64(rest, 1)?, min_payout: rd_u64(rest, 9)? },
            3 => LmsrInstruction::Resolve { winner: byte(0)? },
            4 => LmsrInstruction::Redeem,
            5 => {
                let r = rest.get(..85).ok_or(LmsrError::InvalidInstruction)?;
                LmsrInstruction::CreateMarketV2 {
                    market_id: rd_u64(r, 0)?,
                    n: r[8],
                    b_wad: u128::from_le_bytes(r[9..25].try_into().unwrap()),
                    cfg: MarketConfig {
                        fee_bps: u16::from_le_bytes(r[25..27].try_into().unwrap()),
                        oracle: r[27],
                        feed_id: r[28..60].try_into().unwrap(),
                        strike: i64::from_le_bytes(r[60..68].try_into().unwrap()),
                        strike_expo: i32::from_le_bytes(r[68..72].try_into().unwrap()),
                        expiry: i64::from_le_bytes(r[72..80].try_into().unwrap()),
                        max_delay: u32::from_le_bytes(r[80..84].try_into().unwrap()),
                    },
                }
            }
            6 => LmsrInstruction::ResolveWithOracle,
            7 => LmsrInstruction::WithdrawFees,
            _ => return Err(LmsrError::InvalidInstruction.into()),
        })
    }

    pub fn pack(&self) -> Vec<u8> {
        let mut v = Vec::with_capacity(26);
        match self {
            LmsrInstruction::CreateMarket { market_id, n, b_wad } => {
                v.push(0);
                v.extend_from_slice(&market_id.to_le_bytes());
                v.push(*n);
                v.extend_from_slice(&b_wad.to_le_bytes());
            }
            LmsrInstruction::Buy { outcome, amount, max_cost } => {
                v.push(1);
                v.push(*outcome);
                v.extend_from_slice(&amount.to_le_bytes());
                v.extend_from_slice(&max_cost.to_le_bytes());
            }
            LmsrInstruction::Sell { outcome, amount, min_payout } => {
                v.push(2);
                v.push(*outcome);
                v.extend_from_slice(&amount.to_le_bytes());
                v.extend_from_slice(&min_payout.to_le_bytes());
            }
            LmsrInstruction::Resolve { winner } => {
                v.push(3);
                v.push(*winner);
            }
            LmsrInstruction::Redeem => v.push(4),
            LmsrInstruction::CreateMarketV2 { market_id, n, b_wad, cfg } => {
                v.push(5);
                v.extend_from_slice(&market_id.to_le_bytes());
                v.push(*n);
                v.extend_from_slice(&b_wad.to_le_bytes());
                v.extend_from_slice(&cfg.fee_bps.to_le_bytes());
                v.push(cfg.oracle);
                v.extend_from_slice(&cfg.feed_id);
                v.extend_from_slice(&cfg.strike.to_le_bytes());
                v.extend_from_slice(&cfg.strike_expo.to_le_bytes());
                v.extend_from_slice(&cfg.expiry.to_le_bytes());
                v.extend_from_slice(&cfg.max_delay.to_le_bytes());
                v.push(0); // reserved
            }
            LmsrInstruction::ResolveWithOracle => v.push(6),
            LmsrInstruction::WithdrawFees => v.push(7),
        }
        v
    }
}

/// PDA helpers (also used by clients and tests).
pub fn market_pda(program_id: &Pubkey, authority: &Pubkey, market_id: u64) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[MARKET_SEED, authority.as_ref(), &market_id.to_le_bytes()], program_id)
}
pub fn vault_pda(program_id: &Pubkey, market: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[VAULT_SEED, market.as_ref()], program_id)
}
pub fn position_pda(program_id: &Pubkey, market: &Pubkey, owner: &Pubkey) -> (Pubkey, u8) {
    Pubkey::find_program_address(&[POSITION_SEED, market.as_ref(), owner.as_ref()], program_id)
}

pub fn process_instruction(program_id: &Pubkey, accounts: &[AccountInfo], data: &[u8]) -> ProgramResult {
    match LmsrInstruction::unpack(data)? {
        LmsrInstruction::CreateMarket { market_id, n, b_wad } => {
            create_market(program_id, accounts, market_id, n, b_wad, MarketConfig::default())
        }
        LmsrInstruction::CreateMarketV2 { market_id, n, b_wad, cfg } => create_market(program_id, accounts, market_id, n, b_wad, cfg),
        LmsrInstruction::ResolveWithOracle => resolve_with_oracle(program_id, accounts),
        LmsrInstruction::WithdrawFees => withdraw_fees(program_id, accounts),
        LmsrInstruction::Buy { outcome, amount, max_cost } => buy(program_id, accounts, outcome, amount, max_cost),
        LmsrInstruction::Sell { outcome, amount, min_payout } => sell(program_id, accounts, outcome, amount, min_payout),
        LmsrInstruction::Resolve { winner } => resolve(program_id, accounts, winner),
        LmsrInstruction::Redeem => redeem(program_id, accounts),
    }
}

// ---------------------------------------------------------------------------
// Raw CPI builders (System CreateAccount, Token InitializeAccount3 / Transfer)
// so the program has no dependency beyond solana-program.
// ---------------------------------------------------------------------------

fn ix_create_account(from: &Pubkey, to: &Pubkey, lamports: u64, space: u64, owner: &Pubkey) -> Instruction {
    let mut data = Vec::with_capacity(52);
    data.extend_from_slice(&0u32.to_le_bytes());
    data.extend_from_slice(&lamports.to_le_bytes());
    data.extend_from_slice(&space.to_le_bytes());
    data.extend_from_slice(owner.as_ref());
    Instruction {
        program_id: SYSTEM_PROGRAM_ID,
        accounts: vec![AccountMeta::new(*from, true), AccountMeta::new(*to, true)],
        data,
    }
}

fn ix_init_token_account3(account: &Pubkey, mint: &Pubkey, owner: &Pubkey) -> Instruction {
    let mut data = Vec::with_capacity(33);
    data.push(18);
    data.extend_from_slice(owner.as_ref());
    Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![AccountMeta::new(*account, false), AccountMeta::new_readonly(*mint, false)],
        data,
    }
}

fn ix_token_transfer(src: &Pubkey, dst: &Pubkey, authority: &Pubkey, amount: u64) -> Instruction {
    let mut data = Vec::with_capacity(9);
    data.push(3);
    data.extend_from_slice(&amount.to_le_bytes());
    Instruction {
        program_id: TOKEN_PROGRAM_ID,
        accounts: vec![
            AccountMeta::new(*src, false),
            AccountMeta::new(*dst, false),
            AccountMeta::new_readonly(*authority, true),
        ],
        data,
    }
}

/// Create a PDA account owned by `owner`, tolerating pre-funded lamports.
#[allow(clippy::too_many_arguments)]
fn create_pda<'a>(
    payer: &AccountInfo<'a>,
    target: &AccountInfo<'a>,
    system: &AccountInfo<'a>,
    space: u64,
    owner: &Pubkey,
    seeds: &[&[u8]],
) -> ProgramResult {
    if target.lamports() > 0 || !target.data_is_empty() {
        return Err(ProgramError::AccountAlreadyInitialized);
    }
    let lamports = Rent::get()?.minimum_balance(space as usize);
    invoke_signed(
        &ix_create_account(payer.key, target.key, lamports, space, owner),
        &[payer.clone(), target.clone(), system.clone()],
        &[seeds],
    )
}

fn check_token_program(a: &AccountInfo) -> ProgramResult {
    if *a.key != TOKEN_PROGRAM_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    Ok(())
}

fn load_market(program_id: &Pubkey, a: &AccountInfo) -> Result<Market, ProgramError> {
    if a.owner != program_id {
        return Err(ProgramError::IncorrectProgramId);
    }
    Market::unpack(&a.try_borrow_data()?)
}

fn scale_of(decimals: u8) -> u128 {
    10u128.pow(18 - decimals as u32)
}

// ---------------------------------------------------------------------------

/// Accounts: 0 authority [signer, writable], 1 market PDA [w], 2 vault PDA [w],
/// 3 mint, 4 authority token account [w], 5 token program, 6 system program.
/// Locks the subsidy lmsr_max_loss(b, n) (ceil to base units) in the vault.
fn create_market(program_id: &Pubkey, accounts: &[AccountInfo], market_id: u64, n: u8, b_wad: u128, cfg: MarketConfig) -> ProgramResult {
    let it = &mut accounts.iter();
    let authority = next_account_info(it)?;
    let market_ai = next_account_info(it)?;
    let vault_ai = next_account_info(it)?;
    let mint_ai = next_account_info(it)?;
    let auth_token = next_account_info(it)?;
    let token_prog = next_account_info(it)?;
    let system = next_account_info(it)?;

    if !authority.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    check_token_program(token_prog)?;
    if *system.key != SYSTEM_PROGRAM_ID {
        return Err(ProgramError::IncorrectProgramId);
    }
    if !(2..=MAX_OUTCOMES as u8).contains(&n) {
        return Err(LmsrError::BadOutcomeCount.into());
    }
    if !(MIN_B..=MAX_B).contains(&b_wad) {
        return Err(LmsrError::BadLiquidity.into());
    }
    if cfg.fee_bps > MAX_FEE_BPS {
        return Err(LmsrError::FeeTooHigh.into());
    }
    match cfg.oracle {
        ORACLE_NONE => {
            if cfg != (MarketConfig { fee_bps: cfg.fee_bps, ..MarketConfig::default() }) {
                return Err(LmsrError::BadOracleConfig.into());
            }
        }
        ORACLE_PYTH | ORACLE_PYTH_PUSH => {
            let now = Clock::get()?.unix_timestamp;
            if n != 2
                || cfg.expiry <= now
                || cfg.max_delay == 0
                || cfg.max_delay > MAX_DELAY_CAP
                || cfg.feed_id == [0; 32]
                || !(-18..=0).contains(&cfg.strike_expo)
                || cfg.strike <= 0
            {
                return Err(LmsrError::BadOracleConfig.into());
            }
        }
        _ => return Err(LmsrError::BadOracleConfig.into()),
    }
    // Mint: owned by the token program, 82 bytes, decimals at offset 44, initialized at 45.
    if *mint_ai.owner != TOKEN_PROGRAM_ID {
        return Err(LmsrError::BadMint.into());
    }
    let decimals = {
        let d = mint_ai.try_borrow_data()?;
        if d.len() != 82 || d[45] != 1 || d[44] > 18 {
            return Err(LmsrError::BadMint.into());
        }
        d[44]
    };

    let (mkey, mbump) = market_pda(program_id, authority.key, market_id);
    if mkey != *market_ai.key {
        return Err(LmsrError::WrongAccount.into());
    }
    let (vkey, vbump) = vault_pda(program_id, &mkey);
    if vkey != *vault_ai.key {
        return Err(LmsrError::WrongAccount.into());
    }

    let id_bytes = market_id.to_le_bytes();
    create_pda(authority, market_ai, system, MARKET_LEN as u64, program_id,
        &[MARKET_SEED, authority.key.as_ref(), &id_bytes, &[mbump]])?;
    create_pda(authority, vault_ai, system, TOKEN_ACCOUNT_LEN, &TOKEN_PROGRAM_ID,
        &[VAULT_SEED, mkey.as_ref(), &[vbump]])?;
    invoke(&ix_init_token_account3(&vkey, mint_ai.key, &mkey), &[vault_ai.clone(), mint_ai.clone()])?;

    let scale = scale_of(decimals);
    let subsidy = to_units_up(lmsr_max_loss(b_wad, n as usize).map_err(math)?, scale).map_err(math)?;
    invoke(
        &ix_token_transfer(auth_token.key, &vkey, authority.key, subsidy),
        &[auth_token.clone(), vault_ai.clone(), authority.clone(), token_prog.clone()],
    )?;

    let m = Market {
        bump: mbump,
        vault_bump: vbump,
        n,
        status: STATUS_OPEN,
        winner: 0,
        decimals,
        authority: *authority.key,
        mint: *mint_ai.key,
        vault: vkey,
        market_id,
        b_wad,
        subsidy,
        q: [0; MAX_OUTCOMES],
        fee_bps: cfg.fee_bps,
        fees_accrued: 0,
        oracle: cfg.oracle,
        feed_id: cfg.feed_id,
        strike: cfg.strike,
        strike_expo: cfg.strike_expo,
        expiry: cfg.expiry,
        max_delay: cfg.max_delay,
    };
    m.pack(&mut market_ai.try_borrow_mut_data()?)?;
    msg!("lmsr: market created (n, subsidy)");
    sol_log_64(n as u64, subsidy, 0, 0, 0);
    Ok(())
}

/// Accounts: 0 trader [signer, writable], 1 market [w], 2 position PDA [w],
/// 3 vault [w], 4 trader token account [w], 5 token program, 6 system program.
fn buy(program_id: &Pubkey, accounts: &[AccountInfo], outcome: u8, amount: u64, max_cost: u64) -> ProgramResult {
    let it = &mut accounts.iter();
    let trader = next_account_info(it)?;
    let market_ai = next_account_info(it)?;
    let pos_ai = next_account_info(it)?;
    let vault_ai = next_account_info(it)?;
    let trader_token = next_account_info(it)?;
    let token_prog = next_account_info(it)?;
    let system = next_account_info(it)?;

    if !trader.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    check_token_program(token_prog)?;
    let mut m = load_market(program_id, market_ai)?;
    if m.status != STATUS_OPEN {
        return Err(LmsrError::MarketNotOpen.into());
    }
    if outcome >= m.n {
        return Err(LmsrError::BadOutcome.into());
    }
    if amount == 0 {
        return Err(LmsrError::ZeroAmount.into());
    }
    if *vault_ai.key != m.vault {
        return Err(LmsrError::WrongAccount.into());
    }
    check_not_expired(&m)?;
    let mut pos = open_position(program_id, market_ai.key, trader, pos_ai, Some(system))?;

    let scale = scale_of(m.decimals);
    let n = m.n as usize;
    let delta = amount as u128 * scale;
    let cost_wad = lmsr_buy_cost_n(&m.q[..n], m.b_wad, outcome as usize, delta).map_err(math)?;
    let cost = to_units_up(cost_wad, scale).map_err(math)?;
    let fee = fee_on(cost, m.fee_bps)?;
    let total = cost.checked_add(fee).ok_or(LmsrError::MathOverflow)?;
    if total > max_cost {
        return Err(LmsrError::SlippageExceeded.into());
    }
    m.fees_accrued = m.fees_accrued.checked_add(fee).ok_or(LmsrError::MathOverflow)?;
    invoke(
        &ix_token_transfer(trader_token.key, vault_ai.key, trader.key, total),
        &[trader_token.clone(), vault_ai.clone(), trader.clone(), token_prog.clone()],
    )?;
    let i = outcome as usize;
    m.q[i] = m.q[i].checked_add(delta).ok_or(LmsrError::MathOverflow)?;
    pos.shares[i] = pos.shares[i].checked_add(amount).ok_or(LmsrError::MathOverflow)?;
    m.pack(&mut market_ai.try_borrow_mut_data()?)?;
    pos.pack(&mut pos_ai.try_borrow_mut_data()?)?;
    msg!("lmsr: buy (outcome, shares, cost, fee)");
    sol_log_64(outcome as u64, amount, cost, fee, 0);
    Ok(())
}

/// Accounts: 0 trader [signer], 1 market [w], 2 position [w], 3 vault [w],
/// 4 trader token account [w], 5 token program.
fn sell(program_id: &Pubkey, accounts: &[AccountInfo], outcome: u8, amount: u64, min_payout: u64) -> ProgramResult {
    let it = &mut accounts.iter();
    let trader = next_account_info(it)?;
    let market_ai = next_account_info(it)?;
    let pos_ai = next_account_info(it)?;
    let vault_ai = next_account_info(it)?;
    let trader_token = next_account_info(it)?;
    let token_prog = next_account_info(it)?;

    if !trader.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    check_token_program(token_prog)?;
    let mut m = load_market(program_id, market_ai)?;
    if m.status != STATUS_OPEN {
        return Err(LmsrError::MarketNotOpen.into());
    }
    if outcome >= m.n {
        return Err(LmsrError::BadOutcome.into());
    }
    if amount == 0 {
        return Err(LmsrError::ZeroAmount.into());
    }
    if *vault_ai.key != m.vault {
        return Err(LmsrError::WrongAccount.into());
    }
    check_not_expired(&m)?;
    let mut pos = open_position(program_id, market_ai.key, trader, pos_ai, None)?;
    let i = outcome as usize;
    if pos.shares[i] < amount {
        return Err(LmsrError::InsufficientShares.into());
    }

    let scale = scale_of(m.decimals);
    let n = m.n as usize;
    let delta = amount as u128 * scale;
    let pay_wad = lmsr_sell_payout_n(&m.q[..n], m.b_wad, i, delta).map_err(math)?;
    let gross = to_units_down(pay_wad, scale).map_err(math)?;
    let fee = fee_on(gross, m.fee_bps)?.min(gross);
    let payout = gross - fee;
    if payout < min_payout {
        return Err(LmsrError::SlippageExceeded.into());
    }
    m.fees_accrued = m.fees_accrued.checked_add(fee).ok_or(LmsrError::MathOverflow)?;
    m.q[i] -= delta;
    pos.shares[i] -= amount;
    m.pack(&mut market_ai.try_borrow_mut_data()?)?;
    pos.pack(&mut pos_ai.try_borrow_mut_data()?)?;
    if payout > 0 {
        vault_transfer(&m, market_ai, vault_ai, trader_token, token_prog, payout)?;
    }
    msg!("lmsr: sell (outcome, shares, payout, fee)");
    sol_log_64(outcome as u64, amount, payout, fee, 0);
    Ok(())
}

/// Accounts: 0 authority [signer], 1 market [w].
fn resolve(program_id: &Pubkey, accounts: &[AccountInfo], winner: u8) -> ProgramResult {
    let it = &mut accounts.iter();
    let authority = next_account_info(it)?;
    let market_ai = next_account_info(it)?;
    let mut m = load_market(program_id, market_ai)?;
    if !authority.is_signer || *authority.key != m.authority {
        return Err(LmsrError::Unauthorized.into());
    }
    if m.status != STATUS_OPEN {
        return Err(LmsrError::MarketNotOpen.into());
    }
    if winner >= m.n {
        return Err(LmsrError::BadOutcome.into());
    }
    if m.oracle != ORACLE_NONE {
        let now = Clock::get()?.unix_timestamp;
        let open_at = m.expiry.saturating_add(m.max_delay as i64).saturating_add(FALLBACK_SECS);
        if now <= open_at {
            return Err(LmsrError::OracleMarket.into());
        }
    }
    m.status = STATUS_RESOLVED;
    m.winner = winner;
    m.pack(&mut market_ai.try_borrow_mut_data()?)?;
    msg!("lmsr: resolved (winner)");
    sol_log_64(winner as u64, 0, 0, 0, 0);
    Ok(())
}

/// Accounts: 0 trader [signer], 1 market [w], 2 position [w], 3 vault [w],
/// 4 trader token account [w], 5 token program. Pays 1 base unit per winning share.
fn redeem(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let trader = next_account_info(it)?;
    let market_ai = next_account_info(it)?;
    let pos_ai = next_account_info(it)?;
    let vault_ai = next_account_info(it)?;
    let trader_token = next_account_info(it)?;
    let token_prog = next_account_info(it)?;
    if !trader.is_signer {
        return Err(ProgramError::MissingRequiredSignature);
    }
    check_token_program(token_prog)?;
    let m = load_market(program_id, market_ai)?;
    if m.status != STATUS_RESOLVED {
        return Err(LmsrError::MarketNotResolved.into());
    }
    if *vault_ai.key != m.vault {
        return Err(LmsrError::WrongAccount.into());
    }
    let mut pos = open_position(program_id, market_ai.key, trader, pos_ai, None)?;
    let w = m.winner as usize;
    let payout = pos.shares[w];
    if payout == 0 {
        return Err(LmsrError::ZeroAmount.into());
    }
    pos.shares = [0; MAX_OUTCOMES];
    pos.pack(&mut pos_ai.try_borrow_mut_data()?)?;
    vault_transfer(&m, market_ai, vault_ai, trader_token, token_prog, payout)?;
    msg!("lmsr: redeemed (payout)");
    sol_log_64(payout, 0, 0, 0, 0);
    Ok(())
}

fn vault_transfer<'a>(
    m: &Market,
    market_ai: &AccountInfo<'a>,
    vault_ai: &AccountInfo<'a>,
    dst: &AccountInfo<'a>,
    token_prog: &AccountInfo<'a>,
    amount: u64,
) -> ProgramResult {
    let id_bytes = m.market_id.to_le_bytes();
    invoke_signed(
        &ix_token_transfer(vault_ai.key, dst.key, market_ai.key, amount),
        &[vault_ai.clone(), dst.clone(), market_ai.clone(), token_prog.clone()],
        &[&[MARKET_SEED, m.authority.as_ref(), &id_bytes, &[m.bump]]],
    )
}

/// Load the trader's position PDA, creating it on first buy.
fn open_position<'a>(
    program_id: &Pubkey,
    market: &Pubkey,
    trader: &AccountInfo<'a>,
    pos_ai: &AccountInfo<'a>,
    system: Option<&AccountInfo<'a>>,
) -> Result<Position, ProgramError> {
    let (pkey, pbump) = position_pda(program_id, market, trader.key);
    if pkey != *pos_ai.key {
        return Err(LmsrError::WrongAccount.into());
    }
    if pos_ai.data_is_empty() {
        let system = system.ok_or(LmsrError::InsufficientShares)?;
        if *system.key != SYSTEM_PROGRAM_ID {
            return Err(ProgramError::IncorrectProgramId);
        }
        create_pda(trader, pos_ai, system, POSITION_LEN as u64, program_id,
            &[POSITION_SEED, market.as_ref(), trader.key.as_ref(), &[pbump]])?;
        return Ok(Position { bump: pbump, market: *market, owner: *trader.key, shares: [0; MAX_OUTCOMES] });
    }
    if pos_ai.owner != program_id {
        return Err(ProgramError::IncorrectProgramId);
    }
    let p = Position::unpack(&pos_ai.try_borrow_data()?)?;
    if p.market != *market || p.owner != *trader.key {
        return Err(LmsrError::WrongAccount.into());
    }
    Ok(p)
}

fn fee_on(x: u64, bps: u16) -> Result<u64, ProgramError> {
    if bps == 0 {
        return Ok(0);
    }
    let f = (x as u128 * bps as u128).div_ceil(10_000);
    u64::try_from(f).map_err(|_| LmsrError::MathOverflow.into())
}

fn check_not_expired(m: &Market) -> ProgramResult {
    if m.oracle != ORACLE_NONE && Clock::get()?.unix_timestamp >= m.expiry {
        return Err(LmsrError::MarketExpired.into());
    }
    Ok(())
}

/// Fields read from a fully verified Pyth `PriceUpdateV2` account.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct PythPrice {
    pub feed_id: [u8; 32],
    pub price: i64,
    pub conf: u64,
    pub expo: i32,
    pub publish_time: i64,
    pub prev_publish_time: i64,
}

/// Parse a `PriceUpdateV2` (Anchor/Borsh). Only `VerificationLevel::Full`
/// (Borsh tag 1, one byte) is accepted, so the message starts at offset 41.
pub fn parse_price_update(d: &[u8]) -> Result<PythPrice, ProgramError> {
    if d.len() < 41 + 68 || d[..8] != PRICE_UPDATE_V2_DISC || d[40] != 1 {
        return Err(LmsrError::BadPriceUpdate.into());
    }
    let m = &d[41..];
    let i64_at = |at: usize| i64::from_le_bytes(m[at..at + 8].try_into().unwrap());
    Ok(PythPrice {
        feed_id: m[0..32].try_into().unwrap(),
        price: i64_at(32),
        conf: u64::from_le_bytes(m[40..48].try_into().unwrap()),
        expo: i32::from_le_bytes(m[48..52].try_into().unwrap()),
        publish_time: i64_at(52),
        prev_publish_time: i64_at(60),
    })
}

/// true if price*10^expo >= strike*10^strike_expo (exact, in i128).
pub fn at_or_above(price: i64, expo: i32, strike: i64, strike_expo: i32) -> Result<bool, ProgramError> {
    let lo = expo.min(strike_expo);
    let up = |v: i64, e: i32| -> Result<i128, ProgramError> {
        let k = (e - lo) as u32;
        if k > 30 {
            return Err(LmsrError::MathOverflow.into());
        }
        (v as i128).checked_mul(10i128.pow(k)).ok_or_else(|| LmsrError::MathOverflow.into())
    };
    Ok(up(price, expo)? >= up(strike, strike_expo)?)
}

/// Accounts: 0 market [w], 1 Pyth PriceUpdateV2 account. Permissionless.
fn resolve_with_oracle(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let market_ai = next_account_info(it)?;
    let update_ai = next_account_info(it)?;
    let mut m = load_market(program_id, market_ai)?;
    if m.oracle != ORACLE_PYTH && m.oracle != ORACLE_PYTH_PUSH {
        return Err(LmsrError::BadOracleConfig.into());
    }
    if m.status != STATUS_OPEN {
        return Err(LmsrError::MarketNotOpen.into());
    }
    if *update_ai.owner != PYTH_RECEIVER_ID {
        return Err(LmsrError::BadPriceUpdate.into());
    }
    let pu = parse_price_update(&update_ai.try_borrow_data()?)?;
    if pu.feed_id != m.feed_id {
        return Err(LmsrError::WrongFeed.into());
    }
    let now = Clock::get()?.unix_timestamp;
    if now < m.expiry {
        return Err(LmsrError::TooEarly.into());
    }
    let in_window = m.expiry <= pu.publish_time && pu.publish_time <= m.expiry.saturating_add(m.max_delay as i64);
    let ok = if m.oracle == ORACLE_PYTH {
        // Pull mode: the unique update covering the expiry instant.
        in_window && pu.prev_publish_time < m.expiry
    } else {
        // Push mode: only Pyth's sponsored pusher writes this account, so the
        // settler can only use a push that actually landed in the window.
        in_window && *update_ai.key == push_feed_address(&m.feed_id)
    };
    if !ok {
        return Err(LmsrError::PriceNotAtExpiry.into());
    }
    if pu.price <= 0 {
        return Err(LmsrError::BadPriceUpdate.into());
    }
    let winner = at_or_above(pu.price, pu.expo, m.strike, m.strike_expo)? as u8;
    m.status = STATUS_RESOLVED;
    m.winner = winner;
    m.pack(&mut market_ai.try_borrow_mut_data()?)?;
    msg!("lmsr: oracle resolved (winner, price, expo, publish_time)");
    sol_log_64(winner as u64, pu.price as u64, pu.expo as u64, pu.publish_time as u64, 0);
    Ok(())
}

/// Accounts: 0 authority [signer], 1 market [w], 2 vault [w],
/// 3 authority token account [w], 4 token program. Pays out accrued fees.
fn withdraw_fees(program_id: &Pubkey, accounts: &[AccountInfo]) -> ProgramResult {
    let it = &mut accounts.iter();
    let authority = next_account_info(it)?;
    let market_ai = next_account_info(it)?;
    let vault_ai = next_account_info(it)?;
    let dst = next_account_info(it)?;
    let token_prog = next_account_info(it)?;
    check_token_program(token_prog)?;
    let mut m = load_market(program_id, market_ai)?;
    if !authority.is_signer || *authority.key != m.authority {
        return Err(LmsrError::Unauthorized.into());
    }
    if *vault_ai.key != m.vault {
        return Err(LmsrError::WrongAccount.into());
    }
    let amount = m.fees_accrued;
    if amount == 0 {
        return Err(LmsrError::ZeroAmount.into());
    }
    m.fees_accrued = 0;
    m.pack(&mut market_ai.try_borrow_mut_data()?)?;
    vault_transfer(&m, market_ai, vault_ai, dst, token_prog, amount)?;
    msg!("lmsr: fees withdrawn");
    sol_log_64(amount, 0, 0, 0, 0);
    Ok(())
}
