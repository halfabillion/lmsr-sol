// v0.2 smoke: a fee-charging "SOL >= strike at expiry" market that settles
// itself from Pyth's sponsored SOL/USD push-feed account (oracle = 2).
// create (fee 0.5%) -> buy YES and NO -> wait for expiry -> keeper settles from
// the push feed -> redeem -> withdraw fees. Writes docs/SMOKE_ORACLE_<cluster>.json.
//
// Env: RPC_URL, CLUSTER, PROGRAM_ID, WALLET (payer keypair path, outside the repo),
//      EXPIRY_IN (seconds, default 45), MAX_DELAY (default 120), STRIKE_USD (default: live price, rounded)
import {
  ComputeBudgetProgram, Connection, Keypair, PublicKey, SystemProgram,
  Transaction, TransactionInstruction, sendAndConfirmTransaction,
} from "@solana/web3.js";
import { TOKEN_PROGRAM_ID, createMint, getOrCreateAssociatedTokenAccount, mintTo, getAccount } from "@solana/spl-token";
import { readFileSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";

const RPC = process.env.RPC_URL ?? "https://api.devnet.solana.com";
const CLUSTER = process.env.CLUSTER ?? "devnet";
const PROGRAM_ID = new PublicKey(process.env.PROGRAM_ID ?? "");
const WALLET = process.env.WALLET ?? "";
if (!WALLET) throw new Error("set WALLET to the payer keypair path");
const FEED = Buffer.from("ef0d8b6fda2ceba41da15d4095d1da392a0d2f8ed0c6c7bc0f4cfac8c280b56d", "hex"); // SOL/USD
const PUSH_PROGRAM = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
const PUSH_FEED = PublicKey.findProgramAddressSync([Buffer.alloc(2), FEED], PUSH_PROGRAM)[0];
const WAD = 10n ** 18n, UNIT = 10n ** 6n;

const conn = new Connection(RPC, "confirmed");
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(WALLET, "utf8"))));
const le = (v: bigint, n: number) => { const b = Buffer.alloc(n); let x = BigInt.asUintN(8 * n, v); for (let i = 0; i < n; i++) { b[i] = Number(x & 0xffn); x >>= 8n; } return b; };
const pda = (seeds: Buffer[]) => PublicKey.findProgramAddressSync(seeds, PROGRAM_ID)[0];
const k = (pubkey: PublicKey, isSigner = false, isWritable = true) => ({ pubkey, isSigner, isWritable });
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
const sigs: Record<string, string> = {};

async function send(label: string, ix: TransactionInstruction) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ix);
  const sig = await sendAndConfirmTransaction(conn, tx, [payer], { commitment: "confirmed" });
  sigs[label] = sig; console.log(`${label}: ${sig}`); return sig;
}
async function readPush() {
  const a = await conn.getAccountInfo(PUSH_FEED); if (!a) throw new Error(`push feed ${PUSH_FEED.toBase58()} not found on ${CLUSTER}`);
  const m = a.data.subarray(41);
  return { price: m.readBigInt64LE(32), expo: m.readInt32LE(48), publish: Number(m.readBigInt64LE(52)) };
}
async function chainTime() { return (await conn.getBlockTime(await conn.getSlot()))!; }

