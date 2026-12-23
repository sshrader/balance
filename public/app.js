"use strict";
/* ---------- config ---------- */
const TOKEN_PROGRAMS = [
  "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA",
  "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb"
];
// Known mints: mint -> [symbol, usdPriceOrNull]. Tokens with a price are counted in the portfolio total.
const KNOWN = {
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": ["USDC", 1],
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB": ["USDT", 1],
  "So11111111111111111111111111111111111111112": ["wSOL", null],
  "DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263": ["BONK", null],
  "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN": ["JUP", null]
};
const WSOL = "So11111111111111111111111111111111111111112";
const REFRESH_MS = 60000, TICK_MS = 10000, MAX_WALLETS = 25;
const HIST_STALE_MS = 600000;
const BASE58_RE = /[1-9A-HJ-NP-Za-km-z]{32,44}/;
const TF = { "1m": 60, "5m": 300, "15m": 900, "1h": 3600, "1D": 86400 };

/* ---------- helpers ---------- */
const $ = s => document.querySelector(s);
const esc = s => String(s).replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const usd = n => n.toLocaleString("en-US", { style: "currency", currency: "USD" });
const short = s => s.slice(0, 4) + "…" + s.slice(-4);
const sleep = ms => new Promise(r => setTimeout(r, ms));
const store = {
  get(k, d) { try { return localStorage.getItem(k) ?? d; } catch { return d; } },
  set(k, v) { try { localStorage.setItem(k, v); } catch { } },
  del(k) { try { localStorage.removeItem(k); } catch { } }
};
const setStatus = (t, err) => { const s = $("#status"); s.textContent = t; s.className = err ? "err" : ""; };

async function api(path, method = "GET", body) {
  const r = await fetch("/api" + path, {
    method, credentials: "same-origin", headers: { "Content-Type": "application/json" },
    body: body ? JSON.stringify(body) : undefined
  });
  let j = {}; try { j = await r.json(); } catch { }
  if (!r.ok) { const e = new Error(j.error || "Request failed (" + r.status + ")"); e.status = r.status; throw e; }
  return j;
}
async function rpc(method, params) {
  const r = await fetch("/api/rpc", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ method, params })
  });
  let j = {}; try { j = await r.json(); } catch { }
  if (!r.ok) throw new Error(j?.error?.message || "RPC " + r.status);
  if (j.error) throw new Error(j.error.message);
  return j.result;
}
async function rpcRetry(method, params) {
  for (let i = 0; ; i++) {
    try { return await rpc(method, params); }
    catch (e) { if (i < 5 && /429|rate|too many/i.test(e.message)) { await sleep(1500 * (i + 1)); continue; } throw e; }
  }
}
async function getPrice() {
  try {
    const r = await fetch("https://api.coingecko.com/api/v3/simple/price?ids=solana&vs_currencies=usd&include_24hr_change=true");
    const j = await r.json();
    return { usd: j.solana.usd, change: j.solana.usd_24h_change, source: "CoinGecko" };
  } catch {
    const r = await fetch("https://api.coinbase.com/v2/prices/SOL-USD/spot");
    return { usd: parseFloat((await r.json()).data.amount), change: null, source: "Coinbase" };
  }
}
async function pool(items, n, fn) {
  let i = 0;
  await Promise.all(Array.from({ length: Math.min(n, items.length) }, async () => { while (i < items.length) await fn(items[i++]); }));
}

/* ---------- state ---------- */
const S = {
  user: null, wallets: [], scope: store.get("scope", "all"), price: null,
  data: {},        // address -> {sol, tokens:[{mint,amt}]} or {error}
  hist: {}, histErr: {}, histTime: {}, histBusy: false, histProgress: "",
  activity: [], combinedKey: "", combined: null
};
const label = a => (S.wallets.find(w => w.address === a)?.label) || short(a);
const scopeAddrs = () => (S.scope !== "all" && S.wallets.some(w => w.address === S.scope)) ? [S.scope] : S.wallets.map(w => w.address);

function totals(addrs) {
  let sol = 0, st = 0; const tokens = {}; let failed = 0;
  for (const a of addrs) {
    const d = S.data[a];
    if (!d || d.error) { failed++; continue; }
    sol += d.sol;
    for (const t of d.tokens) {
      if (t.mint === WSOL) { sol += t.amt; continue; } // wrapped SOL is SOL
      tokens[t.mint] = (tokens[t.mint] || 0) + t.amt;
      const k = KNOWN[t.mint]; if (k && k[1] != null) st += t.amt * k[1];
    }
  }
  return { sol, st, tokens, failed };
}
const haveTotals = () => scopeAddrs().some(a => S.data[a] && !S.data[a].error);

/* ---------- wallet list storage ---------- */
async function loadWallets() {
  if (S.user) S.wallets = (await api("/wallets")).wallets;
  else { try { S.wallets = JSON.parse(store.get("wallets", "[]")); } catch { S.wallets = []; } }
}
async function saveWallets() {
  if (S.user) {
    try { S.wallets = (await api("/wallets", "PUT", { wallets: S.wallets })).wallets; }
    catch (e) { setStatus("Could not save your list: " + e.message, true); }
  } else store.set("wallets", JSON.stringify(S.wallets));
}
async function addWallets(list) {
  let added = 0, dup = 0, over = 0;
  for (const w of list) {
    if (S.wallets.some(x => x.address === w.address)) { dup++; continue; }
    if (S.wallets.length >= MAX_WALLETS) { over++; continue; }
    S.wallets.push({ address: w.address, label: (w.label || "").slice(0, 40) }); added++;
  }
  if (added) { await saveWallets(); walletsChanged(); }
  return { added, dup, over };
}
async function removeWallet(addr) {
  S.wallets = S.wallets.filter(w => w.address !== addr);
  delete S.data[addr]; delete S.hist[addr]; delete S.histErr[addr];
  await saveWallets(); walletsChanged();
}
function walletsChanged() {
  if (S.scope !== "all" && !S.wallets.some(w => w.address === S.scope)) S.scope = "all";
  renderScope(); renderAll(); applyMode(); start();
}

/* ---------- loading wallet data ---------- */
async function loadWallet(address) {
  const sol = (await rpcRetry("getBalance", [address])).value / 1e9;
  const tokens = [];
  for (const programId of TOKEN_PROGRAMS) {
    const res = await rpcRetry("getTokenAccountsByOwner", [address, { programId }, { encoding: "jsonParsed" }]);
    for (const a of res.value) {
      const i = a.account.data.parsed.info, amt = i.tokenAmount.uiAmount;
      if (amt > 0) tokens.push({ mint: i.mint, amt });
    }
  }
  return { sol, tokens };
}
async function loadActivity() {
  const addrs = scopeAddrs().slice(0, 8), out = [];
  await pool(addrs, 3, async a => {
    try { for (const s of await rpcRetry("getSignaturesForAddress", [a, { limit: 6 }])) out.push({ ...s, wallet: a }); } catch { }
  });
  S.activity = out.sort((x, y) => (y.blockTime || 0) - (x.blockTime || 0)).slice(0, 10);
  renderActivity();
}

