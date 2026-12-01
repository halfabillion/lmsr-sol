// node app/test-lmsr.mjs : checks the JS decoder/encoder against the Rust layout.
import assert from "node:assert/strict";
import * as L from "./lmsr.js";
const d = new Uint8Array(336); d[0] = 1; d[3] = 2; d[6] = 6;
const put = (at, v, n) => { let x = BigInt.asUintN(8 * n, BigInt(v)); for (let i = 0; i < n; i++) { d[at + i] = Number(x & 0xffn); x >>= 8n; } };
put(112, 10n * L.WAD, 16); put(136, 5n * L.WAD, 16); put(264, 25, 2); d[266] = 1; put(268, 60, 4);
put(272, 1234, 8); d.fill(0xef, 280, 312); put(312, 15000, 8); put(320, -2, 4); put(328, 1800003600, 8);
const m = L.decodeMarket(d);
assert.equal(m.version, 2); assert.equal(m.feeBps, 25); assert.equal(m.oracle, 1); assert.equal(m.strikeExpo, -2);
assert.equal(m.strike, 15000n); assert.equal(m.expiry, 1800003600n); assert.equal(m.feesAccrued, 1234n); assert.equal(m.maxDelay, 60);
const p = L.prices(m); assert.ok(Math.abs(p[0] + p[1] - 1) < 1e-12 && p[1] < p[0]);
assert.ok(Math.abs(p[0] - 1 / (1 + Math.exp(-0.5))) < 1e-12);
assert.equal(L.decodeMarket(d.slice(0, 264)).version, 1);
const ix = L.ixCreateMarketV2({ marketId: 9, n: 2, bWad: 5n * L.WAD, feeBps: 30, oracle: 1, feedId: new Uint8Array(32).fill(0xef), strike: 15000, strikeExpo: -2, expiry: 1800003600, maxDelay: 60 });
assert.equal(ix.length, 86); assert.equal(ix[0], 5);
assert.deepEqual(Array.from(L.ixBuy(1, 5, 7)), [1, 1, 5, 0, 0, 0, 0, 0, 0, 0, 7, 0, 0, 0, 0, 0, 0, 0]);
console.log("app/lmsr.js: all checks passed");

// settlement state machine (in-window 1 Dec 2026)
const om = { ...m, oracle: 2, status: 0, expiry: 1000n, maxDelay: 60 };
const pu = (t) => ({ publishTime: t, price: 7324n, expo: -2 });
assert.equal(L.settleState(om, pu(990), 900).state, "trading");
assert.equal(L.settleState(om, pu(999), 1010).state, "waiting");
assert.equal(L.settleState(om, pu(1005), 1010).state, "ready");
assert.equal(L.settleState(om, pu(1060), 1061).state, "ready");          // window end is inclusive
assert.equal(L.settleState(om, pu(1061), 1062).state, "missed");         // feed moved past the window
assert.equal(L.settleState(om, pu(999), 1061).state, "missed");          // no push inside the window
assert.equal(L.settleState(om, pu(1100), 1060 + L.FALLBACK_SECS + 1).state, "fallback");
assert.equal(L.settleState({ ...om, status: 1, winner: 1 }, null, 0).state, "resolved");
assert.equal(L.settleState({ ...om, oracle: 0 }, null, 0).state, "manual");
assert.equal(L.settleState({ ...om, oracle: 1 }, null, 2000).state, "pull");
const pd = new Uint8Array(134); pd.fill(0xab, 41, 73);
const pv = new DataView(pd.buffer, 41); pv.setBigInt64(32, 7324514986n, true); pv.setInt32(48, -8, true); pv.setBigInt64(52, 1796142935n, true); pv.setBigInt64(60, 1796142934n, true);
const dp = L.decodePriceUpdate(pd); assert.equal(dp.price, 7324514986n); assert.equal(dp.expo, -8); assert.equal(dp.publishTime, 1796142935); assert.equal(dp.feedId[0], 0xab);
assert.equal(L.fmtPrice(7324514986n, -8), "$73.2451");
console.log("app/lmsr.js: settlement checks passed");

