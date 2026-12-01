// Headless check of the markets page logic (app/markets.js load()): same RPC filter, decoder and summaries.
import { Connection, PublicKey } from "@solana/web3.js";
import * as L from "../app/lmsr.js";
import { META } from "../app/meta.js";
const conn = new Connection(process.env.RPC_URL ?? "https://api.devnet.solana.com", "confirmed");
const PROGRAM = new PublicKey(process.env.PROGRAM_ID ?? "7uKjZAG4m5vFd77rWD1kasKV2YwQrzSaHeeFM6a7NWsz");
const accs = await conn.getProgramAccounts(PROGRAM, { filters: [{ memcmp: { offset: 0, bytes: L.MARKET_TAG_B58 } }] });
const now = await conn.getBlockTime(await conn.getSlot());
const rows = accs.map(({ pubkey, account }) => ({ addr: pubkey.toBase58(), s: L.marketSummary(L.decodeMarket(account.data), now, META[pubkey.toBase58()]) })).sort((a, b) => a.s.sortKey - b.s.sortKey);
for (const r of rows) console.log(r.s.status.padEnd(9), r.addr.slice(0, 8), r.s.question, "|", r.s.prices.map((p, i) => `${r.s.labels[i]} ${(p * 100).toFixed(1)}%`).join(", "), "|", r.s.statusText);
console.log(`${rows.length} markets, ${rows.filter((r) => r.s.status === "open").length} open`);
