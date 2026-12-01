# lmsr-sol

An N-outcome **LMSR prediction-market maker** as a native Solana program
(2 to 8 outcomes, any SPL token as collateral), with fixed-point math that
rounds every trade in the market maker's favour, so repeated round trips can
never drain the maker one dust unit at a time.

> **Prior work disclosure.** The LMSR design, the WAD fixed-point `exp`/`ln`
> approach, the rounding policy, the error budget and the reference-vector
> generator are ported from our own earlier open-source project
> [github.com/halfabillion/lmsr-fe](https://github.com/halfabillion/lmsr-fe)
> (Apache-2.0, written in Fe for the EVM). This repository is the Solana port:
> the Rust math crate, the on-chain program, the property tests, the LiteSVM
> integration tests and the client scripts are new.

## Demo

**Demo video (2:38, silent with captions):** [watch in the browser](https://halfabillion.github.io/lmsr-sol/video.html) ·
[download the mp4](https://github.com/halfabillion/lmsr-sol/releases/download/v0.1.0-devnet/lmsr-sol-devnet-demo.mp4) (release [v0.1.0-devnet](https://github.com/halfabillion/lmsr-sol/releases/tag/v0.1.0-devnet)) ·
in this repo at [`submit/demo/lmsr-sol-devnet-demo.mp4`](submit/demo/lmsr-sol-devnet-demo.mp4).

It walks through the live devnet program
[`7uKjZAG4m5vFd77rWD1kasKV2YwQrzSaHeeFM6a7NWsz`](https://explorer.solana.com/address/7uKjZAG4m5vFd77rWD1kasKV2YwQrzSaHeeFM6a7NWsz?cluster=devnet):
create_market, buy, sell, the 1-base-unit round-trip proof, resolve and redeem, all on Solana Explorer.

## Built during the hackathon (Solana Perps & Prediction Markets, from 1 Dec 2026)

v0.1 (the LMSR program, tests, devnet deploy) was built 18–21 Nov 2026, before the event.
The v0.2 program code (trade fees, Pyth pull/push self-settling price markets, fee withdrawal)
and the first trading page were written locally on 29 Nov, also before the event (commit
`ead20ac`, dated as written). Done during the hackathon, with commit dates as made:
- Devnet upgrade of the live program to v0.2 and the oracle smoke on the live Pyth feed (1 Dec).
- A long-running self-settling demo market, a permissionless settlement keeper, and the trading
  page published on GitHub Pages pointing at it (1 Dec).
- **Settle and redeem from the page, by anyone** (1 Dec): after expiry the page shows where the
  market is in its settlement window (trading / waiting for Pyth / ready / missed / creator
  fallback) and a "Settle from Pyth" button any connected devnet wallet can press; winners then
  redeem. Checked headlessly on devnet with the page's own code (`scripts/ui-settle-check.mjs`,
  `docs/UI_SETTLE_devnet.json`).
- **Markets home page** (1 Dec): https://halfabillion.github.io/lmsr-sol/app/markets.html lists
  every lmsr-sol market on devnet (read live with `getProgramAccounts`) as cards with live LMSR
  prices, status, countdown, kind, liquidity and fee, with filters; three more devnet markets
  were opened for it (SOL ≥ $75 on 4 Dec, SOL ≥ $70 on 7 Dec, and a 3-outcome SOL price-range market).
- **Trade history, price chart, position PnL and market-maker view** (1 Dec): each market page
  rebuilds its trade tape and probability chart from the program's own logs (no indexer), shows a
  connected wallet's paid / received / mark-to-market value / PnL and payout per outcome, and a
  creator view (subsidy, worst-case loss b·ln n, fees earned, vault vs. largest payout, creator
  net if each outcome wins). Checked headlessly against devnet: replayed shares equal the on-chain
  q vector and position accounts exactly (`scripts/ui-history-check.mjs`).

## What it does

| Instruction | Who | Effect |
|---|---|---|
| `CreateMarket { market_id, n, b }` | creator | Creates the market PDA and a vault token account (PDA) for the collateral mint, and locks the subsidy `b·ln(n)` plus the error budget in the vault |
| `Buy { outcome, amount, max_cost }` | anyone | Pays `cost` (rounded **up**) into the vault, receives `amount` shares of `outcome` |
| `Sell { outcome, amount, min_payout }` | share holder | Returns shares, receives `payout` (rounded **down**) from the vault |
| `Resolve { winner }` | creator | Closes trading and fixes the winning outcome |
| `Redeem` | share holder | Receives 1 collateral base unit per winning share |

**v0.2 (branch `prep/v0.2-oracle-fees-ui`, not yet deployed):**

| Instruction | Who | Effect |
|---|---|---|
| `CreateMarketV2 { …, fee_bps, oracle, feed_id, strike, strike_expo, expiry, max_delay }` | creator | Same as `CreateMarket`, plus an optional trade fee (≤ 10%) and an optional Pyth price rule: "outcome 1 wins if the price is ≥ strike at expiry" |
| `ResolveWithOracle` | **anyone** | Settles a price market from a verified Pyth `PriceUpdateV2` account. No trusted resolver |
| `WithdrawFees` | creator | Pays out the fees held in the vault |

Price markets stop trading at `expiry` and settle in one of two modes:

- **Pull (`oracle = 1`)**: the settler posts the Pyth update that *covers* the
  expiry second, `prev_publish_time < expiry ≤ publish_time`, published within
  `max_delay`. That update is unique, so whoever settles cannot choose a
  favourable price. (Fetching it from Hermes needs a Pyth API key.)
- **Push (`oracle = 2`)**: the settler passes Pyth's sponsored push-feed account
  for that feed (address checked on-chain). The first push published in
  `[expiry, expiry + max_delay]` settles it. No API key needed; either side can
  race to settle.

The account must be owned by the Pyth receiver program, carry the
`PriceUpdateV2` discriminator, be `Full`-verified and match the market's feed id.
The creator cannot resolve a price market by hand unless no valid update
arrived and 3 days have passed after the settlement window.

Fees are charged on top of a buy's cost and out of a sell's payout (rounded
up) and kept in the vault outside the LMSR reserve, so the solvency argument for
winners does not change. A seeded random-sequence test with fees of 0.1%, 1% and
10%, withdrawing fees at random points, checks that every winner is still paid
in full.

Shares are counted in the collateral's base units (with a 6-decimal mint,
1 share = 0.000001 tokens; 1,000,000 shares pay 1 token if they win).
`max_cost` / `min_payout` protect traders from slippage.

## The math

All quantities are WAD fixed point (1e18 = one whole token) in `u128`,
with a 256-bit intermediate for `mul_div`. LMSR is evaluated in max-shifted
log-sum-exp form:

```
C(q)   = m + b · ln( Σ_i exp(-(m - q_i) / b) ),   m = max_i q_i
p_i(q) = exp(-(m - q_i) / b) / Σ_j exp(-(m - q_j) / b)
```

Every exponent is ≤ 0 and the sum lies in `[1, n]`, so `exp` only ever sees
non-positive arguments and `ln` only arguments ≥ 1: no signed fixed point and
no overflow for any book.

- `exp_neg_wad(x) = exp(-x)`: range reduction `x = k·ln2 + r`, Taylor series
  for `exp(r)`, then `2^-k / exp(r)`. Native `u128`, error ≤ a few wei.
- `ln_wad(x)`, `x ≥ 1`: `x = 2^k·y`, `ln y = 2·atanh((y-1)/(y+1))`, series at
  1e36 internal precision; within about 1 wei.

## Rounding policy (maker-protective)

`cost_err_n(b, n) = ceil(b · 64n / 1e18) + 64n` wei is a documented error
budget per cost evaluation (much larger than the measured few wei).

- **Buy** charges `max(C(q') - C(q), 0) + cost_err_n`, never below the exact cost,
  and the WAD amount is converted to base units rounding **up**.
- **Sell** pays `max(C(q) - C(q') - cost_err_n, 0)`, never above the exact payout,
  and the WAD amount is converted to base units rounding **down**.
- Both sides use the same deterministic `C`, so buy-then-sell of the same size
  loses at least `2·cost_err_n` (or everything, for dust). A round trip can
  never profit, and a dust sell pays 0 instead of reverting.
- **Prices** are rounded down, so they sum to at most 1.0 (and within 16 wei
  per outcome of it).
- **Subsidy:** `lmsr_max_loss(b, n) = ceil(b · (ln n + 1 wei)) + cost_err_n`,
  converted to base units rounding up. With every trade rounded toward the
  maker, the vault always covers the largest outstanding outcome, so every
  winner can redeem in full, and the maker's loss never exceeds `b·ln(n)`.

## Tests

```bash
# build the SBF program (needed by the LiteSVM integration tests)
cargo build-sbf --manifest-path program/Cargo.toml
# all tests: unit, reference vectors, proptest, LiteSVM integration
cargo test --release --workspace -- --nocapture
```

Full output of the last run: [`docs/TEST_OUTPUT.txt`](docs/TEST_OUTPUT.txt).

| Suite | What it checks |
|---|---|
| `math` unit tests (6) | `exp`/`ln` against known constants, flat-book cost = `b·ln n`, input validation, unit conversion direction, dust |
| `math/tests/vectors.rs` (306 cases) | Against 80-digit `decimal` reference values (`scripts/vectors.py`): cost and prices within budget, buy ≥ exact, sell ≤ exact, subsidy ≥ `b·ln n` |
| `math/tests/props.rs` (6 properties × 512 random cases) | **No dust drain**: buy→sell round trips always lose, 1-wei round trips pay 0, random single-trader sequences closed out in token base units never profit. **Prices sum to 1**: sum ≤ 1.0 and ≥ 1.0 − 16n wei. **Maker loss ≤ b·ln(n)** after every step of random multi-trade sequences, and the vault stays solvent. Monotone costs |
| `program/tests/litesvm.rs` v0.2 (6 more, 11 total) | Instruction encoding (identical bytes to the web client), fees (slippage includes the fee, only the creator withdraws, winners still paid), random sequences with fees and fee withdrawals, Pyth pull settlement (before expiry, spoofed owner, wrong feed, non-covering update, late update all refused; covering update settles; anyone can call), Pyth push settlement (only the sponsored feed address, only a push inside the window), config guards and the creator fallback |
| `program/tests/litesvm.rs` v0.1 (5) | The compiled `.so` in LiteSVM with the real SPL Token program: full lifecycle, on-chain round trips at many sizes, seeded random 40-trade sequences for n = 2, 3, 5, 8 (vault ≥ largest outstanding outcome after every trade, all winners paid), error paths (slippage, bad outcome, over-sell, unauthorized resolve, early/double redeem), compute units |

Compute: an n = 8 buy that also creates the trader's position uses about
247k CU and an n = 8 sell about 435k CU (the test asserts both stay under 600k). Clients should request 600k CU with a
`SetComputeUnitLimit` instruction (the smoke script does).

To regenerate the reference vectors: `python3 scripts/vectors.py`.

## Trading page (devnet)

**Live: https://halfabillion.github.io/lmsr-sol/app/** — opens the demo market
[`GctpN5sML22VTEKLdwnNbR8yVnZGAqAcVDR454Uwug29`](https://explorer.solana.com/address/GctpN5sML22VTEKLdwnNbR8yVnZGAqAcVDR454Uwug29?cluster=devnet)
by default: "SOL/USD at or above $73 at 2026-12-08 20:00 UTC?", b = 200, 0.5% fee, settled by
anyone from Pyth's push feed within an hour after expiry (`scripts/open-market.ts` opened it,
`scripts/settle.ts` is the permissionless keeper; details in `docs/DEMO_MARKET_devnet.json`).
Its collateral is a devnet test mint, so the page is read-only unless you hold that test token;
`?market=<address>` opens any other lmsr-sol market.

**All markets: https://halfabillion.github.io/lmsr-sol/app/markets.html** — every lmsr-sol
market on devnet, newest deadlines first, with filters (open / awaiting settlement / resolved /
price markets). Demo markets opened on 1 Dec with `scripts/open-market.ts`:

| Market | Question | Details |
|---|---|---|
| [`GctpN5sM…`](https://explorer.solana.com/address/GctpN5sML22VTEKLdwnNbR8yVnZGAqAcVDR454Uwug29?cluster=devnet) | SOL/USD ≥ $73 at 8 Dec 20:00 UTC? | Pyth push, b 200, fee 0.5% (`docs/DEMO_MARKET_devnet.json`) |
| [`9kvnt7mf…`](https://explorer.solana.com/address/9kvnt7mfqwRyXdNQF9F1cUqz7MYGZvhGRpsuVqn5r75?cluster=devnet) | SOL/USD ≥ $75 at 4 Dec 20:00 UTC? | Pyth push, b 100 (`docs/MARKET_sol75_4dec_devnet.json`) |
| [`EeG4LVgp…`](https://explorer.solana.com/address/EeG4LVgpRWTEwMwHirVBqUavLFtmuU9yTtcC8U3Ktw6u?cluster=devnet) | SOL/USD ≥ $70 at 7 Dec 20:00 UTC? | Pyth push, b 150 (`docs/MARKET_sol70_7dec_devnet.json`) |
| [`EkN6oZnQ…`](https://explorer.solana.com/address/EkN6oZnQqxA1vUU1qXCVNnjxLrWiEgfKrapQFFaD2C6L?cluster=devnet) | SOL/USD at 8 Dec 20:00 UTC: < $70 / $70–76 / > $76 | 3 outcomes, manual (creator resolves), b 100 (`docs/MARKET_sol_range_3way_devnet.json`) |

Outcome labels that are not on chain live in `app/meta.js`. `node scripts/ui-markets-check.mjs`
runs the page's list logic headlessly.

**History, PnL and maker view.** `app/history.js` parses the program's log lines
(`lmsr: buy (outcome, shares, cost, fee)` + `sol_log_64` values, and sell / resolve / redeem /
fee events) from the market's recent transactions, replays them through the LMSR curve for the
price chart, and computes per-wallet PnL and the creator's position. It fetches one transaction
at a time with backoff because the public devnet RPC rate-limits, and caches between refreshes.
`node scripts/ui-history-check.mjs` asserts that the replayed share vector equals the on-chain
`q` and every position account, and that the vault covers the largest possible payout.

**Settle from the page.** For price markets the Pyth panel shows the settlement state computed
by `settleState()` in `app/lmsr.js` (the same rule the program enforces): trading until expiry,
then waiting for the first push, then **ready** with the in-window price, or missed (creator
fallback after 3 days). When ready, any connected devnet wallet can press **Settle from Pyth**;
it sends `resolve_with_oracle` with Pyth's own push-feed account, so the settler cannot choose
the price. Winners then press **Redeem winnings**. Headless check on devnet, 1 Dec 16:46 UTC:
market [`9vZZFnzu…`](https://explorer.solana.com/address/9vZZFnzuxj38jTrroruabDZekpTw8a33rScswSo6FeNG?cluster=devnet) went
trading → waiting → ready ($73.4376 push) → settled → redeemed 60,000,000 for 60 winning shares
([`docs/UI_SETTLE_devnet.json`](docs/UI_SETTLE_devnet.json)).

`app/index.html` is a static page (no build step) for one market:
`app/index.html?market=<market address>[&program=<id>&q=<question>&outcomes=A|B|C]`.
It reads the market account, shows live LMSR prices per outcome, the fee and
vault balance, and for price markets the rule, the live Pyth price read
straight from the on-chain push feed, and a countdown to expiry. With Phantom
on devnet it quotes and sends buys and sells (with a slippage limit) and
redeems after resolution. `node app/test-lmsr.mjs` checks its decoder and
instruction encoder against the program's layout.

## Devnet

**v0.2 upgrade on devnet: 1 Dec 2026 (during the hackathon).** Same program id, upgraded in place.

| | |
|---|---|
| Extend program data by 14,736 bytes (room for the larger build) | [`2Pxmj9wMq77jFG7a…`](https://explorer.solana.com/tx/2Pxmj9wMq77jFG7aoScdwYGKL1BFVmirYNkFzuxr4LxjpQf2TXM4Wt4rDhZwCJXxuZJeFJwRcNyxwPUBFX9Q3ReA?cluster=devnet) |
| Upgrade to v0.2 (97,008-byte build, slot 528,366,750) | [`4NPQ5KrvWetRLTZ1…`](https://explorer.solana.com/tx/4NPQ5KrvWetRLTZ1eF66LQDCiHeAyLD8PMzAdDqh1YH2K2gi1HuiriZ9xgRJShYdP7BpyW2dAcqZYWzMgcQZrgKo?cluster=devnet) |
| Oracle smoke on the live Pyth SOL/USD push feed | [`docs/SMOKE_ORACLE_devnet.json`](docs/SMOKE_ORACLE_devnet.json) |

Oracle smoke (`scripts/oracle-smoke.ts`, 1 Dec 16:35 UTC): a 0.5%-fee market "SOL/USD ≥ $73.15
at expiry" read Pyth's sponsored push-feed account `7UVimffxr9ow1uXYxsr4LHAcV58mLzhmwaeKvJ1pjLiE`,
took a YES and a NO buy, and after expiry was settled by a permissionless `resolve_with_oracle`
from the first push inside the window ($73.245 → YES). Redeem paid 30,000,000 base units for
30 winning shares and the creator withdrew 126,249 base units of fees.
- create_market_v2: [`NEC2uSmuoBeN1r5g…`](https://explorer.solana.com/tx/NEC2uSmuoBeN1r5g7vdoefiiWGWSLAj8Dagky3M4qYnB2DZHg2dka513z8n1hQj9YfSXJoUEsTENLRY2RYDdTrB?cluster=devnet)
- resolve_with_oracle: [`5fmEZpux3iAPDbtN…`](https://explorer.solana.com/tx/5fmEZpux3iAPDbtNcsNREDdSJLvG25VYTfgLQVuNHpnGerVM81nzHjYThP5tReWZkoV4snDQEYznUM2z4pGzs38k?cluster=devnet)
- redeem: [`35JPemHZN8zSoerc…`](https://explorer.solana.com/tx/35JPemHZN8zSoercAG3jS3dQH3TFye3ZZs1TRmgwBGAKzyCKtNDDkHjRdaWSGEgzQRtafNM7gSqazkvJCiuLTN3U?cluster=devnet)
- withdraw_fees: [`FgQRiHbjhvRMw7kt…`](https://explorer.solana.com/tx/FgQRiHbjhvRMw7kt6yQ76WNVGypPm6XaPG6VNjb4vRusXV8YsNUuEismuNLRxouJYFFCPMhCBptozL7Uq6rvscQ?cluster=devnet)

### v0.1 (20 Nov 2026)

**Deployed to Solana devnet on 20 Nov 2026.**

| | |
|---|---|
| Program id | [`7uKjZAG4m5vFd77rWD1kasKV2YwQrzSaHeeFM6a7NWsz`](https://explorer.solana.com/address/7uKjZAG4m5vFd77rWD1kasKV2YwQrzSaHeeFM6a7NWsz?cluster=devnet) |
| Deploy transaction | [`3wAGJFchQSmug7ug…`](https://explorer.solana.com/tx/3wAGJFchQSmug7ugCqCys44jdwpKJhWcdMpZrGeH8Y4K1Yh8B8udUT7G9pEuVFRARiragZE6W9g7hsq9HSa4YCM5?cluster=devnet) |
| Smoke test (create, buy, sell, buy, resolve, redeem) | [`docs/SMOKE_devnet.json`](docs/SMOKE_devnet.json), every transaction finalized |

Smoke transactions on devnet:
- mint_to: [`2XQRrxCh8epZJax2…`](https://explorer.solana.com/tx/2XQRrxCh8epZJax2pdMV3uqnYDmVvf9oJErwc9fyba2drXEm3hNzjDBZCJ54A8oiPYWMyc9YrEFgmYDyARzasvoc?cluster=devnet)
- create_market: [`24FAHPzpn4sgLUEp…`](https://explorer.solana.com/tx/24FAHPzpn4sgLUEpZDaxZShpyEB6GhK3RTytniS4SazWoJ6Saf2NFoD8MjMqKGdD8zzeRMktKBEptuUEtWX5AEEV?cluster=devnet)
- buy: [`4RmDoD7shYvQkhrv…`](https://explorer.solana.com/tx/4RmDoD7shYvQkhrv728M3QCWxcKfX9NwSG4AKoraYxw4KWDizh72kLHQY6kGrY6EWp2TDUEZeUaksNf6C3M4U4p9?cluster=devnet)
- sell: [`p9SW8gHcTA9U2fg3…`](https://explorer.solana.com/tx/p9SW8gHcTA9U2fg37r2NiAZHqwXQawvqe2B164jeNrn1VfDSZp4NK5mfsfZUDRYX6t4zFDDUTuSqEqacsNZ1XWY?cluster=devnet)
- buy_again: [`5tkAjQ2MksxyzFs7…`](https://explorer.solana.com/tx/5tkAjQ2MksxyzFs7Sou8LJBLC1oYqjDSLf8zCNgqEL9i9Cv7BiRZpZZQdjZQnyJqQUkBiCXdMNqxwD3HygwRHYhQ?cluster=devnet)
- resolve: [`2LqEGVmmzLxiR2H4…`](https://explorer.solana.com/tx/2LqEGVmmzLxiR2H4WcckgD6htZUsUaSD8xyMtAo4vPK2jKGDuRC3tRvhSTzHtuHaEQUgQ8DrhPgTjUAcEvgcTR6n?cluster=devnet)
- redeem: [`2PBufyDh7yvufq9C…`](https://explorer.solana.com/tx/2PBufyDh7yvufq9ChRkbFWjfVERs7ueAp1ycLqYTTL4iE9pzNxnmda3ZyjNbRfKHm24j488PvLormTrAvcgN4iJ7?cluster=devnet)

The test collateral is a fresh 6-decimal test SPL mint created by the smoke
script, not a real token. Details, costs and funding notes: [`docs/DEVNET.md`](docs/DEVNET.md).

To redeploy or reproduce:

```bash
cd scripts && npm install && cd ..
WALLET=/path/outside/repo/payer.json \
PROGRAM_KP=/path/outside/repo/program-keypair.json \
  scripts/deploy-devnet.sh          # build, deploy, then run scripts/smoke.ts
```

A devnet deploy needs about 0.4305 SOL (program-data rent for the 84,320-byte
build plus fees; the write buffer is refunded before program data is funded)
and the smoke test about 0.0075 SOL more.

`scripts/smoke.ts` creates a fresh 6-decimal **test** SPL mint, creates a
3-outcome market (b = 100 tokens), buys and sells 40 shares (checking that
the round trip loses money), buys again, resolves and redeems, and writes
all transaction signatures to `docs/SMOKE_<cluster>.json`. A run against a
local `solana-test-validator` is recorded in `docs/SMOKE_localnet.json`.

Keypairs are never stored in this repository (`.gitignore` excludes `*.json`
keypairs, `.secrets/`, `target/` and `node_modules/`).

## Layout

```
math/      lmsr-math: no_std WAD fixed-point LMSR (exp, ln, cost, prices, buy/sell, subsidy)
program/   lmsr-sol: native Solana program (solana-program only; raw CPI to System and SPL Token)
scripts/   vectors.py (reference vectors), smoke.ts (devnet/localnet client), oracle-smoke.ts (v0.2 price market + keeper), deploy-devnet.sh
app/       static devnet trading page (index.html, app.js) and lmsr.js decoder/encoder with node tests
docs/      TEST_OUTPUT.txt, DEVNET.md, smoke results
```

## Limitations

- Non-price markets still have a single resolver (the creator); no dispute
  or cancel/refund path yet (lmsr-fe has one that is not ported yet).
- Price markets compare the Pyth price only, not its confidence interval.
- No sweep of the leftover subsidy after resolution yet.
- SPL Token (classic) only; Token-2022 mints are rejected.
- Not audited. Devnet only.

## License

Apache-2.0, see [LICENSE](LICENSE). The ported design and math come from
[lmsr-fe](https://github.com/halfabillion/lmsr-fe), also Apache-2.0 and our own work.