// market list summaries (in-window 1 Dec 2026)
const sOpen = L.marketSummary({ ...om, strike: 7300n, strikeExpo: -2, feeBps: 50 }, 900);
assert.equal(sOpen.status, "open"); assert.match(sOpen.question, /^SOL\/USD at or above \$73 at /); assert.deepEqual(sOpen.labels, ["No", "Yes"]);
assert.equal(L.marketSummary(om, 1001).status, "settling");
assert.equal(L.marketSummary({ ...om, status: 1, winner: 1 }, 0).statusText, "Resolved: Yes");
const s3 = L.marketSummary({ ...m, n: 3, oracle: 0, q: [0n, 0n, 0n, 0n, 0n, 0n, 0n, 0n] }, 0, { q: "Q?", outcomes: ["a", "b", "c"] });
assert.equal(s3.question, "Q?"); assert.equal(s3.kind, "Manual"); assert.equal(s3.prices.length, 3); assert.ok(Math.abs(s3.prices[0] - 1 / 3) < 1e-12);
assert.ok(sOpen.sortKey < s3.sortKey);
console.log("app/lmsr.js: market list checks passed");

// history / PnL / maker view (in-window 1 Dec 2026), using the real devnet log lines of the 1 Dec oracle smoke
import * as H from "./history.js";
const logs = ["Program log: lmsr: buy (outcome, shares, cost, fee)", "Program log: 0x1, 0x1c9c380, 0x106b60f, 0x15046, 0x0",
  "Program log: lmsr: oracle resolved (winner, price, expo, publish_time)", "Program log: 0x1, 0x1b4933aaa, 0xfffffffffffffff8, 0x6b0ef757, 0x0"];
const evs = H.parseLogs(logs);
assert.equal(evs.length, 2); assert.equal(evs[0].type, "buy"); assert.equal(evs[0].shares, 30000000n); assert.equal(evs[0].amount, 17217039n); assert.equal(evs[0].fee, 86086n);
assert.equal(evs[1].type, "oracle_resolve"); assert.equal(evs[1].expo, -8); assert.equal(evs[1].price, 7324514986n); assert.equal(evs[1].publishTime, 1796142935);
const ev2 = H.eventsFromTxs([{ signature: "b", blockTime: 2, signer: "W", logs: ["Program log: lmsr: sell (outcome, shares, payout, fee)", "Program log: 0x1, 0xf4240, 0x7a120, 0x0, 0x0"] },
  { signature: "a", blockTime: 1, signer: "W", logs: ["Program log: lmsr: buy (outcome, shares, cost, fee)", "Program log: 0x1, 0x1e8480, 0xf4240, 0x0, 0x0"] }]);
assert.deepEqual(ev2.map((e) => e.type), ["buy", "sell"]);
const rp = H.replay(ev2, 2, 10, 6); assert.deepEqual(rp.q, [0, 1]); assert.equal(rp.points.length, 3);
const pnl = H.positionPnl(ev2, "W", 2, 6, [0.4, 0.6]); assert.equal(pnl.paid, 1); assert.equal(pnl.received, 0.5); assert.ok(Math.abs(pnl.value - 0.6) < 1e-12); assert.ok(Math.abs(pnl.pnl - 0.1) < 1e-12);
const mv = H.makerView({ vault: 10_000_000n, subsidy: 7_000_000n, feesAccrued: 0n, decimals: 6, q: [0, 3], b: 10, n: 2 });
assert.equal(mv.liability, 3); assert.equal(mv.surplus, 7); assert.deepEqual(mv.pnlIf, [3, 0]);
assert.equal(H.makerView({ vault: 1_000_000n, subsidy: 7_000_000n, feesAccrued: 0n, decimals: 6, q: [0, 3], b: 10, n: 2, status: 1, winner: 1, redeemed: 3 }).liability, 0);
assert.match(H.chartSvg(rp.points, ["#f00", "#0f0"]), /<polyline/);
console.log("app/history.js: checks passed");