async function main() {
  const live = await readPush();
  const liveUsd = Number(live.price) * 10 ** live.expo;
  const strikeCents = BigInt(process.env.STRIKE_USD ? Math.round(Number(process.env.STRIKE_USD) * 100) : Math.round(liveUsd * 100));
  const now = await chainTime();
  const expiry = BigInt(now + Number(process.env.EXPIRY_IN ?? 45));
  const maxDelay = BigInt(process.env.MAX_DELAY ?? 120);
  console.log(`push feed ${PUSH_FEED.toBase58()} SOL/USD ${liveUsd} (published ${live.publish}); strike $${Number(strikeCents) / 100}; expiry ${expiry}`);

  const mint = await createMint(conn, payer, payer.publicKey, null, 6);
  const ata = await getOrCreateAssociatedTokenAccount(conn, payer, mint, payer.publicKey);
  await mintTo(conn, payer, mint, ata.address, payer, 10_000n * UNIT);
  const marketId = BigInt(Date.now());
  const market = pda([Buffer.from("market"), payer.publicKey.toBuffer(), le(marketId, 8)]);
  const vault = pda([Buffer.from("vault"), market.toBuffer()]);
  const position = pda([Buffer.from("position"), market.toBuffer(), payer.publicKey.toBuffer()]);
  const data = Buffer.concat([Buffer.from([5]), le(marketId, 8), Buffer.from([2]), le(50n * WAD, 16), le(50n, 2), Buffer.from([2]), FEED,
    le(strikeCents, 8), le(-2n, 4), le(expiry, 8), le(maxDelay, 4), Buffer.from([0])]);
  await send("create_market_v2", new TransactionInstruction({ programId: PROGRAM_ID, data,
    keys: [k(payer.publicKey, true), k(market), k(vault), k(mint, false, false), k(ata.address), k(TOKEN_PROGRAM_ID, false, false), k(SystemProgram.programId, false, false)] }));
  const trade = (sys: boolean) => [k(payer.publicKey, true), k(market), k(position), k(vault), k(ata.address), k(TOKEN_PROGRAM_ID, false, false), ...(sys ? [k(SystemProgram.programId, false, false)] : [])];
  await send("buy_yes", new TransactionInstruction({ programId: PROGRAM_ID, keys: trade(true), data: Buffer.concat([Buffer.from([1, 1]), le(30n * UNIT, 8), le(1000n * UNIT, 8)]) }));
  await send("buy_no", new TransactionInstruction({ programId: PROGRAM_ID, keys: trade(true), data: Buffer.concat([Buffer.from([1, 0]), le(20n * UNIT, 8), le(1000n * UNIT, 8)]) }));

  // Keeper: after expiry, settle from the first push published inside the window.
  while ((await chainTime()) < Number(expiry)) await sleep(2000);
  let settled = false, used: Awaited<ReturnType<typeof readPush>> | null = null;
  for (let i = 0; i < 120 && !settled; i++) {
    const p = await readPush();
    if (p.publish >= Number(expiry) && p.publish <= Number(expiry + maxDelay)) {
      try {
        await send("resolve_with_oracle", new TransactionInstruction({ programId: PROGRAM_ID, keys: [k(market), k(PUSH_FEED, false, false)], data: Buffer.from([6]) }));
        settled = true; used = p;
      } catch (e) { console.log(`settle attempt failed: ${String(e).slice(0, 200)}`); }
    } else if (p.publish > Number(expiry + maxDelay)) throw new Error("window missed; creator fallback applies after FALLBACK_SECS");
    if (!settled) await sleep(1500);
  }
  if (!settled || !used) throw new Error("not settled");
  const md = (await conn.getAccountInfo(market))!.data;
  const winner = md[5];
  console.log(`settled: price ${Number(used.price) * 10 ** used.expo} at ${used.publish} -> winner ${winner === 1 ? "YES" : "NO"}`);
  const b0 = (await getAccount(conn, ata.address)).amount;
  await send("redeem", new TransactionInstruction({ programId: PROGRAM_ID, keys: trade(false), data: Buffer.from([4]) }));
  const b1 = (await getAccount(conn, ata.address)).amount;
  const fees = md.readBigUInt64LE(272);
  await send("withdraw_fees", new TransactionInstruction({ programId: PROGRAM_ID, data: Buffer.from([7]),
    keys: [k(payer.publicKey, true, false), k(market), k(vault), k(ata.address), k(TOKEN_PROGRAM_ID, false, false)] }));
  const out = { cluster: CLUSTER, program_id: PROGRAM_ID.toBase58(), market: market.toBase58(), mint: mint.toBase58(), push_feed: PUSH_FEED.toBase58(),
    strike_usd: Number(strikeCents) / 100, expiry: Number(expiry), max_delay: Number(maxDelay), fee_bps: 50,
    settlement: { price_usd: Number(used.price) * 10 ** used.expo, publish_time: used.publish, winner: winner === 1 ? "YES" : "NO" },
    redeemed_base_units: (b1 - b0).toString(), fees_withdrawn_base_units: fees.toString(), signatures: sigs, at: new Date().toISOString() };
  const file = resolve(import.meta.dirname, "..", "docs", `SMOKE_ORACLE_${CLUSTER}.json`);
  writeFileSync(file, JSON.stringify(out, null, 2) + "\n"); console.log(`wrote ${file}`);
}
main().catch((e) => { console.error(e); process.exit(1); });