let refreshTimer = null, refreshing = false;
async function refresh() {
  if (refreshing) return; refreshing = true;
  try {
    const addrs = S.wallets.map(w => w.address);
    if (!addrs.length) { setStatus("Add a wallet to begin."); renderAll(); return; }
    setStatus("Loading…");
    try {
      const p = await getPrice();
      S.price = (S.price && S.price.source === "Coinbase live") ? { ...p, usd: S.price.usd, source: "Coinbase live" } : p;
    } catch (e) { setStatus("Could not load the SOL price: " + e.message, true); }
    await pool(addrs, 3, async a => {
      try { S.data[a] = await loadWallet(a); } catch (e) { S.data[a] = { error: e.message }; }
    });
    renderAll(); applyMode(); loadActivity(); ensureHistory();
    const bad = addrs.filter(a => S.data[a]?.error);
    if (bad.length) setStatus(`${bad.length} wallet(s) failed to load (${S.data[bad[0]].error}). Retrying next refresh.`, true);
    else setStatus(`Updated ${new Date().toLocaleTimeString()}. Refreshes every ${REFRESH_MS / 1000} seconds.`);
  } finally { refreshing = false; }
}
function start() { clearInterval(refreshTimer); refresh(); refreshTimer = setInterval(refresh, REFRESH_MS); }

/* ---------- rendering ---------- */
const ICON = {
  copy: '<svg viewBox="0 0 24 24" width="14" height="14" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="9" y="9" width="11" height="11" rx="2"/><path d="M5 15V6a2 2 0 0 1 2-2h9"/></svg>',
  sun: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><circle cx="12" cy="12" r="4"/><path d="M12 2v2M12 20v2M4.9 4.9l1.4 1.4M17.7 17.7l1.4 1.4M2 12h2M20 12h2M4.9 19.1l1.4-1.4M17.7 6.3l1.4-1.4"/></svg>',
  moon: '<svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8z"/></svg>'
};
const SKEL = '<div class="skel l"></div><div class="skel" style="width:55%"></div>';
function avatarStyle(addr) {
  let h = 0; for (const ch of addr) h = (h * 31 + ch.charCodeAt(0)) >>> 0;
  const a = h % 360, b = (a + 50 + ((h >> 8) % 80)) % 360;
  return `background:linear-gradient(135deg,hsl(${a} 70% 62%),hsl(${b} 70% 46%))`;
}
function ago(ts) {
  const s = Date.now() / 1000 - ts;
  if (s < 60) return "just now";
  if (s < 3600) return Math.floor(s / 60) + " min ago";
  if (s < 86400) return Math.floor(s / 3600) + " hr ago";
  if (s < 86400 * 14) { const d = Math.floor(s / 86400); return d + (d === 1 ? " day ago" : " days ago"); }
  return new Date(ts * 1000).toLocaleDateString();
}
const fmtSol = n => n.toLocaleString("en-US", { maximumFractionDigits: 4 });
const walletValue = a => { const t = totals([a]); return S.price ? t.sol * S.price.usd + t.st : 0; };

