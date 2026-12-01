import { Connection, PublicKey, Transaction, TransactionInstruction, ComputeBudgetProgram, SystemProgram } from "https://esm.sh/@solana/web3.js@1.98.0";
import * as L from "./lmsr.js";
import { META } from "./meta.js";
import * as H from "./history.js";

const qs = new URLSearchParams(location.search);
const RPC = qs.get("rpc") || "https://api.devnet.solana.com";
const PROGRAM = new PublicKey(qs.get("program") || "7uKjZAG4m5vFd77rWD1kasKV2YwQrzSaHeeFM6a7NWsz");
// Default: the long-running devnet demo market opened in-window on 1 Dec 2026 (docs/DEMO_MARKET_devnet.json).
const DEMO_MARKET = "GctpN5sML22VTEKLdwnNbR8yVnZGAqAcVDR454Uwug29";
const MARKET = new PublicKey(qs.get("market") || DEMO_MARKET);
const LABELS = (qs.get("outcomes") || "").split("|").filter(Boolean);
const MMETA = META[MARKET.toBase58()] || {};
if (!LABELS.length && MMETA.outcomes) LABELS.push(...MMETA.outcomes);
const TOKEN = new PublicKey("TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA");
const ATA = new PublicKey("ATokenGPvbdGVxr1b2hvZbsiqW5xWH25efTNsLJA8knL");
const COLORS = ["#ff6b6b", "#2fd18b", "#8b7bff", "#ffb84d", "#4dc3ff", "#ff7ad9", "#c6e05a", "#9aa7bd"];
const conn = new Connection(RPC, "confirmed");
const $ = (id) => document.getElementById(id);
let market, wallet, side = "buy", position = null;

const log = (t, cls = "") => { const el = document.createElement("div"); el.className = cls; el.textContent = `${new Date().toLocaleTimeString()}  ${t}`; $("log").prepend(el); };
const units = (x, dec) => Number(x) / 10 ** dec;
const label = (i) => LABELS[i] || (market?.oracle ? ["No (below strike)", "Yes (at or above)"][i] : `Outcome ${i}`);
const fmtPx = (v, e) => (Number(v) * 10 ** e).toLocaleString(undefined, { maximumFractionDigits: 4 });
const posPda = (owner) => PublicKey.findProgramAddressSync([new TextEncoder().encode("position"), MARKET.toBytes(), owner.toBytes()], PROGRAM)[0];
const ataOf = (owner, mint) => PublicKey.findProgramAddressSync([owner.toBytes(), TOKEN.toBytes(), mint.toBytes()], ATA)[0];

async function load() {
  if (!MARKET) { $("title").textContent = "Add ?market=<market address> to the URL"; return; }
  const acc = await conn.getAccountInfo(MARKET);
  if (!acc || !acc.owner.equals(PROGRAM)) { $("title").textContent = "Market account not found for this program on devnet"; return; }
  market = L.decodeMarket(acc.data);
  const vaultBal = await conn.getTokenAccountBalance(new PublicKey(market.vault)).catch(() => null);
  $("title").textContent = qs.get("q") || L.marketSummary(market, Math.floor(Date.now() / 1000), MMETA).question;
  $("subtitle").textContent = market.status === 1 ? `Resolved: ${label(market.winner)} won` : "Open for trading";
  const p = L.prices(market);
  $("outcomes").innerHTML = p.map((x, i) => `
    <div class="outcome"><div class="row" style="border:0;padding:0"><span>${label(i)}${market.status === 1 && market.winner === i ? " ✓" : ""}</span><span class="big">${(x * 100).toFixed(1)}%</span></div>
    <div class="bar"><i style="width:${(x * 100).toFixed(2)}%;background:${market.oracle ? (i ? "var(--yes)" : "var(--no)") : COLORS[i]}"></i></div></div>`).join("");
  $("outcome").innerHTML = p.map((_, i) => `<option value="${i}">${label(i)}</option>`).join("");
  const dec = market.decimals;
  $("facts").innerHTML = [
    ["Liquidity b", `${(Number(market.bWad) / 1e18).toLocaleString()} tokens`],
    ["Maker subsidy (max loss)", `${units(market.subsidy, dec)} tokens`],
    ["Vault balance", vaultBal ? `${vaultBal.value.uiAmountString} tokens` : "?"],
    ["Trade fee", market.version === 2 ? `${market.feeBps / 100}% (fees accrued ${units(market.feesAccrued, dec)})` : "none (v0.1 market)"],
    ["Collateral mint", `<span class="mono">${new PublicKey(market.mint).toBase58()}</span>`],
    ["Market account", `<a class="mono" href="https://explorer.solana.com/address/${MARKET.toBase58()}?cluster=devnet" target="_blank">${MARKET.toBase58()}</a>`],
  ].map(([k, v]) => `<div class="row"><span class="mute">${k}</span><span style="text-align:right">${v}</span></div>`).join("");
  if (market.oracle) {
    $("oraclePanel").style.display = "block";
    $("rule").textContent = `Yes if price ≥ ${fmtPx(market.strike, market.strikeExpo)}`;
    $("feed").textContent = "0x" + L.hex(market.feedId);
    const exp = new Date(Number(market.expiry) * 1000);
    const left = Number(market.expiry) - Date.now() / 1000;
    $("expiry").textContent = `${exp.toUTCString()}${left > 0 ? ` (in ${Math.floor(left / 3600)}h ${Math.floor((left % 3600) / 60)}m)` : " (closed)"}`;
    $("settleRule").textContent = market.oracle === 1
      ? "Anyone can settle with the one verified Pyth update that covers the expiry second (prev_publish_time < expiry <= publish_time). Nobody can pick the price."
      : `Anyone can settle with the first Pyth push published within ${market.maxDelay}s after expiry, read from Pyth's own feed account.`;
    livePrice();
    settlePanel();
  }
  await loadPosition();
  quote();
  if (!histLoading && Date.now() - histAt > 45000) loadHistory();
}

