// Permissionless keeper for a self-settling push-feed market (oracle = 2):
// waits for expiry, then sends ResolveWithOracle with Pyth's SOL/USD push-feed account
// as soon as a push published inside [expiry, expiry + max_delay] is on chain.
// Anyone can run this; the payer only pays the fee and cannot choose the price.
// Env: RPC_URL, PROGRAM_ID, WALLET (fee payer keypair path, outside the repo), MARKET
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { readFileSync } from "node:fs";

const RPC = process.env.RPC_URL ?? "https://api.devnet.solana.com";
if (RPC.includes("mainnet")) throw new Error("devnet/localnet only");
const PROGRAM_ID = new PublicKey(process.env.PROGRAM_ID ?? "7uKjZAG4m5vFd77rWD1kasKV2YwQrzSaHeeFM6a7NWsz");
const MARKET = new PublicKey(process.env.MARKET ?? "");
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.WALLET ?? "", "utf8"))));
const PUSH_PROGRAM = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
const conn = new Connection(RPC, "confirmed");
const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

async function main() {
  const md = (await conn.getAccountInfo(MARKET))?.data; if (!md) throw new Error("market not found");
  if (md[4] === 1) { console.log(`already resolved, winner outcome ${md[5]}`); return; }
  if (md.length < 336 || md[266] !== 2) throw new Error("not a push-feed price market (oracle = 2)");
  // The push account is derived from the feed id stored in the market (the program re-checks it).
  const push = PublicKey.findProgramAddressSync([Buffer.alloc(2), md.subarray(280, 312)], PUSH_PROGRAM)[0];
  const expiry = Number(md.readBigInt64LE(328));
  while (Date.now() / 1000 < expiry) { console.log(`waiting for expiry ${new Date(expiry * 1000).toISOString()}`); await sleep(Math.min(60_000, (expiry - Date.now() / 1000) * 1000 + 1000)); }
  for (let i = 0; i < 720; i++) {
    try {
      const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 200_000 }),
        new TransactionInstruction({ programId: PROGRAM_ID, data: Buffer.from([6]),
          keys: [{ pubkey: MARKET, isSigner: false, isWritable: true }, { pubkey: push, isSigner: false, isWritable: false }] }));
      const sig = await sendAndConfirmTransaction(conn, tx, [payer], { commitment: "confirmed" });
      console.log(`settled: ${sig}`); return;
    } catch (e) { console.log(`not settleable yet (${String(e).slice(0, 120)})`); await sleep(10_000); }
  }
  throw new Error("gave up after 2h");
}
main().catch((e) => { console.error(e); process.exit(1); });