function renderPortfolio() {
  const el = $("#s-portfolio");
  if (!S.wallets.length) { el.innerHTML = '<div class="fig muted">$0.00</div><div class="sub">Add a wallet to get started.</div>'; return; }
  if (!haveTotals() || !S.price) { el.innerHTML = SKEL; return; }
  const t = totals(scopeAddrs());
  const c24 = change24();
  el.innerHTML = `<div class="fig">${usd(t.sol * S.price.usd + t.st)}</div>
    ${c24 ? `<div class="sub"><span class="pill ${c24.d >= 0 ? "gain" : "loss"}">${c24.d >= 0 ? "+" : "-"}${usd(Math.abs(c24.d))} (${c24.d >= 0 ? "+" : "-"}${Math.abs(c24.p).toFixed(2)}%)</span> in 24 hours${c24.exact ? "" : ", at today's holdings"}</div>` : ""}
    <div class="sub">${fmtSol(t.sol)} SOL${t.st ? ` and ${usd(t.st)} in stablecoins` : ""}</div>
    ${t.failed ? `<div class="sub loss">${t.failed} wallet${t.failed > 1 ? "s" : ""} could not load. Retrying.</div>` : ""}`;
}
// How much SOL you hold now against 24 hours, 7 days and 30 days ago, from your real balance history.
function renderSolBalance() {
  const el = $("#s-sol");
  if (!S.wallets.length) { el.innerHTML = '<div class="fig muted">0<span class="unit">SOL</span></div><div class="sub">Add a wallet to get started.</div>'; return; }
  if (!haveTotals()) { el.innerHTML = SKEL; return; }
  const t = totals(scopeAddrs()), c = S.user ? getCombined() : null, now = Date.now() / 1000;
  const fmt = (d, p) => { const a = Math.abs(d); return a < 0.00005 ? "no change" : `${d > 0 ? "+" : "-"}${fmtSol(a)} SOL${p != null ? ` (${d > 0 ? "+" : "-"}${Math.abs(p).toFixed(2)}%)` : ""}`; };
  const diff = secs => { const prev = histAt(c, now - secs).sol, d = t.sol - prev; return { d, p: prev > 0 ? d / prev * 100 : null }; };
  let body;
  if (c) {
    const d1 = diff(86400), d7 = diff(7 * 86400), d30 = diff(30 * 86400), cls = x => Math.abs(x.d) < 0.00005 ? "muted" : x.d > 0 ? "gain" : "loss";
    body = `<div class="sub"><span class="pill ${cls(d1) === "muted" ? "" : cls(d1)}">${fmt(d1.d, d1.p)}</span> in 24 hours</div>
      <div class="sub">7 days <span class="${cls(d7)}">${fmt(d7.d)}</span></div>
      <div class="sub">30 days <span class="${cls(d30)}">${fmt(d30.d)}</span></div>`;
  } else if (!S.user) body = '<div class="sub">Sign in to see how it changes over time.</div>';
  else if (histFailed()) body = '<div class="sub">History unavailable right now.</div>';
  else body = '<div class="sub">Reading your history…</div>';
  el.innerHTML = `<div class="fig">${fmtSol(t.sol)}<span class="unit">SOL</span></div>${body}`;
}
// Value now against value 24 hours ago. Uses your real balances then when the history is loaded.
function change24() {
  if (!S.price || S.price.change == null || !haveTotals()) return null;
  const t = totals(scopeAddrs()), now = t.sol * S.price.usd + t.st;
  const p0 = S.price.usd / (1 + S.price.change / 100);
  const c = S.user ? getCombined() : null;
  const b = c ? histAt(c, Date.now() / 1000 - 86400) : t;
  const prev = b.sol * p0 + b.st;
  if (!(prev > 0)) return null;
  return { d: now - prev, p: (now / prev - 1) * 100, exact: !!c };
}
function renderMovers() {
  const up = $("#mv-up"), dn = $("#mv-down"), flat = $("#mv-flat");
  if (!haveTotals() || !S.price) {
    const h = S.wallets.length ? SKEL : '<div class="empty"><p>Add a wallet to see how your holdings moved.</p></div>';
    up.innerHTML = h; dn.innerHTML = S.wallets.length ? SKEL : ""; flat.textContent = ""; return;
  }
  const t = totals(scopeAddrs()), items = [], flats = [];
  if (t.sol > 0 || !Object.keys(t.tokens).length) {
    const val = t.sol * S.price.usd;
    if (S.price.change == null) flats.push(`SOL ${usd(val)}`); else items.push({ sym: "SOL", name: "Solana", val, ch: S.price.change });
  }
  for (const [mint, amt] of Object.entries(t.tokens)) { const k = KNOWN[mint]; if (k && k[1] != null && amt > 0) flats.push(`${k[0]} ${usd(amt * k[1])}`); }
  const row = x => { const d = x.val - x.val / (1 + x.ch / 100);
    return `<div class="row hrow mv"><div class="who"><div class="nm">${esc(x.sym)}</div><div class="addr">${esc(x.name)} ${usd(x.val)}</div></div>
    <div class="amt"><div class="usd ${chgCls(x.ch)}">${sgn(x.ch)}</div><div class="sol">${d >= 0 ? "+" : "-"}${usd(Math.abs(d))}</div></div></div>`; };
  const gain = items.filter(x => x.ch >= 0.05).sort((a, b) => b.ch - a.ch), lose = items.filter(x => x.ch <= -0.05).sort((a, b) => a.ch - b.ch);
  const none = txt => `<div class="sub" style="margin:8px 0">${txt}</div>`;
  up.innerHTML = gain.map(row).join("") || none("Nothing is up right now.");
  dn.innerHTML = lose.map(row).join("") || none("Nothing is down right now.");
  items.filter(x => Math.abs(x.ch) < 0.05).forEach(x => flats.push(`${x.sym} ${usd(x.val)}`));
  flat.textContent = flats.length ? "Flat or unpriced for 24 hours: " + flats.join(", ") + "." : "";
}
function renderPrice() {
  const el = $("#s-price"), p = S.price;
  if (!p) { el.innerHTML = SKEL; return; }
  const ch = p.change == null ? "" : `<span class="pill ${p.change >= 0 ? "gain" : "loss"}">${p.change >= 0 ? "+" : "-"}${Math.abs(p.change).toFixed(2)}%</span> in 24 hours`;
  el.innerHTML = `<div class="fig">${usd(p.usd)}</div><div class="sub">${ch || "Live from Coinbase"}</div>`;
}
function renderMix() {
  const el = $("#s-mix");
  if (!haveTotals() || !S.price) { el.innerHTML = S.wallets.length ? SKEL : '<div class="sub">Nothing to show yet.</div>'; return; }
  const t = totals(scopeAddrs()), solUsd = t.sol * S.price.usd, total = solUsd + t.st;
  if (total <= 0) { el.innerHTML = '<div class="sub">These wallets are empty.</div>'; return; }
  const ps = solUsd / total * 100, pt = 100 - ps;
  el.innerHTML = `<div class="mix" role="img" aria-label="${ps.toFixed(0)} percent SOL, ${pt.toFixed(0)} percent stablecoins">
      <i style="width:${ps}%;background:var(--accent)"></i><i style="width:${pt}%;background:var(--muted);opacity:.55"></i></div>
    <div class="legend"><span><b style="background:var(--accent)"></b>SOL ${ps.toFixed(1)}%</span>
    <span><b style="background:var(--muted);opacity:.55"></b>Stablecoins ${pt.toFixed(1)}%</span></div>`;
}
function renderWallets() {
  const el = $("#wallets-body");
  if (!S.wallets.length) {
    el.innerHTML = `<div class="empty"><p>Add a wallet to see its balance, tokens and history. Connect Phantom to add the account you have selected there, or paste any Solana address. You can add as many as ${MAX_WALLETS}.</p>
</div>`;
    return;
  }
  const vals = S.wallets.map(w => walletValue(w.address)), sum = vals.reduce((a, b) => a + b, 0);
  el.innerHTML = S.wallets.map((w, i) => {
    const d = S.data[w.address], sel = S.scope === w.address;
    let usdTxt = '<span class="muted">Loading</span>', solTxt = "";
    if (d && d.error) { usdTxt = '<span class="loss">Could not load</span>'; solTxt = "Will retry"; }
    else if (d && S.price) { usdTxt = usd(vals[i]); solTxt = fmtSol(d.sol) + " SOL"; }
    const pct = sum > 0 ? vals[i] / sum * 100 : 0;
    return `<div class="row wrow${sel ? " sel" : ""}">
      <div class="av" style="${avatarStyle(w.address)}"></div>
      <div class="who"><div class="nm">${esc(w.label || "Wallet")}</div>
        <div class="addr"><span class="mono">${esc(short(w.address))}</span>
          <button class="txt" data-act="copy" data-addr="${esc(w.address)}" aria-label="Copy address of ${esc(w.label || "wallet")}">${ICON.copy}</button></div></div>
      <div class="amt"><div class="usd">${usdTxt}</div><div class="sol">${solTxt}</div></div>
      <div class="share" title="${pct.toFixed(1)}% of your total"><i style="width:${pct}%"></i></div>
      <div class="acts">
        ${S.wallets.length > 1 ? `<button class="txt" data-act="view" data-addr="${esc(w.address)}">${sel ? "Show all wallets" : "Show only this"}</button>` : ""}
        <button class="txt" data-act="rename" data-addr="${esc(w.address)}">Rename</button>
        <a class="txt" href="https://solscan.io/account/${esc(w.address)}" target="_blank" rel="noopener">Explorer</a>
        <button class="txt danger" data-act="remove" data-addr="${esc(w.address)}">Remove</button>
      </div></div>`;
  }).join("");
}
function renderTokens() {
  const el = $("#tokens-body");
  if (!haveTotals() || !S.price) { el.innerHTML = S.wallets.length ? SKEL : '<div class="empty"><p>Holdings appear here once you add a wallet.</p></div>'; return; }
  const t = totals(scopeAddrs()), solUsd = t.sol * S.price.usd, total = solUsd + t.st;
  const share = v => total > 0 ? (v / total * 100).toFixed(1) + "%" : "";
  const rows = [];
  if (t.sol > 0 || !Object.keys(t.tokens).length) rows.push(`<div class="row hrow"><div class="tk sol">SOL</div>
    <div class="who"><div class="nm">Solana</div><div class="addr">${fmtSol(t.sol)} SOL</div></div>
    <div class="amt"><div class="usd">${usd(solUsd)}</div><div class="sol">${share(solUsd)}</div></div></div>`);
  Object.entries(t.tokens).map(([mint, amt]) => ({ mint, amt })).sort((a, b) => b.amt - a.amt).forEach(x => {
    const k = KNOWN[x.mint], priced = k && k[1] != null, sym = k ? k[0] : "Unlisted token";
    const val = priced ? x.amt * k[1] : null;
    rows.push(`<div class="row hrow"><div class="tk">${esc(k ? k[0].slice(0, 4) : "?")}</div>
      <div class="who"><div class="nm"><a href="https://solscan.io/token/${esc(x.mint)}" target="_blank" rel="noopener" style="color:inherit">${esc(sym)}</a></div>
        <div class="addr">${x.amt.toLocaleString("en-US", { maximumFractionDigits: 6 })}${k ? "" : ` <span class="mono">${esc(short(x.mint))}</span>`}</div></div>
      <div class="amt"><div class="usd">${priced ? usd(val) : '<span class="muted">No price yet</span>'}</div><div class="sol">${priced ? share(val) : ""}</div></div></div>`);
  });
  el.innerHTML = rows.join("");
}
function renderActivity() {
  const el = $("#activity-body"), many = scopeAddrs().length > 1;
  if (!S.wallets.length) { el.innerHTML = '<div class="empty"><p>Transactions appear here once you add a wallet.</p></div>'; return; }
  if (!S.activity.length) { el.innerHTML = '<div class="empty"><p>No transactions found yet.</p></div>'; return; }
  el.innerHTML = S.activity.map(s => `<div class="row arow">
    <span class="dot${s.err ? " bad" : ""}" title="${s.err ? "Failed" : "Succeeded"}"></span>
    <div class="who"><a class="mono" href="https://solscan.io/tx/${esc(s.signature)}" target="_blank" rel="noopener">${esc(short(s.signature))}</a>
      ${many ? `<span class="chip">${esc(label(s.wallet))}</span>` : ""}${s.err ? ' <span class="loss">Failed</span>' : ""}</div>
    <div class="muted" title="${s.blockTime ? esc(new Date(s.blockTime * 1000).toLocaleString()) : ""}">${s.blockTime ? ago(s.blockTime) : ""}</div></div>`).join("");
}
function renderLive() { renderPortfolio(); renderSolBalance(); renderPrice(); renderMix(); renderMovers(); renderWallets(); renderTokens(); }
function renderAll() { renderLive(); renderActivity(); }

