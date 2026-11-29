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