// ---- Trade history, price chart, PnL, maker view (in-window 1 Dec 2026) ----
const txCache = new Map(); let events = [], histAt = 0, histLoading = false, rep = null;
const short = (a) => a ? a.slice(0, 4) + "…" + a.slice(-4) : "";
async function loadHistory() {
  histLoading = true;
  try {
    events = H.eventsFromTxs(await H.fetchTxs(conn, MARKET, 100, txCache)); histAt = Date.now();
    const dec = market.decimals, b = Number(market.bWad) / 1e18;
    rep = H.replay(events, market.n, b, dec);
    const colors = market.oracle ? ["#ff6b6b", "#2fd18b"] : COLORS;
    $("chart").innerHTML = H.chartSvg(rep.points, colors);
    $("legend").innerHTML = Array.from({ length: market.n }, (_, i) => `<span style="color:${colors[i]}">■</span> ${label(i)}`).join(" &nbsp; ");
    const ex = (sig) => `https://explorer.solana.com/tx/${sig}?cluster=devnet`;
    const trades = events.filter((e) => e.type !== "create").slice(-20).reverse();
    $("tape").innerHTML = trades.length ? trades.map((e) => {
      const t = e.time ? new Date(e.time * 1000).toISOString().slice(5, 16).replace("T", " ") : "";
      const what = e.type === "buy" || e.type === "sell"
        ? `<b class="${e.type === "buy" ? "ok" : "err"}">${e.type}</b> ${units(e.shares, dec)} ${label(e.outcome)} for ${units(e.type === "buy" ? e.amount + e.fee : e.amount - e.fee, dec).toFixed(4)} (fee ${units(e.fee, dec).toFixed(4)})`
        : e.type === "oracle_resolve" ? `<b>settled from Pyth</b> at ${L.fmtPrice(e.price, e.expo)}: ${label(e.winner)}`
        : e.type === "resolve" ? `<b>resolved</b>: ${label(e.winner)}` : e.type === "redeem" ? `redeemed ${units(e.amount, dec)}` : `fees withdrawn ${units(e.amount, dec)}`;
      return `<div class="row"><span>${t} UTC · ${what}</span><a class="mono" href="${ex(e.signature)}" target="_blank">${short(e.trader)}</a></div>`;
    }).join("") : "No trades yet.";
    const vb = await conn.getTokenAccountBalance(new PublicKey(market.vault)).catch(() => null);
    if (vb) {
      const mv = H.makerView({ vault: BigInt(vb.value.amount), subsidy: market.subsidy, feesAccrued: market.feesAccrued, decimals: dec, q: rep.q, b, n: market.n, status: market.status, winner: market.winner, redeemed: rep.redeemed });
      const r = (k, v) => `<div class="row"><span class="mute">${k}</span><span style="text-align:right">${v}</span></div>`;
      $("maker").innerHTML = r("Subsidy locked by the creator", `${mv.subsidy.toFixed(4)} tokens`) + r("Worst-case maker loss (b·ln n)", `${mv.maxLoss.toFixed(4)} tokens`)
        + r("Fees earned (not yet withdrawn)", `${mv.fees.toFixed(4)} tokens`) + r("Vault balance", `${mv.vault.toFixed(4)} tokens`)
        + r(mv.resolved ? "Still owed to unredeemed winners" : "Largest possible payout", `${mv.liability.toFixed(4)} tokens`)
        + r("Vault surplus over that payout", `<span class="${mv.surplus >= 0 ? "ok" : "err"}">${mv.surplus.toFixed(4)} tokens</span>`)
        + (mv.resolved ? r(`Creator net (${label(market.winner)} won)`, `${mv.pnlIf[market.winner].toFixed(4)} tokens`)
          : mv.pnlIf.map((x, i) => r(`Creator net if ${label(i)} wins`, `<span class="${x >= 0 ? "ok" : "err"}">${x >= 0 ? "+" : ""}${x.toFixed(4)}</span>`)).join(""));
    }
    renderPnl();
  } catch (e) { $("chart").textContent = "Could not load history: " + (e.message || e); }
  finally { histLoading = false; }
}
function renderPnl() {
  if (!wallet || !rep || !market) return;
  const p = H.positionPnl(events, wallet.toBase58(), market.n, market.decimals, L.prices(market), market.status, market.winner);
  if (!p.trades) return;
  const r = (k, v) => `<div class="row"><span class="mute">${k}</span><span>${v}</span></div>`;
  $("pnl").innerHTML = r("Trades", p.trades) + r("Paid (incl. fees)", p.paid.toFixed(4)) + r("Received", p.received.toFixed(4))
    + r(market.status === 1 ? "Still redeemable" : "Value at current prices", p.value.toFixed(4))
    + r("PnL", `<b class="${p.pnl >= 0 ? "ok" : "err"}">${p.pnl >= 0 ? "+" : ""}${p.pnl.toFixed(4)}</b>`)
    + (market.status === 1 ? "" : p.payoutIf.map((s, i) => r(`Pays if ${label(i)} wins`, s.toFixed(4))).join(""));
}