function renderScope() {
  const sel = $("#scope");
  sel.innerHTML = `<option value="all">All wallets (${S.wallets.length})</option>` +
    S.wallets.map(w => `<option value="${esc(w.address)}">${esc(w.label || short(w.address))}</option>`).join("");
  sel.value = scopeAddrs().length === 1 && S.scope !== "all" ? S.scope : "all";
  sel.disabled = S.wallets.length < 2;
  sel.parentElement.style.display = S.wallets.length ? "" : "none";
}
function renderAuth() {
  const el = $("#auth");
  if (S.user) el.innerHTML = `<span>Signed in as <strong>${esc(S.user.username)}</strong></span><button class="btn quiet" id="signout" type="button">Sign out</button>`;
  else el.innerHTML = `<span>Saved in this browser only</span><button class="btn" id="signin" type="button">Sign in</button>`;
}

/* ---------- live candlestick chart ---------- */
let tf = store.get("tf", "5m"); if (!TF[tf]) tf = "5m";
let mode = store.get("mode", "price");           // "price" | "portfolio" (USD value) | "sol" (SOL balance)
const isPort = () => mode === "portfolio" || mode === "sol";
let chart = null, series = null, area = null, raw = [], last = null;
// Portfolio ranges: days back (ALL = since your first transaction), with the candle size picked to keep about 100 to 300 points.
const RANGES = { "7D": 7, "30D": 30, "90D": 90, "1Y": 365, "ALL": 0 };
let range = store.get("range", "30D"); if (!(range in RANGES)) range = "30D";
let gran = TF[tf], loadedKey = "", reqKey = "";
const rangeMode = () => isPort() && !!S.user && S.wallets.length > 0;
function rangeSpec() {
  let days = RANGES[range];
  if (range === "ALL") {
    const c = getCombined(), f = c && c.points.length ? c.points[0].t : 0;
    days = f ? Math.min(330, Math.max(7, Math.ceil((Date.now() / 1000 - f) / 86400) + 1)) : 330;
  }
  return { days, g: days <= 12 ? 3600 : days <= 75 ? 21600 : 86400 };
}
const candleKey = () => { if (!rangeMode()) return "t:" + TF[tf]; const s = rangeSpec(); return `r:${s.days}:${s.g}`; };
// Before your first transaction the balance was zero, so the portfolio line starts there.
function startT() { const c = getCombined(); return (c && !c.truncated && !c.init.sol && !c.init.st && c.points.length) ? c.points[0].t : 0; }
const visibleRaw = () => { const s = portfolioOn() ? startT() : 0; return s ? raw.filter(c => c.time + gran > s) : raw; };

const portfolioOn = () => isPort() && !!S.user && S.wallets.length > 0 && haveTotals();
function histAt(h, t) {
  const pts = h.points; let lo = 0, hi = pts.length - 1, r = -1;
  while (lo <= hi) { const m = (lo + hi) >> 1; if (pts[m].t <= t) { r = m; lo = m + 1; } else hi = m - 1; }
  return r < 0 ? h.init : pts[r];
}
function getCombined() {
  const addrs = scopeAddrs();
  if (!addrs.length || addrs.some(a => !S.hist[a])) return null;
  const key = addrs.map(a => a + ":" + S.hist[a].count + ":" + S.histTime[a]).join("|");
  if (key === S.combinedKey) return S.combined;
  const hs = addrs.map(a => S.hist[a]);
  const times = [...new Set(hs.flatMap(h => h.points.map(p => p.t)))].sort((a, b) => a - b);
  const sum = (t, pick) => hs.reduce((acc, h) => { const b = pick(h, t); return { sol: acc.sol + b.sol, st: acc.st + b.st }; }, { sol: 0, st: 0 });
  S.combined = {
    init: sum(0, h => h.init),
    points: times.map(t => ({ t, ...sum(t, histAt) })),
    count: hs.reduce((n, h) => n + h.count, 0),
    truncated: hs.some(h => h.truncated)
  };
  S.combinedKey = key;
  return S.combined;
}
const histFailed = () => scopeAddrs().some(a => S.histErr[a]);
const waitingHist = () => portfolioOn() && !getCombined() && !histFailed();

function tr(c) {
  if (!portfolioOn()) return c;
  const isLive = raw.length && c.time === raw[raw.length - 1].time;
  const comb = getCombined();
  const b = (comb && !isLive) ? histAt(comb, c.time + gran - 1) : totals(scopeAddrs());
  if (mode === "sol") return { time: c.time, open: b.sol, high: b.sol, low: b.sol, close: b.sol }; // units of SOL held, whatever the price did
  return { time: c.time, open: c.open * b.sol + b.st, high: c.high * b.sol + b.st, low: c.low * b.sol + b.st, close: c.close * b.sol + b.st };
}

