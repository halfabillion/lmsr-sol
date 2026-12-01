// Headless check of the history/PnL panel logic (app/history.js) against live devnet markets:
// the replayed share vector from the program logs must equal the on-chain q vector exactly,
// and each wallet's replayed shares must equal its on-chain position account.
import { Connection, PublicKey } from "@solana/web3.js";
import assert from "node:assert/strict";
import * as L from "../app/lmsr.js";
import * as H from "../app/history.js";
const conn = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
const PROGRAM = new PublicKey(process.env.PROGRAM_ID ?? "7uKjZAG4m5vFd77rWD1kasKV2YwQrzSaHeeFM6a7NWsz");
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const markets = (process.env.MARKETS ?? "GctpN5sML22VTEKLdwnNbR8yVnZGAqAcVDR454Uwug29,EkN6oZnQqxA1vUU1qXCVNnjxLrWiEgfKrapQFFaD2C6L,9vZZFnzuxj38jTrroruabDZekpTw8a33rScswSo6FeNG,5paPuX85QgseyNnsm3i8QwSi7gZicQtdHriga19W3zm4").split(",");
for (const a of markets) {
  const addr = new PublicKey(a);
  const m = L.decodeMarket((await conn.getAccountInfo(addr)).data);
  const ev = H.eventsFromTxs(await H.fetchTxs(conn, addr));
  const b = Number(m.bWad) / 1e18, unit = 10 ** m.decimals;
  const { q, points, redeemed } = H.replay(ev, m.n, b, m.decimals);
  const chainQ = m.q.slice(0, m.n).map((x) => Number(x) / 1e18 / 1);
  // on-chain q is WAD per whole token
  q.forEach((x, i) => assert.ok(Math.abs(x - chainQ[i]) < 1e-9, `${a} q[${i}] replay ${x} vs chain ${chainQ[i]}`));
  const last = points.at(-1).prices, live = L.prices(m);
  last.forEach((p, i) => assert.ok(Math.abs(p - live[i]) < 1e-12));
  const traders = [...new Set(ev.filter((e) => e.type === "buy" || e.type === "sell").map((e) => e.trader))];
  for (const t of traders) {
    const pp = H.positionPnl(ev, t, m.n, m.decimals, live, m.status, m.winner);
    const pos = PublicKey.findProgramAddressSync([new TextEncoder().encode("position"), addr.toBytes(), new PublicKey(t).toBytes()], PROGRAM)[0];
    const acc = await conn.getAccountInfo(pos);
    if (acc && !ev.some((e) => e.type === "redeem" && e.trader === t)) L.decodePosition(acc.data).shares.slice(0, m.n).forEach((s, i) => assert.ok(Math.abs(Number(s) / unit - pp.shares[i]) < 1e-9));
    console.log(`  ${t.slice(0, 6)}… trades ${pp.trades} paid ${pp.paid.toFixed(6)} received ${pp.received.toFixed(6)} value ${pp.value.toFixed(6)} pnl ${pp.pnl.toFixed(6)}`);
  }
  const vault = BigInt((await conn.getTokenAccountBalance(new PublicKey(m.vault))).value.amount);
  const mv = H.makerView({ vault, subsidy: m.subsidy, feesAccrued: m.feesAccrued, decimals: m.decimals, q, b, n: m.n, status: m.status, winner: m.winner, redeemed });
  console.log(`${a.slice(0, 8)} events ${ev.map((e) => e.type).join(",")} | q ${q.map((x) => x.toFixed(2)).join("/")} = chain | vault ${mv.vault} liability ${mv.liability} surplus ${mv.surplus.toFixed(6)} pnlIf ${mv.pnlIf.map((x) => x.toFixed(3)).join("/")}`);
  assert.ok(mv.surplus >= -1e-9, "vault covers the worst case");
  await sleep(400);
}
console.log("history checks passed");
