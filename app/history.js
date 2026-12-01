// Trade history, price replay, position PnL and market-maker view (in-window 1 Dec 2026).
// Everything comes from the program's own logs ("lmsr: buy (outcome, shares, cost, fee)" + sol_log_64 values),
// so no indexer or server is needed. Pure functions + one fetch helper; used by app.js and the node checks.
const EVENTS = { "buy": "buy", "sell": "sell", "resolved": "resolve", "oracle resolved": "oracle_resolve", "redeemed": "redeem", "fees withdrawn": "withdraw_fees", "market created": "create" };

// logs: string[] from one transaction; returns events in order.
export function parseLogs(logs) {
  const out = [];
  for (let i = 0; i < logs.length - 1; i++) {
    const m = /^Program log: lmsr: ([a-z ]+?)(?: \(.*\))?$/.exec(logs[i]);
    if (!m || !EVENTS[m[1]]) continue;
    const v = /^Program log: (0x[0-9a-f]+(?:, 0x[0-9a-f]+){4})$/.exec(logs[i + 1]);
    if (!v) continue;
    const n = v[1].split(", ").map((x) => BigInt(x));
    const type = EVENTS[m[1]];
    const e = { type };
    if (type === "buy" || type === "sell") Object.assign(e, { outcome: Number(n[0]), shares: n[1], amount: n[2], fee: n[3] });
    else if (type === "create") Object.assign(e, { n: Number(n[0]), subsidy: n[1] });
    else if (type === "resolve") e.winner = Number(n[0]);
    else if (type === "oracle_resolve") Object.assign(e, { winner: Number(n[0]), price: BigInt.asIntN(64, n[1]), expo: Number(BigInt.asIntN(64, n[2])), publishTime: Number(n[3]) });
    else if (type === "redeem") e.amount = n[0];
    else if (type === "withdraw_fees") e.amount = n[0];
    out.push(e); i++;
  }
  return out;
}

// txs: [{ signature, blockTime, signer, logs }] in any order -> flat chronological event list
export function eventsFromTxs(txs) {
  return txs.filter((t) => t.logs).sort((a, b) => (a.blockTime ?? 0) - (b.blockTime ?? 0) || (a.slot ?? 0) - (b.slot ?? 0))
    .flatMap((t) => parseLogs(t.logs).map((e) => ({ ...e, signature: t.signature, time: t.blockTime, trader: t.signer })));
}

// Replay trades through the LMSR curve: q (in whole tokens) and prices after every trade.
export function replay(events, n, b, decimals) {
  const q = new Array(n).fill(0), unit = 10 ** decimals, pts = []; let redeemed = 0;
  const px = () => { const mx = Math.max(...q); const e = q.map((x) => Math.exp((x - mx) / b)); const z = e.reduce((a, c) => a + c, 0); return e.map((x) => x / z); };
  pts.push({ time: events[0]?.time ?? null, prices: px() });
  for (const e of events) {
    if (e.type === "redeem") redeemed += Number(e.amount) / unit; // winning shares pay 1:1 and leave q unchanged
    if (e.type !== "buy" && e.type !== "sell") continue;
    q[e.outcome] += (e.type === "buy" ? 1 : -1) * Number(e.shares) / unit;
    pts.push({ time: e.time, prices: px(), e });
  }
  return { q, points: pts, redeemed };
}

// Position and PnL for one wallet. prices: current LMSR prices; status/winner from the market.
export function positionPnl(events, wallet, n, decimals, prices, status = 0, winner = 0) {
  const unit = 10 ** decimals, shares = new Array(n).fill(0);
  let paid = 0, received = 0, fees = 0, trades = 0;
  for (const e of events) {
    if (e.trader !== wallet) continue;
    if (e.type === "buy") { shares[e.outcome] += Number(e.shares) / unit; paid += Number(e.amount + e.fee) / unit; fees += Number(e.fee) / unit; trades++; }
    if (e.type === "sell") { shares[e.outcome] -= Number(e.shares) / unit; received += Number(e.amount - e.fee) / unit; fees += Number(e.fee) / unit; trades++; }
    if (e.type === "redeem") { received += Number(e.amount) / unit; shares.fill(0); }
  }
  const value = status === 1 ? shares[winner] : shares.reduce((a, s, i) => a + s * prices[i], 0);
  const net = paid - received;
  return { shares, paid, received, fees, trades, value, pnl: value - net, payoutIf: shares.slice() };
}