let tfsFor = "";
function renderTfs() {
  const tfs = $("#tfs"), rm = rangeMode(), want = rm ? "range" : "tf";
  if (tfsFor !== want) {
    tfsFor = want; tfs.innerHTML = "";
    tfs.setAttribute("aria-label", rm ? "Time range" : "Candle size");
    (rm ? Object.keys(RANGES) : Object.keys(TF)).forEach(k => {
      const b = document.createElement("button"); b.type = "button"; b.textContent = k;
      b.onclick = () => { if (rm) { range = k; store.set("range", k); } else { tf = k; store.set("tf", k); } renderTfs(); applyMode(); };
      tfs.appendChild(b);
    });
  }
  [...tfs.children].forEach(c => c.className = c.textContent === (rm ? range : tf) ? "on" : "");
}
function initChart() {
  const modes = $("#modes");
  renderTfs();
  [["price", "SOL price"], ["portfolio", "Portfolio in USD"], ["sol", "SOL balance"]].forEach(([k, text]) => {
    const b = document.createElement("button"); b.type = "button"; b.textContent = text; b.dataset.m = k; b.className = k === mode ? "on" : "";
    b.onclick = () => { mode = k; store.set("mode", k); renderTfs(); applyMode(); ensureHistory(); };
    modes.appendChild(b);
  });
  if (!window.LightweightCharts) { $("#chart").innerHTML = '<span class="dn">Chart library failed to load. Reload the page.</span>'; return; }
  const css = getComputedStyle(document.documentElement), v = n => css.getPropertyValue(n).trim();
  chart = LightweightCharts.createChart($("#chart"), {
    autoSize: true,
    layout: { background: { color: v("--panel") }, textColor: v("--muted"), fontFamily: "Geist,system-ui,sans-serif" },
    grid: { vertLines: { color: v("--line") }, horzLines: { color: v("--line") } },
    rightPriceScale: { borderColor: v("--line") },
    timeScale: { borderColor: v("--line"), timeVisible: true, secondsVisible: false },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    localization: { timeFormatter: t => new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) }
  });
  series = chart.addCandlestickSeries({
    upColor: v("--gain"), downColor: v("--loss"), borderVisible: false, wickUpColor: v("--gain"), wickDownColor: v("--loss")
  });
  area = chart.addAreaSeries({ lineWidth: 2, priceLineVisible: true, lastValueVisible: true, crosshairMarkerVisible: true });
  applyChartTheme();
  loadCandles();
}
function plot(c) { if (portfolioOn()) area.update({ time: c.time, value: c.close }); else series.update(c); }

function updateNote() {
  const note = $("#c-note");
  if (!isPort()) { note.textContent = "Price ticks every 10 seconds. Candles from Coinbase."; return; }
  if (!S.user) { note.textContent = "Sign in to chart your portfolio over time. Your history is read once and saved to your account. Showing SOL price for now."; return; }
  if (!S.wallets.length) { note.textContent = "Add a wallet to chart your portfolio. Showing SOL price for now."; return; }
  if (!haveTotals()) { note.textContent = "Loading wallet balances…"; return; }
  if (rangeMode() && candleKey() !== loadedKey && getCombined()) { note.textContent = "Loading prices for this range…"; return; }
  const addrs = scopeAddrs();
  if (histFailed()) { note.textContent = "Could not rebuild history (" + S.histErr[addrs.find(a => S.histErr[a])] + "). Showing today's holdings over time."; return; }
  const c = getCombined();
  if (!c) { note.textContent = S.histProgress || "Rebuilding your balance history from your transactions…"; return; }
  const first = c.points.length ? ` (earliest ${new Date(c.points[0].t * 1000).toLocaleDateString()})` : "";
  if (mode === "sol") { note.textContent = `How much SOL you hold${addrs.length > 1 ? " across " + addrs.length + " wallets" : ""}, rebuilt from ${c.count} transactions${first}${c.truncated ? " (older history cut off)" : ""}. Native and wrapped SOL count; stablecoins, staked SOL and other tokens do not. Price moves do not change this line, only deposits, withdrawals, swaps and fees.`; return; }
  note.textContent = `Your actual SOL, USDC and USDT balances${addrs.length > 1 ? " across " + addrs.length + " wallets" : ""}, rebuilt from ${c.count} transactions${first} and valued at each past SOL price${c.truncated ? " (older history cut off)" : ""}. Wrapped SOL counts as SOL. Staked SOL and other tokens are not included, so swapping into them shows as a drop. Ticks every 10 seconds.`;
}
function applyMode() {
  [...$("#modes").children].forEach(c => c.className = c.dataset.m === mode ? "on" : "");
  $("#c-title").textContent = portfolioOn() ? (mode === "sol" ? (scopeAddrs().length > 1 ? "SOL balance across all wallets" : "SOL balance") : scopeAddrs().length > 1 ? "Portfolio value across all wallets" : "Portfolio value") : "SOL price";
  if (area) [area, series].forEach(x => x.applyOptions({ priceFormat: portfolioOn() && mode === "sol" ? { type: "custom", minMove: 0.0001, formatter: v => v.toLocaleString("en-US", { maximumFractionDigits: v >= 100 ? 2 : 4 }) + " SOL" } : { type: "price", precision: 2, minMove: 0.01 } }));
  renderTfs(); updateNote(); renderPortfolio(); renderSolBalance(); renderMovers();
  if (series && candleKey() !== loadedKey) { // a different range or candle size is needed
    series.setData([]); area.setData([]); loadCandles(); paintChartHeader(); return;
  }
  if (series && raw.length) {
    const rows = waitingHist() ? [] : visibleRaw().map(tr), line = portfolioOn();
    series.setData(line ? [] : rows);
    area.setData(line ? rows.map(r => ({ time: r.time, value: r.close })) : []);
    chart.timeScale().fitContent();
  }
  paintChartHeader();
}