const PUSH = new PublicKey("pythWSnswVUd12oZpeFP8e9CVaEqJg25g1Vtc2biRsT");
// Live price straight from Pyth's sponsored push-feed account on devnet (no API key needed).
async function livePrice() {
  try {
    const [acct] = PublicKey.findProgramAddressSync([new Uint8Array(2), market.feedId], PUSH);
    const a = await conn.getAccountInfo(acct); const d = a.data; const v = new DataView(d.buffer, d.byteOffset + 41);
    const px = v.getBigInt64(32, true), expo = v.getInt32(48, true), pub = Number(v.getBigInt64(52, true));
    $("livePx").textContent = fmtPx(px, expo);
    $("livePx").title = `Pyth push feed ${acct.toBase58()}, published ${new Date(pub * 1000).toUTCString()}`;
  } catch { $("livePx").textContent = "unavailable"; }
}

let settleInfo = null;
async function settlePanel() {
  if (!market?.oracle) return;
  let push = null;
  try { const a = await conn.getAccountInfo(pushAccount()); if (a) push = L.decodePriceUpdate(a.data); } catch {}
  const now = (await conn.getBlockTime(await conn.getSlot()).catch(() => null)) ?? Math.floor(Date.now() / 1000);
  settleInfo = L.settleState(market, push, now);
  $("settleState").textContent = settleInfo.text;
  $("settleState").className = settleInfo.state === "ready" ? "ok" : settleInfo.state === "missed" ? "err" : "mute";
  $("settle").disabled = settleInfo.state !== "ready" || !wallet;
  $("settle").textContent = settleInfo.state === "ready" ? (wallet ? "Settle from Pyth now" : "Connect a wallet to settle") : "Settle from Pyth";
  $("settleBox").style.display = market.status === 1 ? "none" : "block";
}
const pushAccount = () => PublicKey.findProgramAddressSync([new Uint8Array(2), market.feedId], PUSH)[0];

async function settle() {
  const keys = [{ pubkey: MARKET, isSigner: false, isWritable: true }, { pubkey: pushAccount(), isSigner: false, isWritable: false }];
  try { await send(new TransactionInstruction({ programId: PROGRAM, keys, data: L.ixResolveWithOracle() })); log("market settled from Pyth", "ok"); }
  catch (e) { log(String(e.message || e), "err"); }
  await load();
}

async function loadPosition() {
  if (!wallet || !market) return;
  const acc = await conn.getAccountInfo(posPda(wallet));
  position = acc ? L.decodePosition(acc.data) : null;
  const dec = market.decimals;
  $("position").innerHTML = position
    ? position.shares.slice(0, market.n).map((s, i) => `<div class="row"><span>${label(i)}</span><span>${units(s, dec)} shares</span></div>`).join("")
    : "No shares yet.";
  renderPnl();
  const canRedeem = market.status === 1 && position && position.shares[market.winner] > 0n;
  $("redeem").style.display = canRedeem ? "block" : "none";
  $("trade").disabled = market.status !== 0;
  $("trade").textContent = market.status !== 0 ? "Market resolved" : side === "buy" ? "Buy shares" : "Sell shares";
}

