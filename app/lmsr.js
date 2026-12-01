// Pure helpers shared by the trading page and the node tests.
// Layout matches program/src/state.rs (v0.1 = 264 bytes, v0.2 = 336 bytes).
export const MAX_OUTCOMES = 8;
export const WAD = 10n ** 18n;

const u = (d, at, n) => { let v = 0n; for (let i = n - 1; i >= 0; i--) v = (v << 8n) | BigInt(d[at + i]); return v; };
const s = (d, at, n) => { const v = u(d, at, n); const top = 1n << BigInt(8 * n - 1); return v >= top ? v - (top << 1n) : v; };

export function decodeMarket(data) {
  const d = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (d.length < 264 || d[0] !== 1) throw new Error("not an lmsr-sol market account");
  const q = []; for (let k = 0; k < MAX_OUTCOMES; k++) q.push(u(d, 136 + 16 * k, 16));
  const m = {
    bump: d[1], vaultBump: d[2], n: d[3], status: d[4], winner: d[5], decimals: d[6],
    authority: d.slice(8, 40), mint: d.slice(40, 72), vault: d.slice(72, 104),
    marketId: u(d, 104, 8), bWad: u(d, 112, 16), subsidy: u(d, 128, 8), q,
    version: d.length >= 336 ? 2 : 1, feeBps: 0, oracle: 0, feesAccrued: 0n,
    feedId: null, strike: 0n, strikeExpo: 0, expiry: 0n, maxDelay: 0,
  };
  if (m.version === 2) {
    m.feeBps = Number(u(d, 264, 2)); m.oracle = d[266]; m.maxDelay = Number(u(d, 268, 4));
    m.feesAccrued = u(d, 272, 8); m.feedId = d.slice(280, 312); m.strike = s(d, 312, 8);
    m.strikeExpo = Number(s(d, 320, 4)); m.expiry = s(d, 328, 8);
  }
  return m;
}

export function decodePosition(data) {
  const d = data instanceof Uint8Array ? data : new Uint8Array(data);
  if (d.length < 136 || d[0] !== 2) throw new Error("not a position account");
  const shares = []; for (let k = 0; k < MAX_OUTCOMES; k++) shares.push(u(d, 72 + 8 * k, 8));
  return { market: d.slice(8, 40), owner: d.slice(40, 72), shares };
}

// Float LMSR (display only; the program does exact maker-protective maths).
export function prices(m) {
  const b = Number(m.bWad) / 1e18; const q = m.q.slice(0, m.n).map((x) => Number(x) / 1e18);
  const mx = Math.max(...q); const e = q.map((x) => Math.exp((x - mx) / b)); const z = e.reduce((a, c) => a + c, 0);
  return e.map((x) => x / z);
}
export function cost(m, outcome, sharesWhole) {
  const b = Number(m.bWad) / 1e18; const q = m.q.slice(0, m.n).map((x) => Number(x) / 1e18);
  const C = (v) => { const mx = Math.max(...v); return mx + b * Math.log(v.reduce((a, x) => a + Math.exp((x - mx) / b), 0)); };
  const q2 = q.slice(); q2[outcome] += sharesWhole; return C(q2) - C(q);
}

const le = (v, n) => { const out = new Uint8Array(n); let x = BigInt.asUintN(8 * n, BigInt(v)); for (let i = 0; i < n; i++) { out[i] = Number(x & 0xffn); x >>= 8n; } return out; };
const cat = (...a) => { const t = new Uint8Array(a.reduce((s, x) => s + x.length, 0)); let o = 0; for (const x of a) { t.set(x, o); o += x.length; } return t; };
export const ixBuy = (outcome, amount, maxCost) => cat([1, outcome], le(amount, 8), le(maxCost, 8));
export const ixSell = (outcome, amount, minPayout) => cat([2, outcome], le(amount, 8), le(minPayout, 8));
export const ixRedeem = () => new Uint8Array([4]);
export const ixResolveWithOracle = () => new Uint8Array([6]);
export const ixWithdrawFees = () => new Uint8Array([7]);
export function ixCreateMarketV2({ marketId, n, bWad, feeBps = 0, oracle = 0, feedId = new Uint8Array(32), strike = 0, strikeExpo = 0, expiry = 0, maxDelay = 0 }) {
  return cat([5], le(marketId, 8), [n], le(bWad, 16), le(feeBps, 2), [oracle], feedId, le(strike, 8), le(strikeExpo, 4), le(expiry, 8), le(maxDelay, 4), [0]);
}
export const hex = (b) => Array.from(b, (x) => x.toString(16).padStart(2, "0")).join("");

