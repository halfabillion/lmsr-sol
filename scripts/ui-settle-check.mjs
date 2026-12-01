// Headless check of the trading page's settle path (in-window 1 Dec 2026):
// uses app/lmsr.js (the page's own decoder + settleState + instruction encoder) against a live
// devnet market, waits until the page logic says "ready", then sends exactly the transaction the
// "Settle from Pyth" button builds, and redeems. Writes docs/UI_SETTLE_<cluster>.json.
// Env: RPC_URL, PROGRAM_ID, WALLET (fee payer, outside the repo), MARKET
import { ComputeBudgetProgram, Connection, Keypair, PublicKey, Transaction, TransactionInstruction, sendAndConfirmTransaction } from "@solana/web3.js";
import { readFileSync, writeFileSync } from "node:fs";
import * as L from "../app/lmsr.js";
const RPC = process.env.RPC_URL ?? "https://api.devnet.solana.com"; if (RPC.includes("mainnet")) throw new Error("devnet only");
const PROGRAM = new PublicKey(process.env.PROGRAM_ID ?? "7uKjZAG4m5vFd77rWD1kasKV2YwQrzSaHeeFM6a7NWsz");
const MARKET = new PublicKey(process.env.MARKET);
const payer = Keypair.fromSecretKey(Uint8Array.from(JSON.parse(readFileSync(process.env.WALLET, "utf8"))));
const PUSH = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA"), ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const conn = new Connection(RPC, "confirmed");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const send = (ix) => sendAndConfirmTransaction(conn, new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ix), [payer], { commitment: "confirmed" });
const states = [];
let m = L.decodeMarket((await conn.getAccountInfo(MARKET)).data);
const push = PublicKey.findProgramAddressSync([new Uint8Array(2), m.feedId], PUSH)[0];
let st;
for (let i = 0; i < 200; i++) {
  const pu = L.decodePriceUpdate((await conn.getAccountInfo(push)).data);
  const now = await conn.getBlockTime(await conn.getSlot());
  st = L.settleState(m, pu, now);
  if (!states.length || states.at(-1).state !== st.state) { states.push({ state: st.state, text: st.text, at: now }); console.log(st.state, "-", st.text); }
  if (st.state === "ready" || st.state === "missed" || st.state === "fallback") break;
  await sleep(2000);
}
if (st.state !== "ready") throw new Error(`not ready: ${st.state}`);
const settleSig = await send(new TransactionInstruction({ programId: PROGRAM, data: Buffer.from(L.ixResolveWithOracle()),
  keys: [{ pubkey: MARKET, isSigner: false, isWritable: true }, { pubkey: push, isSigner: false, isWritable: false }] }));
console.log("settle:", settleSig);
m = L.decodeMarket((await conn.getAccountInfo(MARKET)).data);
const after = L.settleState(m, null, 0); states.push({ state: after.state, text: after.text });
const ta = PublicKey.findProgramAddressSync([payer.publicKey.toBytes(), TOKEN.toBytes(), m.mint], ATA)[0];
const pos = PublicKey.findProgramAddressSync([new TextEncoder().encode("position"), MARKET.toBytes(), payer.publicKey.toBytes()], PROGRAM)[0];
const shares = L.decodePosition((await conn.getAccountInfo(pos)).data).shares[m.winner];
const b0 = BigInt((await conn.getTokenAccountBalance(ta)).value.amount);
const redeemSig = await send(new TransactionInstruction({ programId: PROGRAM, data: Buffer.from(L.ixRedeem()), keys: [
  { pubkey: payer.publicKey, isSigner: true, isWritable: true }, { pubkey: MARKET, isSigner: false, isWritable: true }, { pubkey: pos, isSigner: false, isWritable: true },
  { pubkey: new PublicKey(m.vault), isSigner: false, isWritable: true }, { pubkey: ta, isSigner: false, isWritable: true }, { pubkey: TOKEN, isSigner: false, isWritable: false }] }));
const b1 = BigInt((await conn.getTokenAccountBalance(ta)).value.amount);
console.log("redeem:", redeemSig, "paid", (b1 - b0).toString(), "for", shares.toString(), "winning shares");
const out = { market: MARKET.toBase58(), push_feed: push.toBase58(), winner: m.winner, page_states: states, settle: settleSig, redeem: redeemSig,
  redeemed_base_units: (b1 - b0).toString(), winning_shares_base_units: shares.toString(), at: new Date().toISOString() };
writeFileSync(new URL("../docs/UI_SETTLE_devnet.json", import.meta.url), JSON.stringify(out, null, 2) + "\n");