// Coinbase omits buckets with no trades. Fill them with flat candles at the previous close, as TradingView does.
function fillGaps(arr, g) {
  const out = [];
  for (const c of arr) {
    if (out.length) {
      const p = out[out.length - 1];
      for (let t = p.time + g; t < c.time; t += g) out.push({ time: t, open: p.close, high: p.close, low: p.close, close: p.close });
    }
    out.push(c);
  }
  return out;
}
// Coinbase returns at most 300 candles a request, so long ranges are fetched in pages.
async function fetchCandles(g, days) {
  const base = `https://api.exchange.coinbase.com/products/SOL-USD/candles?granularity=${g}`;
  const get = async url => { const r = await fetch(url); if (!r.ok) throw new Error("Coinbase " + r.status); return r.json(); };
  if (!days) return get(base);
  const now = Math.floor(Date.now() / 1000), step = 300 * g, seen = new Map();
  for (let s = Math.floor((now - days * 86400) / g) * g; s < now; s += step) {
    const e = Math.min(now, s + step - g);
    (await get(`${base}&start=${new Date(s * 1000).toISOString()}&end=${new Date(e * 1000).toISOString()}`)).forEach(c => seen.set(c[0], c));
  }
  return [...seen.values()];
}
async function loadCandles() {
  if (!series) return;
  const key = candleKey();
  if (key === reqKey) return;
  reqKey = key;
  const spec = rangeMode() ? rangeSpec() : null, g = spec ? spec.g : TF[tf];
  try {
    const rows = await fetchCandles(g, spec && spec.days);
    if (reqKey !== key) return; // a newer request replaced this one
    raw = fillGaps(rows.map(c => ({ time: c[0], low: c[1], high: c[2], open: c[3], close: c[4] })).sort((a, b) => a.time - b.time), g);
    last = raw[raw.length - 1]; gran = g; loadedKey = key;
    applyMode();
  } catch (e) { if (reqKey === key) reqKey = ""; $("#c-note").textContent = "Could not load candles: " + e.message; }
}
function paintChartHeader() {
  if (!last || !raw.length) return;
  if (waitingHist()) { $("#c-price").textContent = "…"; $("#c-delta").textContent = ""; return; }
  const vr = visibleRaw(), cur = tr(last).close, first = tr(vr[0] || raw[0]).open;
  const sol = portfolioOn() && mode === "sol", fmt = sol ? (n => fmtSol(n) + " SOL") : usd;
  $("#c-price").textContent = fmt(cur);
  const d = cur - first, p = d / first * 100, el = $("#c-delta");
  el.className = "hero-delta " + (d >= 0 ? "gain" : "loss");
  el.textContent = `${d >= 0 ? "Up" : "Down"} ${fmt(Math.abs(d))}${first > 0 ? ` (${Math.abs(p).toFixed(2)}%)` : ""} over this range` + (sol && S.price ? `. Worth ${usd(cur * S.price.usd)} now` : "");
}
async function tick() {
  if (document.hidden) return;
  try {
    const r = await fetch("https://api.exchange.coinbase.com/products/SOL-USD/ticker");
    const p = parseFloat((await r.json()).price);
    if (!isFinite(p)) return;
    S.price = { usd: p, change: S.price ? S.price.change : null, source: "Coinbase live" };
    renderLive(); renderTicker();
    if (series && last) {
      const g = gran, bucket = Math.floor(Date.now() / 1000 / g) * g;
      if (bucket === last.time) { last = { ...last, high: Math.max(last.high, p), low: Math.min(last.low, p), close: p }; raw[raw.length - 1] = last; }
      else {
        for (let t = last.time + g; t < bucket; t += g) { const f = { time: t, open: last.close, high: last.close, low: last.close, close: last.close }; raw.push(f); last = f; if (!waitingHist()) plot(tr(f)); }
        last = { time: bucket, open: last.close, high: Math.max(last.close, p), low: Math.min(last.close, p), close: p }; raw.push(last);
      }
      if (!waitingHist()) plot(tr(last));
      paintChartHeader();
    } else if (!series) $("#c-price").textContent = usd(p);
  } catch { /* keep the last value; the next tick retries */ }
}

/* ---------- balance history (built once on the server, then loaded instantly) ---------- */
async function buildHistory(addr, n, total) {
  const tag = total > 1 ? `wallet ${n} of ${total}, ` : "";
  try {
    for (let i = 0; i < 900; i++) { // waits up to about 30 minutes for a first-time build
      const r = await api("/history?address=" + encodeURIComponent(addr));
      if (r.status === "ready") {
        S.hist[addr] = { init: r.init, points: r.points, count: r.count, truncated: r.truncated };
        S.histTime[addr] = Date.now(); delete S.histErr[addr]; return;
      }
      S.histProgress = r.total ? `Reading your transactions for the first time, ${tag}${r.done} of ${r.total}. This happens once per wallet, then it loads instantly.` : `Starting on your transaction history, ${tag}this happens once per wallet…`;
      if (isPort()) updateNote();
      await sleep(2000);
    }
    throw new Error("timed out");
  } catch (e) { S.histErr[addr] = e.message; }
}
async function ensureHistory() {
  if (S.histBusy || !isPort() || !S.user) return;
  S.histBusy = true;
  try {
    const addrs = scopeAddrs();
    for (let i = 0; i < addrs.length; i++) {
      const a = addrs[i];
      if (S.hist[a] && Date.now() - S.histTime[a] < HIST_STALE_MS) continue;
      await buildHistory(a, i + 1, addrs.length);
      applyMode();
    }
  } finally { S.histBusy = false; }
  if (isPort() && scopeAddrs().some(a => !S.hist[a] && !S.histErr[a])) ensureHistory();
}

/* ---------- Phantom, import, account UI ---------- */
let toastTimer;
function toast(msg) {
  const t = $("#toast"); t.textContent = msg; t.classList.add("show");
  clearTimeout(toastTimer); toastTimer = setTimeout(() => t.classList.remove("show"), 4500);
}
function addSummary(r, what) {
  const parts = [];
  if (r.added) parts.push(`Added ${r.added} ${what}${r.added > 1 && what === "wallet" ? "s" : ""}.`);
  if (r.dup) parts.push(`${r.dup} already in your list.`);
  if (r.over) parts.push(`${r.over} skipped because the limit is ${MAX_WALLETS}.`);
  return parts.join(" ") || "Nothing to add.";
}
async function connectPhantom() {
  const p = window.phantom?.solana || (window.solana?.isPhantom ? window.solana : null);
  if (!p) { toast("Phantom was not found in this browser. Install it from phantom.app, or add an address instead."); return; }
  try {
    const { publicKey } = await p.connect();
    const address = publicKey.toString();
    const r = await addWallets([{ address, label: "Phantom " + short(address) }]);
    toast(r.dup ? "That Phantom account is already in your list. To add another, switch accounts in Phantom and connect again." : addSummary(r, "wallet"));
  } catch (e) { toast("Phantom did not approve the connection."); }
}
function parseImport(text) {
  const found = [], bad = [];
  for (const line of text.split(/\r?\n/)) {
    if (!line.trim()) continue;
    const m = line.match(BASE58_RE);
    if (!m) { bad.push(line.trim().slice(0, 20)); continue; }
    const name = line.replace(m[0], " ").replace(/[,;:\t|]+/g, " ").replace(/\s+/g, " ").trim();
    found.push({ address: m[0], label: name });
  }
  return { found, bad };
}