function quote() {
  if (!market) return;
  const o = Number($("outcome").value || 0), a = Number($("amount").value || 0), slip = Number($("slip").value || 0) / 100;
  if (!(a > 0)) { $("quote").textContent = ""; return; }
  const raw = side === "buy" ? L.cost(market, o, a) : -L.cost(market, o, -a);
  const fee = raw * market.feeBps / 1e4;
  const total = side === "buy" ? raw + fee : raw - fee;
  $("quote").textContent = side === "buy"
    ? `≈ ${total.toFixed(6)} tokens incl. fee ${fee.toFixed(6)} · avg price ${(raw / a).toFixed(4)} · pays ${a} if it wins · max ${(total * (1 + slip)).toFixed(6)}`
    : `≈ ${total.toFixed(6)} tokens after fee ${fee.toFixed(6)} · min ${(total * (1 - slip)).toFixed(6)}`;
  return { o, a, total, slip };
}

async function send(ix, extra = []) {
  const tx = new Transaction().add(ComputeBudgetProgram.setComputeUnitLimit({ units: 600_000 }), ...extra, ix);
  tx.feePayer = wallet; tx.recentBlockhash = (await conn.getLatestBlockhash()).blockhash;
  const { signature } = await window.phantom.solana.signAndSendTransaction(tx);
  log(`sent ${signature.slice(0, 16)}…`);
  await conn.confirmTransaction(signature, "confirmed");
  log(`confirmed: https://explorer.solana.com/tx/${signature}?cluster=devnet`, "ok");
}

async function trade() {
  const q = quote(); if (!q) return;
  const dec = market.decimals; const mint = new PublicKey(market.mint);
  const ta = ataOf(wallet, mint);
  if (!(await conn.getAccountInfo(ta))) { log("You have no token account for the collateral mint on devnet. Get test tokens first.", "err"); return; }
  const shares = BigInt(Math.round(q.a * 10 ** dec));
  const keys = [
    { pubkey: wallet, isSigner: true, isWritable: true },
    { pubkey: MARKET, isSigner: false, isWritable: true },
    { pubkey: posPda(wallet), isSigner: false, isWritable: true },
    { pubkey: new PublicKey(market.vault), isSigner: false, isWritable: true },
    { pubkey: ta, isSigner: false, isWritable: true },
    { pubkey: TOKEN, isSigner: false, isWritable: false },
  ];
  let data;
  if (side === "buy") {
    keys.push({ pubkey: SystemProgram.programId, isSigner: false, isWritable: false });
    data = L.ixBuy(q.o, shares, BigInt(Math.ceil(q.total * (1 + q.slip) * 10 ** dec)) + 2n);
  } else {
    data = L.ixSell(q.o, shares, BigInt(Math.max(0, Math.floor(q.total * (1 - q.slip) * 10 ** dec))));
  }
  try { await send(new TransactionInstruction({ programId: PROGRAM, keys, data })); } catch (e) { log(String(e.message || e), "err"); }
  histAt = 0; await load();
}

async function redeem() {
  const mint = new PublicKey(market.mint);
  const keys = [
    { pubkey: wallet, isSigner: true, isWritable: true },
    { pubkey: MARKET, isSigner: false, isWritable: true },
    { pubkey: posPda(wallet), isSigner: false, isWritable: true },
    { pubkey: new PublicKey(market.vault), isSigner: false, isWritable: true },
    { pubkey: ataOf(wallet, mint), isSigner: false, isWritable: true },
    { pubkey: TOKEN, isSigner: false, isWritable: false },
  ];
  try { await send(new TransactionInstruction({ programId: PROGRAM, keys, data: L.ixRedeem() })); } catch (e) { log(String(e.message || e), "err"); }
  await load();
}

$("connect").onclick = async () => {
  const p = window.phantom?.solana;
  if (!p) { log("No Phantom wallet found. Install Phantom and switch it to devnet.", "err"); return; }
  const r = await p.connect(); wallet = new PublicKey(r.publicKey.toString());
  $("connect").textContent = wallet.toBase58().slice(0, 4) + "…" + wallet.toBase58().slice(-4);
  log("wallet connected (make sure Phantom is on devnet)"); await loadPosition(); settlePanel();
};
$("sideBuy").onclick = () => { side = "buy"; $("sideBuy").className = "on"; $("sideSell").className = "ghost"; loadPosition(); quote(); };
$("sideSell").onclick = () => { side = "sell"; $("sideSell").className = "on"; $("sideBuy").className = "ghost"; loadPosition(); quote(); };
["outcome", "amount", "slip"].forEach((id) => ($(id).oninput = quote));
$("trade").onclick = trade; $("redeem").onclick = redeem; $("settle").onclick = settle;
load().catch((e) => { $("title").textContent = "Could not load market"; log(String(e), "err"); });
setInterval(() => market && load().catch(() => {}), 15000);
