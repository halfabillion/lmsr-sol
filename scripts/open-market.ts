// Open a long-running, self-settling price market on devnet for the trading page:
// "SOL/USD at or above $STRIKE at EXPIRY?" (Pyth sponsored push feed, oracle = 2), fee 0.5%.
// Seeds a few trades so prices move off 50/50, then writes docs/DEMO_MARKET_<cluster>.json.
// After expiry anyone can settle it: `MARKET=<addr> npx tsx settle.ts` (or the program's
// ResolveWithOracle from any client) using the first push published inside MAX_DELAY.
//
// Env: RPC_URL, CLUSTER, PROGRAM_ID, WALLET (payer keypair path, outside the repo),
//      EXPIRY_ISO (default 2026-12-08T20:00:00Z), STRIKE_USD (default: live price rounded to $1),
//      B_TOKENS (default 200), MAX_DELAY (default 3600), N (outcomes, default 2; N>2 = manual market, no oracle),
//      OUT (output file name in docs/, default DEMO_MARKET_<cluster>.json), SEED (0 = no seed trades)
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createMint, getOrCreateAssociatedTokenAccount, mintTo } from "@solana/spl-token";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const RPC = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const CLUSTER = process.env.CLUSTER ?? "devnet";
if (CLUSTER === "mainnet-beta" || RPC.includes("mainnet")) throw new Error("devnet/localnet only");
const PROGRAM_ID = new PublicKey(process.env.PROGRAM_ID ?? "7uKjZAG4m5vFd77rWD1kasKV2YwQrzSaHeeFM6a7NWsz");
const WALLET = process.env.WALLET ?? ""; if (!WALLET) throw new Error("set WALLET to the payer keypair path");
const FEED = Buffer.from("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", "hex"); // SOL/USD
const PUSH_PROGRAM = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
const PUSH_FEED = PublicKey.findProgramAddressSync([Buffer.alloc(2), FEED], PUSH_PROGRAM)[0];
const WAD = 10n ** 18n, UNIT = 10n ** 6n;
const conn = new Connection(RPC, "confirmed");
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(WALLET, "utf8"))));
const le = (v: bigint, n: number) => { const b = Buffer.alloc(n); let x = BigInt.asUintN(8 * n, v); for (let i = 0; i < n; i++) { b[i] = Number(x & 0xffn); x >>= 8n; } return b; };
const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
const k = (pubkey: PublicKey, isSigner = false, isWritable = true) => ({ pubkey, isSigner, isWritable });
const sigs: Record<string, string> = {};
async function send(label: string, ix: TransactionInstruction) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ix);
  const sig = await sendAndConfirmTransaction(conn, tx, [payer], { commitment: "confirmed" });
  sigs[label] = sig; console.log(`${label}: ${sig}`);
}

async function main() {
  const a = await conn.getAccountInfo(PUSH_FEED); if (!a) throw new Error("push feed missing");
  const m = a.data.subarray(41); const liveUsd = Number(m.readBigInt64LE(32)) * 10 ** m.readInt32LE(48);
  const strikeCents = BigInt(Math.round(Number(process.env.STRIKE_USD ?? Math.round(liveUsd)) * 100));
  const expiry = BigInt(Math.floor(Date.parse(process.env.EXPIRY_ISO ?? "2026-12-08T20:00:00Z") / 1000));
  const maxDelay = BigInt(process.env.MAX_DELAY ?? 3600);
  const bTokens = BigInt(process.env.B_TOKENS ?? 200);
  console.log(`SOL/USD now ${liveUsd}; strike $${Number(strikeCents) / 100}; expiry ${new Date(Number(expiry) * 1000).toISOString()}`);

  const mint = await createMint(conn, payer, payer.publicKey, null, 6);
  const ata = await getOrCreateAssociatedTokenAccount(conn, payer, mint, payer.publicKey);
  await mintTo(conn, payer, mint, ata.address, payer, 100_000n * UNIT);
  const marketId = BigInt(Date.now());
  const market = pda([Buffer.from("market"), payer.publicKey.toBuffer(), le(marketId, 8)]);
  const vault = pda([Buffer.from("vault"), market.toBuffer()]);
  const position = pda([Buffer.from("position"), market.toBuffer(), payer.publicKey.toBuffer()]);
  const n = Number(process.env.N ?? 2), manual = n > 2;
  const data = manual
    ? Buffer.concat([Buffer.from([5]), le(marketId, 8), Buffer.from([n]), le(bTokens * WAD, 16), le(50n, 2), Buffer.from([0]), Buffer.alloc(32),
        le(0n, 8), le(0n, 4), le(0n, 8), le(0n, 4), Buffer.from([0])])
    : Buffer.concat([Buffer.from([5]), le(marketId, 8), Buffer.from([2]), le(bTokens * WAD, 16), le(50n, 2), Buffer.from([2]), FEED,
        le(strikeCents, 8), le(-2n, 4), le(expiry, 8), le(maxDelay, 4), Buffer.from([0])]);
  await send("create_market_v2", new TransactionInstruction({ programId: PROGRAM_ID, data,
    keys: [k(payer.publicKey, true), k(market), k(vault), k(mint, false, false), k(ata.address), k(TOKEN_PROGRAM_ID, false, false), k(SystemProgram.programId, false, false)] }));
  const trade = (sys: boolean) => [k(payer.publicKey, true), k(market), k(position), k(vault), k(ata.address), k(TOKEN_PROGRAM_ID, false, false), ...(sys ? [k(SystemProgram.programId, false, false)] : [])];
  const buy = (o: number, sh: bigint) => new TransactionInstruction({ programId: PROGRAM_ID, keys: trade(true), data: Buffer.concat([Buffer.from([1, o]), le(sh * UNIT, 8), le(10_000n * UNIT, 8)]) });
  // SEED="o:shares,o:shares" (default "1:60,0:25"); SEED=0 for none
  const seed = (process.env.SEED ?? "1:60,0:25");
  if (seed !== "0") for (const t of seed.split(",")) { const [o, sh] = t.split(":").map(Number); await send(`seed_buy_${o}_${sh}`, buy(o, BigInt(sh))); }
  const out = { cluster: CLUSTER, program_id: PROGRAM_ID.toBase58(), market: market.toBase58(), vault: vault.toBase58(), mint: mint.toBase58(),
    question: process.env.Q ?? (manual ? `Manual ${n}-outcome market` : `SOL/USD at or above $${Number(strikeCents) / 100} at ${new Date(Number(expiry) * 1000).toISOString()}?`),
    outcomes: n, oracle: manual ? "none (creator resolves)" : "pyth-push",
    ...(manual ? {} : { push_feed: PUSH_FEED.toBase58(), strike_usd: Number(strikeCents) / 100, sol_usd_at_open: liveUsd, expiry: Number(expiry), max_delay: Number(maxDelay) }),
    b_tokens: Number(bTokens), fee_bps: 50, signatures: sigs, at: new Date().toISOString() };
  const file = resolve(import.meta.dirname, "..", "docs", process.env.OUT ?? `DEMO_MARKET_${CLUSTER}.json`);
  writeFileSync(file, JSON.stringify(out, null, 2) + "\n"); console.log(`wrote ${file}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