// ---- Settlement (in-window 1 Dec 2026) ----
export const FALLBACK_SECS = 3 * 86_400; // program: creator may resolve an oracle market by hand only after expiry + max_delay + this
// Pyth PriceUpdateV2 body (after the 8-byte discriminator, write authority and verification level), as the program parses it.
export function decodePriceUpdate(data) {
  const d = data instanceof Uint8Array ? data : new Uint8Array(data);
  const v = new DataView(d.buffer, d.byteOffset + 41);
  return { feedId: d.slice(41, 73), price: v.getBigInt64(32, true), conf: v.getBigUint64(40, true), expo: v.getInt32(48, true),
    publishTime: Number(v.getBigInt64(52, true)), prevPublishTime: Number(v.getBigInt64(60, true)) };
}
// What can be done to settle a market right now. `push` = decoded push-feed update or null; `now` = unix seconds (chain time).
export function settleState(m, push, now) {
  if (m.status === 1) return { state: "resolved", text: `Resolved: outcome ${m.winner} won.` };
  if (!m.oracle) return { state: "manual", text: "Manual market: the creator resolves it." };
  const expiry = Number(m.expiry), end = expiry + m.maxDelay, fallback = end + FALLBACK_SECS;
  if (now < expiry) return { state: "trading", text: `Trading until expiry; settlement opens in ${fmtDur(expiry - now)}.`, wait: expiry - now };
  if (m.oracle === 1) return { state: "pull", text: "Pull-oracle market: settle with the verified Pyth update covering the expiry second (post it with the Pyth receiver, then call resolve_with_oracle)." };
  if (push && push.publishTime >= expiry && push.publishTime <= end)
    return { state: "ready", text: `Ready: Pyth pushed ${fmtPrice(push.price, push.expo)} at ${new Date(push.publishTime * 1000).toISOString()} (inside the window). Anyone can settle now.`, push };
  if (!push || push.publishTime < expiry) {
    if (now <= end) return { state: "waiting", text: `Expired. Waiting for the first Pyth push after expiry (window closes in ${fmtDur(end - now)}).` };
    return { state: "missed", text: "No push landed in the window." };
  }
  // the feed has already moved past the window: the in-window push was overwritten
  if (now <= fallback) return { state: "missed", text: `The settlement window was missed (the feed is past expiry + ${m.maxDelay}s). The creator may resolve by hand after ${new Date(fallback * 1000).toISOString()}.` };
  return { state: "fallback", text: "Window missed and the fallback delay has passed: the creator can resolve by hand." };
}
export const fmtDur = (s) => { s = Math.max(0, Math.round(s)); const d = Math.floor(s / 86400), h = Math.floor((s % 86400) / 3600), m = Math.floor((s % 3600) / 60);
  return d ? `${d}d ${h}h` : h ? `${h}h ${m}m` : m ? `${m}m ${s % 60}s` : `${s}s`; };
export const fmtPrice = (p, e) => "$" + (Number(p) * 10 ** e).toLocaleString("en-US", { maximumFractionDigits: 4 });

// ---- Market list helpers (in-window 1 Dec 2026) ----
export const MARKET_TAG_B58 = "2"; // base58 of the 1-byte market tag (0x01) at offset 0, for getProgramAccounts memcmp
export function marketSummary(m, now, meta = {}) {
  const pr = prices(m);
  const oracleQ = m.oracle ? `SOL/USD at or above ${fmtPrice(m.strike, m.strikeExpo)} at ${new Date(Number(m.expiry) * 1000).toISOString().slice(0, 16).replace("T", " ")} UTC?` : null;
  const question = meta.q || oracleQ || `LMSR market #${m.marketId} (${m.n} outcomes)`;
  const labels = meta.outcomes || (m.oracle ? ["No", "Yes"] : pr.map((_, i) => `Outcome ${i}`));
  let status, statusText;
  if (m.status === 1) { status = "resolved"; statusText = `Resolved: ${labels[m.winner] ?? m.winner}`; }
  else if (m.oracle && now >= Number(m.expiry)) { status = "settling"; statusText = "Expired: awaiting settlement"; }
  else if (m.oracle) { status = "open"; statusText = `Open · closes in ${fmtDur(Number(m.expiry) - now)}`; }
  else { status = "open"; statusText = "Open · creator resolves"; }
  const sortKey = status === "open" ? (m.oracle ? Number(m.expiry) : 9e12) : status === "settling" ? -1 : 1e13;
  return { question, labels, prices: pr, status, statusText, sortKey,
    b: Number(m.bWad) / 1e18, feePct: m.feeBps / 100, kind: m.oracle === 2 ? "Pyth push" : m.oracle === 1 ? "Pyth pull" : "Manual" };
}