// Market maker (creator) view. vault/subsidy/fees in base units (bigint or number), q in whole tokens.
// After resolution only the winner's unredeemed shares are still owed.
export function makerView({ vault, subsidy, feesAccrued, decimals, q, b, n, status = 0, winner = 0, redeemed = 0 }) {
  const unit = 10 ** decimals, V = Number(vault) / unit, S = Number(subsidy) / unit, F = Number(feesAccrued) / unit;
  const owed = status === 1 ? q.map((qi, i) => (i === winner ? qi - redeemed : 0)) : q.slice();
  const liability = status === 1 ? owed[winner] : Math.max(...owed);
  return { vault: V, subsidy: S, fees: F, maxLoss: b * Math.log(n), liability, surplus: V - F - liability,
    pnlIf: owed.map((oi) => V - oi - S), resolved: status === 1 }; // creator's net (incl. accrued fees) if outcome i wins
}

// Fetch the last `limit` transactions touching the market (browser or node web3.js Connection).
// Public devnet RPC rate-limits getTransaction, so this goes one at a time with backoff and keeps a cache
// (pass the same `cache` Map between refreshes so only new signatures are fetched).
const pause = (ms) => new Promise((r) => setTimeout(r, ms));
async function withRetry(fn, tries = 6) {
  for (let k = 0; ; k++) {
    try { return await fn(); } catch (e) { if (k >= tries || !/429|Too many/i.test(String(e?.message ?? e))) throw e; await pause(500 * 2 ** k); }
  }
}
export async function fetchTxs(conn, market, limit = 100, cache = new Map()) {
  const sigs = await withRetry(() => conn.getSignaturesForAddress(market, { limit }));
  for (const s of sigs) {
    if (s.err || cache.has(s.signature)) continue;
    const t = await withRetry(() => conn.getTransaction(s.signature, { maxSupportedTransactionVersion: 0, commitment: "confirmed" }));
    if (t) cache.set(s.signature, { signature: s.signature, slot: t.slot, blockTime: t.blockTime,
      signer: (t.transaction.message.staticAccountKeys ?? t.transaction.message.accountKeys)[0].toBase58(), logs: t.meta?.logMessages ?? null });
    await pause(120);
  }
  return sigs.filter((s) => cache.has(s.signature)).map((s) => cache.get(s.signature));
}

// Small inline SVG line chart of outcome probabilities over trades.
export function chartSvg(points, colors, w = 560, h = 160) {
  if (points.length < 2) return `<svg viewBox="0 0 ${w} ${h}" width="100%"><text x="10" y="${h / 2}" fill="#8b95a8" font-size="13">No trades yet</text></svg>`;
  const n = points[0].prices.length, x = (i) => 30 + (i * (w - 40)) / (points.length - 1), y = (p) => 10 + (1 - p) * (h - 30);
  const grid = [0, 0.5, 1].map((p) => `<line x1="30" x2="${w - 10}" y1="${y(p)}" y2="${y(p)}" stroke="#232a38"/><text x="0" y="${y(p) + 4}" fill="#8b95a8" font-size="11">${p * 100}%</text>`).join("");
  const lines = Array.from({ length: n }, (_, k) => `<polyline fill="none" stroke="${colors[k]}" stroke-width="2" points="${points.map((pt, i) => `${x(i).toFixed(1)},${y(pt.prices[k]).toFixed(1)}`).join(" ")}"/>`).join("");
  return `<svg viewBox="0 0 ${w} ${h}" width="100%" role="img" aria-label="price history">${grid}${lines}<text x="30" y="${h - 4}" fill="#8b95a8" font-size="11">start</text><text x="${w - 10}" y="${h - 4}" fill="#8b95a8" font-size="11" text-anchor="end">now · ${points.length - 1} trades</text></svg>`;
}
