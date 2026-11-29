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
