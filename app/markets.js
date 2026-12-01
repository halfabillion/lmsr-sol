import { Connection, PublicKey } from "https://esm.sh/@solana/web3.js@1.98.0";
import * as L from "./lmsr.js";
import { META } from "./meta.js";

const qs = new URLSearchParams(location.search);
const conn = new Connection(qs.get("rpc") || "https://api.devnet.solana.com", "confirmed");
const PROGRAM = new PublicKey(qs.get("program") || "7uKjZAG4m5vFd77rWD1kasKV2YwQrzSaHeeFM6a7NWsz");
const COLORS = ["#ff6b6b", "#2fd18b", "#8b7bff", "#ffb84d", "#4dc3ff", "#ff7ad9", "#c6e05a", "#9aa7bd"];
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
let rows = [], filter = "all";

async function load() {
  const accs = await conn.getProgramAccounts(PROGRAM, { filters: [{ memcmp: { offset: 0, bytes: L.MARKET_TAG_B58 } }] });
  const now = (await conn.getBlockTime(await conn.getSlot()).catch(() => null)) ?? Math.floor(Date.now() / 1000);
  rows = accs.flatMap(({ pubkey, account }) => {
    try { const m = L.decodeMarket(account.data); return [{ addr: pubkey.toBase58(), m, s: L.marketSummary(m, now, META[pubkey.toBase58()]) }]; }
    catch { return []; }
  }).sort((a, b) => a.s.sortKey - b.s.sortKey);
  const open = rows.filter((r) => r.s.status === "open").length;
  $("summary").textContent = `${rows.length} markets · ${open} open`;
  render();
}

function render() {
  const shown = rows.filter((r) => filter === "all" || (filter === "price" ? r.m.oracle : r.s.status === filter));
  $("grid").innerHTML = shown.map(({ addr, m, s }) => `
    <a class="card" href="./?market=${addr}">
      <div style="display:flex;justify-content:space-between;gap:8px;align-items:start"><div class="q">${esc(s.question)}</div><span class="st ${s.status}">${s.status}</span></div>
      ${s.prices.map((p, i) => `<div class="o"><div class="row"><span>${esc(s.labels[i])}${m.status === 1 && m.winner === i ? " ✓" : ""}</span><b>${(p * 100).toFixed(1)}%</b></div>
        <div class="bar"><i style="width:${(p * 100).toFixed(2)}%;background:${m.oracle ? (i ? "var(--yes)" : "var(--no)") : COLORS[i]}"></i></div></div>`).join("")}
      <div class="meta"><span>${esc(s.statusText)}</span><span>${s.kind} · b ${s.b} · fee ${s.feePct}%</span></div>
    </a>`).join("") || `<div class="mute">No markets match this filter.</div>`;
}

document.querySelectorAll(".filters button").forEach((b) => (b.onclick = () => {
  filter = b.dataset.f; document.querySelectorAll(".filters button").forEach((x) => (x.className = x === b ? "on" : "")); render();
}));
load().catch((e) => { $("summary").textContent = "Could not load markets: " + e.message; });
setInterval(() => load().catch(() => {}), 30000);