/* theme */
function effectiveDark() {
  const t = document.documentElement.getAttribute("data-theme");
  return t ? t === "dark" : matchMedia("(prefers-color-scheme: dark)").matches;
}
function applyChartTheme() {
  if (!chart || !series) return;
  const css = getComputedStyle(document.documentElement), v = n => css.getPropertyValue(n).trim();
  chart.applyOptions({
    layout: { background: { color: v("--panel") }, textColor: v("--muted") },
    grid: { vertLines: { color: v("--line") }, horzLines: { color: v("--line") } },
    rightPriceScale: { borderColor: v("--line") }, timeScale: { borderColor: v("--line") }
  });
  series.applyOptions({ upColor: v("--gain"), downColor: v("--loss"), wickUpColor: v("--gain"), wickDownColor: v("--loss") });
  const acc = v("--accent"), rgba = a => { const n = parseInt(acc.slice(1), 16); return `rgba(${n >> 16},${(n >> 8) & 255},${n & 255},${a})`; };
  if (area && /^#[0-9a-f]{6}$/i.test(acc)) area.applyOptions({ lineColor: acc, topColor: rgba(0.28), bottomColor: rgba(0) });
}
function applyTheme(t) {
  const root = document.documentElement;
  if (t) root.setAttribute("data-theme", t); else root.removeAttribute("data-theme");
  $("#theme").innerHTML = effectiveDark() ? ICON.sun : ICON.moon;
  applyChartTheme();
}

function wireUi() {
  $("#theme").addEventListener("click", () => { const next = effectiveDark() ? "light" : "dark"; store.set("theme", next); applyTheme(next); });
  matchMedia("(prefers-color-scheme: dark)").addEventListener?.("change", () => applyTheme(store.get("theme", "")));
  document.addEventListener("click", e => { const c = e.target.closest("[data-close]"); if (c) c.closest("dialog").close(); });

  const open = (id, focus) => { $("#" + id).showModal(); if (focus) $(focus).focus(); };
  $("#add-open").addEventListener("click", () => { $("#add-err").textContent = ""; open("adddlg", "#add-addr"); });
  $("#import-open").addEventListener("click", () => { $("#import-err").textContent = ""; open("importdlg", "#bulk-text"); });
  $("#phantom").addEventListener("click", connectPhantom);

  $("#add-form").addEventListener("submit", async e => {
    e.preventDefault();
    const address = $("#add-addr").value.trim();
    if (!new RegExp("^" + BASE58_RE.source + "$").test(address)) { $("#add-err").textContent = "That does not look like a Solana address. Check it and paste it again."; return; }
    const r = await addWallets([{ address, label: $("#add-label").value.trim() }]);
    $("#adddlg").close(); $("#add-addr").value = ""; $("#add-label").value = "";
    toast(r.dup ? "That wallet is already in your list." : addSummary(r, "wallet"));
  });
  $("#import-form").addEventListener("submit", async e => {
    e.preventDefault();
    const { found, bad } = parseImport($("#bulk-text").value);
    if (!found.length) { $("#import-err").textContent = "No Solana addresses found. Put one address on each line."; return; }
    const r = await addWallets(found);
    $("#importdlg").close(); if (r.added || r.dup) $("#bulk-text").value = "";
    toast(addSummary(r, "wallet") + (bad.length ? ` ${bad.length} line${bad.length > 1 ? "s" : ""} had no address.` : ""));
  });

  $("#w-wallets").addEventListener("click", async e => {
    const b = e.target.closest("button[data-act]"); if (!b) return;
    const addr = b.dataset.addr, act = b.dataset.act;
    if (act === "phantom") connectPhantom();
    if (act === "add") $("#add-open").click();
    if (act === "import") $("#import-open").click();
    if (act === "view") { S.scope = S.scope === addr ? "all" : addr; scopeChanged(); }
    if (act === "copy") { try { await navigator.clipboard.writeText(addr); toast("Address copied."); } catch { toast("Could not copy. Select the address and copy it manually."); } }
    if (act === "remove" && confirm("Remove " + label(addr) + " from your list?")) await removeWallet(addr);
    if (act === "rename") {
      const v = prompt("Name for this wallet:", S.wallets.find(w => w.address === addr)?.label || "");
      if (v !== null) { S.wallets.find(w => w.address === addr).label = v.trim().slice(0, 40); await saveWallets(); renderScope(); renderWallets(); }
    }
  });
  $("#scope").addEventListener("change", e => { S.scope = e.target.value; scopeChanged(); });

  $("#auth").addEventListener("click", async e => {
    if (e.target.id === "signin") { $("#au-msg").textContent = ""; $("#authdlg").showModal(); $("#au-user").focus(); }
    if (e.target.id === "signout") {
      try { await api("/logout", "POST", {}); } catch { }
      S.user = null; S.wallets = []; S.data = {}; S.hist = {}; S.histErr = {}; S.activity = [];
      renderAuth(); walletsChanged(); toast("Signed out.");
    }
  });
  const authSubmit = async kind => {
    const username = $("#au-user").value, password = $("#au-pass").value, msg = $("#au-msg");
    msg.textContent = "";
    try {
      const guest = S.wallets.slice();
      const r = await api("/" + kind, "POST", { username, password });
      S.user = { username: r.username };
      const server = (await api("/wallets")).wallets;
      const merged = server.slice();
      for (const g of guest) if (!merged.some(m => m.address === g.address) && merged.length < MAX_WALLETS) merged.push(g);
      S.wallets = merged;
      if (merged.length !== server.length) await saveWallets();
      store.del("wallets");
      $("#au-pass").value = ""; $("#authdlg").close();
      renderAuth(); walletsChanged();
      toast(kind === "register" ? "Account created. Your wallet list is saved." : "Signed in. Your wallet list is loaded.");
    } catch (e) { msg.textContent = e.message; }
  };
  $("#au-login").addEventListener("click", () => authSubmit("login"));
  $("#au-register").addEventListener("click", () => authSubmit("register"));
  $("#authform").addEventListener("submit", e => { e.preventDefault(); authSubmit("login"); });
}
function scopeChanged() {
  store.set("scope", S.scope); S.activity = [];
  renderScope(); renderAll(); applyMode(); loadActivity(); ensureHistory();
}

/* ---------- markets, ticker, news, sections ---------- */
const fmtBig = n => n >= 1e12 ? "$" + (n / 1e12).toFixed(2) + "T" : n >= 1e9 ? "$" + (n / 1e9).toFixed(1) + "B" : "$" + (n / 1e6).toFixed(0) + "M";
const fmtPrice = n => n >= 1000 ? "$" + n.toLocaleString("en-US", { maximumFractionDigits: 0 }) : n >= 1 ? "$" + n.toFixed(2) : "$" + Number(n.toPrecision(3));
const sgn = n => (n >= 0 ? "+" : "-") + Math.abs(n).toFixed(2) + "%";
const chgCls = n => n >= 0 ? "gain" : "loss";
const fngColor = v => v < 25 ? "var(--loss)" : v < 45 ? "#e0914b" : v < 56 ? "var(--muted)" : v < 75 ? "#8fcf6a" : "var(--gain)";
S.market = null; S.news = null; S.newsSource = "All";

async function loadMarket() {
  try { S.market = await api("/market"); S.marketErr = ""; }
  catch (e) { S.marketErr = e.message; }
  renderTicker(); renderMarkets();
}
async function loadNews() {
  try { S.news = await api("/news"); S.newsErr = ""; }
  catch (e) { S.newsErr = e.message; }
  renderNews();
}
function coin(sym) { return S.market?.coins.find(c => c.symbol === sym); }

function renderDom() {
  const el = $("#dstrip"), d = S.market && S.market.dominance;
  if (!d) { el.innerHTML = ""; return; }
  const pill = c => `<span class="${chgCls(c)}">${sgn(c)}</span>`;
  const px = (n, o) => `<span class="di"><span class="k2">${n}</span><b>${fmtPrice(o.price)}</b>${pill(o.change)}</span>`;
  const cap = (n, o) => `<span class="di"><span class="k2">${n}</span><b>${fmtBig(o.cap)}</b>${pill(o.change)}</span>`;
  el.innerHTML = px("BTC", d.btc) + px("ETH", d.eth) + cap("Total 2", d.total2) + cap("Total 3", d.total3) + cap("Others", d.others);
}
function renderTicker() {
  renderDom();
  const el = $("#ticker"), m = S.market;
  if (!m) { el.innerHTML = `<div class="tk-row"><span class="muted">${S.marketErr ? "Market data unavailable right now." : "Loading market data…"}</span></div>`; return; }
  const g = m.global, pill = c => `<span class="${chgCls(c)}">${sgn(c)}</span>`;
  const px = sym => { const c = coin(sym); return c ? `<span><span class="k2">${sym}</span><b>${fmtPrice(sym === "SOL" && S.price ? S.price.usd : c.price)}</b> ${pill(c.change)}</span>` : ""; };
  el.innerHTML = `<div class="tk-row">
    <span><span class="k2">Market cap</span><b>${fmtBig(g.marketCap)}</b> ${pill(g.change24h)}</span>
    <span><span class="k2">BTC dominance</span><b>${g.btcDom.toFixed(1)}%</b></span>
    ${m.fng ? `<span><span class="k2">Fear and greed</span><b style="color:${fngColor(m.fng.value)}">${m.fng.value} ${esc(m.fng.label)}</b></span>` : ""}
    ${px("BTC")}${px("ETH")}${px("SOL")}</div>`;
}

function renderMarkets() {
  const m = S.market, strip = $("#m-strip"), heat = $("#m-heat");
  if (!m) {
    const msg = S.marketErr ? `<div class="sub loss">Could not load market data. It will retry in a minute.</div>` : SKEL;
    strip.innerHTML = `<div>${msg}</div><div></div><div></div>`; heat.innerHTML = ""; $("#m-gain").innerHTML = ""; $("#m-lose").innerHTML = ""; return;
  }
  const g = m.global, coins = m.coins, up = coins.filter(c => c.change >= 0).length;
  const alt = Math.max(0, 100 - g.btcDom - g.ethDom), dom = (name, v) => `<div class="dom"><span>${name}</span><div class="bar"><i style="width:${v}%"></i></div><span class="muted">${v.toFixed(1)}%</span></div>`;
  const f = m.fng;
  strip.innerHTML = `
    <div><div class="k">Fear and greed</div>${f ? `<div class="fig" style="color:${fngColor(f.value)}">${f.value}</div>
      <div class="gauge" role="img" aria-label="Fear and greed ${f.value} out of 100"><i style="left:${f.value}%"></i></div>
      <div class="sub" style="margin-top:0">${esc(f.label)}${f.prev != null ? `, was ${f.prev} yesterday` : ""}</div>` : '<div class="sub">Not available right now.</div>'}</div>
    <div><div class="k">Share of total market cap</div>${dom("BTC", g.btcDom)}${dom("ETH", g.ethDom)}${dom("Others", alt)}
      <div class="sub">Total ${fmtBig(g.marketCap)}, <span class="${chgCls(g.change24h)}">${sgn(g.change24h)}</span> in 24 hours</div></div>
    <div><div class="k">Breadth, top ${coins.length} coins</div><div class="fig">${Math.round(up / coins.length * 100)}%</div>
      <div class="mix" role="img" aria-label="${up} up, ${coins.length - up} down"><i style="width:${up / coins.length * 100}%;background:var(--gain)"></i><i style="width:${(coins.length - up) / coins.length * 100}%;background:var(--loss)"></i></div>
      <div class="sub" style="margin-top:0"><span class="gain">${up} up</span>, <span class="loss">${coins.length - up} down</span> in 24 hours</div></div>`;
  $("#m-sub").textContent = `Sized by market cap, colored by 24 hour change. Updated ${new Date(m.updated).toLocaleTimeString()}.`;
  heat.innerHTML = coins.map((c, i) => {
    const pct = Math.min(62, 9 + Math.abs(c.change) * 9), cls = i < 2 ? "t4" : i < 10 ? "t2" : "";
    return `<div class="tile ${cls}" style="background:color-mix(in srgb,var(${c.change >= 0 ? "--gain" : "--loss"}) ${pct}%,var(--panel))" title="${esc(c.name)}, ${fmtPrice(c.price)}, market cap ${fmtBig(c.cap)}">
      <b>${esc(c.symbol)}</b><div><span class="pct">${sgn(c.change)}</span>${i < 10 ? `<br><small>${fmtPrice(c.price)}</small>` : ""}</div></div>`;
  }).join("");
  const sorted = coins.slice().sort((a, b) => b.change - a.change);
  const row = c => `<div class="row hrow mv"><div class="who"><div class="nm">${esc(c.symbol)}</div><div class="addr">${esc(c.name)}</div></div>
    <div class="amt"><div class="usd">${fmtPrice(c.price)}</div><div class="sol ${chgCls(c.change)}">${sgn(c.change)}</div></div></div>`;
  $("#m-gain").innerHTML = sorted.slice(0, 5).map(row).join("");
  $("#m-lose").innerHTML = sorted.slice(-5).reverse().map(row).join("");
}

function renderNews() {
  const el = $("#news-body"), f = $("#news-filter");
  if (!S.news) { el.innerHTML = S.newsErr ? `<div class="empty"><p class="loss">${esc(S.newsErr)} Try again in a few minutes.</p></div>` : SKEL; return; }
  const sources = ["All", ...new Set(S.news.items.map(i => i.source))];
  if (f.children.length !== sources.length) {
    f.innerHTML = sources.map(n => `<button type="button" data-src="${esc(n)}">${esc(n)}</button>`).join("");
  }
  [...f.children].forEach(b => b.className = b.dataset.src === S.newsSource ? "on" : "");
  const items = S.news.items.filter(i => S.newsSource === "All" || i.source === S.newsSource);
  el.innerHTML = items.map(i => `<div class="nrow"><a class="title" href="${esc(i.link)}" target="_blank" rel="noopener noreferrer">${esc(i.title)}</a>
    <span class="meta">${esc(i.source)}${i.time ? ", " + ago(i.time) : ""}</span></div>`).join("") || '<div class="empty"><p>No headlines from this source right now.</p></div>';
}

/* sections, switched by the address hash */
const VIEWS = ["portfolio", "markets", "news"];
function route() {
  const v = VIEWS.includes(location.hash.slice(1)) ? location.hash.slice(1) : "portfolio";
  VIEWS.forEach(n => {
    $("#view-" + n).hidden = n !== v;
    const a = $("#nav-" + n); if (n === v) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
  if (v === "news" && (!S.news || Date.now() - (S.newsAt || 0) > 300000)) { S.newsAt = Date.now(); loadNews(); }
  if (v === "portfolio" && chart) chart.timeScale().fitContent();
}

/* ---------- boot ---------- */
async function init() {
  wireUi(); initChart(); applyTheme(store.get("theme", "")); tick(); setInterval(tick, TICK_MS);
  try { S.user = await api("/me"); } catch { S.user = null; }
  try { await loadWallets(); } catch (e) { setStatus("Could not load your wallet list: " + e.message, true); }
  renderAuth(); renderScope(); renderAll(); applyMode(); start();
  $("#news-filter").addEventListener("click", e => { const b = e.target.closest("button[data-src]"); if (b) { S.newsSource = b.dataset.src; renderNews(); } });
  addEventListener("hashchange", route); route();
  loadMarket(); setInterval(loadMarket, 60000);
}
init();
