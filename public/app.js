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
const REFRESH_MS = 60000, TICK_MS = 10000, MAX_WALLETS = 25;
const MAX_SIGS = 2000, HIST_DAYS = 330, HIST_STALE_MS = 600000;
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
    else setStatus(`${addrs.length} wallet${addrs.length > 1 ? "s" : ""} · updated ${new Date().toLocaleTimeString()} · refreshes every ${REFRESH_MS / 1000}s`);
  } finally { refreshing = false; }
}
function start() { clearInterval(refreshTimer); refresh(); refreshTimer = setInterval(refresh, REFRESH_MS); }

/* ---------- widgets ---------- */
function renderPortfolio() {
  const el = $("#w-portfolio .body");
  if (!S.wallets.length) { el.className = "body loading"; el.textContent = "Add a wallet to see your balance."; return; }
  if (!haveTotals() || !S.price) { el.className = "body loading"; el.textContent = "Loading…"; return; }
  const t = totals(scopeAddrs());
  el.className = "body";
  el.innerHTML = `<div class="big">${usd(t.sol * S.price.usd + t.st)}</div>
    <div class="sub">${t.sol.toLocaleString("en-US", { maximumFractionDigits: 4 })} SOL = ${usd(t.sol * S.price.usd)}</div>
    ${t.st ? `<div class="sub">${usd(t.st)} in stablecoins</div>` : ""}
    ${t.failed ? `<div class="sub dn">${t.failed} wallet(s) not loaded yet</div>` : ""}`;
}
function renderPrice() {
  const el = $("#w-price .body"), p = S.price;
  if (!p) { el.className = "body loading"; el.textContent = "Loading…"; return; }
  const ch = p.change == null ? "" : `<span class="${p.change >= 0 ? "up" : "dn"}">${p.change >= 0 ? "▲" : "▼"} ${Math.abs(p.change).toFixed(2)}% (24h)</span>`;
  el.className = "body";
  el.innerHTML = `<div class="big">${usd(p.usd)}</div><div class="sub">${ch} <span class="muted">via ${esc(p.source)}</span></div>`;
}
function renderWallets() {
  const el = $("#w-wallets .body");
  if (!S.wallets.length) { el.className = "body loading"; el.textContent = "No wallets yet. Connect Phantom or paste an address above."; return; }
  const rows = S.wallets.map(w => {
    const d = S.data[w.address];
    let sol = "…", val = "…";
    if (d && d.error) { sol = '<span class="dn">error</span>'; val = ""; }
    else if (d && S.price) {
      const t = totals([w.address]);
      sol = d.sol.toLocaleString("en-US", { maximumFractionDigits: 4 });
      val = usd(t.sol * S.price.usd + t.st);
    }
    const sel = S.scope === w.address ? "sel" : "";
    return `<tr class="${sel}"><td>${esc(w.label || "Wallet")}<br><a class="mono muted" href="https://solscan.io/account/${esc(w.address)}" target="_blank" rel="noopener">${esc(short(w.address))}</a></td>
      <td class="r">${sol}</td><td class="r">${val}</td>
      <td class="r"><button class="link" data-act="view" data-addr="${esc(w.address)}">View</button>
      <button class="link" data-act="rename" data-addr="${esc(w.address)}">Rename</button>
      <button class="link warn" data-act="remove" data-addr="${esc(w.address)}">Remove</button></td></tr>`;
  }).join("");
  el.className = "body";
  el.innerHTML = `<div class="scroll"><table><tr><th>Wallet</th><th class="r">SOL</th><th class="r">Value (USD)</th><th></th></tr>${rows}</table></div>`;
}
function renderTokens() {
  const el = $("#w-tokens .body");
  if (!haveTotals()) { el.className = "body loading"; el.textContent = S.wallets.length ? "Loading…" : "Add a wallet to see tokens."; return; }
  const t = totals(scopeAddrs());
  const list = Object.entries(t.tokens).map(([mint, amt]) => ({ mint, amt })).sort((a, b) => b.amt - a.amt);
  el.className = "body";
  if (!list.length) { el.innerHTML = '<span class="muted">No token balances found.</span>'; return; }
  const rows = list.map(x => {
    const k = KNOWN[x.mint], sym = k ? k[0] : short(x.mint), val = k && k[1] != null ? usd(x.amt * k[1]) : "—";
    return `<tr><td><a href="https://solscan.io/token/${esc(x.mint)}" target="_blank" rel="noopener">${esc(sym)}</a></td>
      <td class="r">${x.amt.toLocaleString("en-US", { maximumFractionDigits: 6 })}</td><td class="r">${val}</td></tr>`;
  }).join("");
  el.innerHTML = `<div class="scroll"><table><tr><th>Token</th><th class="r">Amount</th><th class="r">USD</th></tr>${rows}</table></div>`;
}
function renderActivity() {
  const el = $("#w-activity .body"), many = scopeAddrs().length > 1;
  if (!S.wallets.length) { el.className = "body loading"; el.textContent = "Add a wallet to see activity."; return; }
  el.className = "body";
  if (!S.activity.length) { el.innerHTML = '<span class="muted">No transactions found yet.</span>'; return; }
  const rows = S.activity.map(s => `<tr>
    <td class="mono"><a href="https://solscan.io/tx/${esc(s.signature)}" target="_blank" rel="noopener">${esc(short(s.signature))}</a></td>
    ${many ? `<td>${esc(label(s.wallet))}</td>` : ""}
    <td>${s.err ? '<span class="dn">Failed</span>' : '<span class="up">Success</span>'}</td>
    <td class="r">${s.blockTime ? new Date(s.blockTime * 1000).toLocaleString() : "—"}</td></tr>`).join("");
  el.innerHTML = `<div class="scroll"><table><tr><th>Signature</th>${many ? "<th>Wallet</th>" : ""}<th>Status</th><th class="r">Time</th></tr>${rows}</table></div>`;
}
function renderAll() { renderPortfolio(); renderPrice(); renderWallets(); renderTokens(); renderActivity(); }

function renderScope() {
  const sel = $("#scope");
  sel.innerHTML = `<option value="all">All wallets (${S.wallets.length})</option>` +
    S.wallets.map(w => `<option value="${esc(w.address)}">${esc(w.label || short(w.address))}</option>`).join("");
  sel.value = scopeAddrs().length === 1 && S.scope !== "all" ? S.scope : "all";
  sel.disabled = S.wallets.length < 2;
}
function renderAuth() {
  const el = $("#auth");
  if (S.user) el.innerHTML = `<span>Signed in as <strong>${esc(S.user.username)}</strong></span><button class="ghost" id="signout">Sign out</button>`;
  else el.innerHTML = `<span>Guest: list saved in this browser only</span><button id="signin">Sign in or create account</button>`;
}

/* ---------- live candlestick chart ---------- */
let tf = store.get("tf", "5m"); if (!TF[tf]) tf = "5m";
let mode = store.get("mode", "price");           // "price" | "portfolio"
let chart = null, series = null, raw = [], last = null;

const portfolioOn = () => mode === "portfolio" && S.wallets.length > 0 && haveTotals();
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
  const b = (comb && !isLive) ? histAt(comb, c.time + TF[tf] - 1) : totals(scopeAddrs());
  return { time: c.time, open: c.open * b.sol + b.st, high: c.high * b.sol + b.st, low: c.low * b.sol + b.st, close: c.close * b.sol + b.st };
}

function initChart() {
  const tfs = $("#tfs"), modes = $("#modes");
  Object.keys(TF).forEach(k => {
    const b = document.createElement("button"); b.type = "button"; b.textContent = k; b.className = k === tf ? "on" : "";
    b.onclick = () => { tf = k; store.set("tf", k); [...tfs.children].forEach(c => c.className = c.textContent === k ? "on" : ""); loadCandles(); };
    tfs.appendChild(b);
  });
  [["price", "SOL price"], ["portfolio", "My portfolio"]].forEach(([k, text]) => {
    const b = document.createElement("button"); b.type = "button"; b.textContent = text; b.dataset.m = k; b.className = k === mode ? "on" : "";
    b.onclick = () => { mode = k; store.set("mode", k); applyMode(); ensureHistory(); };
    modes.appendChild(b);
  });
  if (!window.LightweightCharts) { $("#chart").innerHTML = '<span class="dn">Chart library failed to load. Reload the page.</span>'; return; }
  const css = getComputedStyle(document.documentElement), v = n => css.getPropertyValue(n).trim();
  chart = LightweightCharts.createChart($("#chart"), {
    autoSize: true,
    layout: { background: { color: v("--panel") }, textColor: v("--muted"), fontFamily: "ui-monospace,Menlo,Consolas,monospace" },
    grid: { vertLines: { color: v("--line") }, horzLines: { color: v("--line") } },
    rightPriceScale: { borderColor: v("--line") },
    timeScale: { borderColor: v("--line"), timeVisible: true, secondsVisible: false },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    localization: { timeFormatter: t => new Date(t * 1000).toLocaleString([], { month: "short", day: "numeric", hour: "2-digit", minute: "2-digit" }) }
  });
  series = chart.addCandlestickSeries({
    upColor: v("--accent"), downColor: v("--down"), borderVisible: false, wickUpColor: v("--accent"), wickDownColor: v("--down")
  });
  loadCandles();
}

function updateNote() {
  const note = $("#c-note");
  if (mode !== "portfolio") { note.textContent = "Price ticks every 10 seconds. Candles from Coinbase."; return; }
  if (!S.wallets.length) { note.textContent = "Add a wallet to chart your portfolio. Showing SOL price for now."; return; }
  if (!haveTotals()) { note.textContent = "Loading wallet balances…"; return; }
  const addrs = scopeAddrs();
  if (histFailed()) { note.textContent = "Could not rebuild history (" + S.histErr[addrs.find(a => S.histErr[a])] + "). Showing today's holdings over time."; return; }
  const c = getCombined();
  if (!c) { note.textContent = S.histProgress || "Rebuilding your balance history from your transactions…"; return; }
  const first = c.points.length ? ` (earliest ${new Date(c.points[0].t * 1000).toLocaleDateString()})` : "";
  note.textContent = `Your actual SOL, USDC and USDT balances${addrs.length > 1 ? " across " + addrs.length + " wallets" : ""}, rebuilt from ${c.count} transactions${first} and valued at each past SOL price${c.truncated ? " (older history cut off)" : ""}. Staked SOL and other tokens are not included. Ticks every 10 seconds.`;
}
function applyMode() {
  [...$("#modes").children].forEach(c => c.className = c.dataset.m === mode ? "on" : "");
  $("#c-title").textContent = portfolioOn() ? (scopeAddrs().length > 1 ? "Portfolio value · all wallets · USD" : "Portfolio value · USD") + " · live" : "SOL / USD · live";
  updateNote();
  if (series && raw.length) { series.setData(waitingHist() ? [] : raw.map(tr)); chart.timeScale().fitContent(); }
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
async function loadCandles() {
  if (!series) return;
  try {
    const r = await fetch(`https://api.exchange.coinbase.com/products/SOL-USD/candles?granularity=${TF[tf]}`);
    if (!r.ok) throw new Error("Coinbase " + r.status);
    const rows = await r.json();
    raw = fillGaps(rows.map(c => ({ time: c[0], low: c[1], high: c[2], open: c[3], close: c[4] })).sort((a, b) => a.time - b.time), TF[tf]);
    last = raw[raw.length - 1];
    applyMode();
  } catch (e) { $("#c-note").textContent = "Could not load candles: " + e.message; }
}
function paintChartHeader() {
  if (!last || !raw.length) return;
  if (waitingHist()) { $("#c-price").textContent = "…"; $("#c-delta").textContent = ""; return; }
  const cur = tr(last).close, first = tr(raw[0]).open;
  $("#c-price").textContent = usd(cur);
  const d = cur - first, p = d / first * 100, el = $("#c-delta");
  el.className = "sub " + (d >= 0 ? "up" : "dn");
  el.textContent = `${d >= 0 ? "▲" : "▼"} ${usd(Math.abs(d))} (${Math.abs(p).toFixed(2)}%) over this range`;
}
async function tick() {
  if (document.hidden) return;
  try {
    const r = await fetch("https://api.exchange.coinbase.com/products/SOL-USD/ticker");
    const p = parseFloat((await r.json()).price);
    if (!isFinite(p)) return;
    S.price = { usd: p, change: S.price ? S.price.change : null, source: "Coinbase live" };
    renderPortfolio(); renderPrice(); renderWallets();
    if (series && last) {
      const g = TF[tf], bucket = Math.floor(Date.now() / 1000 / g) * g;
      if (bucket === last.time) { last = { ...last, high: Math.max(last.high, p), low: Math.min(last.low, p), close: p }; raw[raw.length - 1] = last; }
      else {
        for (let t = last.time + g; t < bucket; t += g) { const f = { time: t, open: last.close, high: last.close, low: last.close, close: last.close }; raw.push(f); last = f; if (!waitingHist()) series.update(tr(f)); }
        last = { time: bucket, open: last.close, high: Math.max(last.close, p), low: Math.min(last.close, p), close: p }; raw.push(last);
      }
      if (!waitingHist()) series.update(tr(last));
      paintChartHeader();
    } else if (!series) $("#c-price").textContent = usd(p);
  } catch { /* keep the last value; the next tick retries */ }
}

/* ---------- balance history from transactions ---------- */
const loadCache = a => { try { return JSON.parse(localStorage.getItem("hist:" + a) || "{}"); } catch { return {}; } };
const saveCache = (a, c) => { try { localStorage.setItem("hist:" + a, JSON.stringify(c)); } catch { } };

async function fetchTx(sig, addr) {
  const tx = await rpcRetry("getTransaction", [sig, { encoding: "jsonParsed", maxSupportedTransactionVersion: 0, commitment: "confirmed" }]);
  if (!tx || !tx.meta) return null;
  const keys = tx.transaction.message.accountKeys.map(k => k.pubkey || k);
  const i = keys.indexOf(addr); if (i < 0) return null;
  const sum = list => {
    const o = {};
    for (const b of list || []) if (b.owner === addr && KNOWN[b.mint] && KNOWN[b.mint][1] != null) o[b.mint] = (o[b.mint] || 0) + (b.uiTokenAmount.uiAmount || 0);
    return o;
  };
  const pre = sum(tx.meta.preTokenBalances), post = sum(tx.meta.postTokenBalances);
  for (const m in pre) if (!(m in post)) post[m] = 0;
  return { t: tx.blockTime, sl: tx.slot, so: tx.meta.preBalances[i] / 1e9, sp: tx.meta.postBalances[i] / 1e9, tq: pre, tp: post };
}
async function buildHistory(addr, n, total) {
  const cache = loadCache(addr), cutoff = Date.now() / 1000 - HIST_DAYS * 86400;
  const tag = total > 1 ? `wallet ${n} of ${total}: ` : "";
  try {
    const sigs = []; let before, done = false;
    while (!done && sigs.length < MAX_SIGS) {
      const page = await rpcRetry("getSignaturesForAddress", [addr, { limit: 1000, ...(before ? { before } : {}) }]);
      for (const s of page) { sigs.push(s); if (s.blockTime && s.blockTime < cutoff) { done = true; break; } }
      if (page.length < 1000) done = true; else before = page[page.length - 1].signature;
    }
    const todo = sigs.filter(s => !(s.signature in cache));
    let k = 0;
    await pool(todo, 3, async s => {
      try { cache[s.signature] = (await fetchTx(s.signature, addr)) || 0; } catch { /* retried next time */ }
      k++;
      if (k % 5 === 0) { S.histProgress = `Rebuilding your balance history, ${tag}${k} of ${todo.length} transactions…`; if (mode === "portfolio") updateNote(); }
    });
    saveCache(addr, cache);
    const evs = sigs.map(s => cache[s.signature]).filter(e => e && e.t).sort((a, b) => a.sl - b.sl);
    if (!evs.length) { S.hist[addr] = { init: { sol: 0, st: 0 }, points: [], count: 0, truncated: false }; }
    else {
      const val = tok => Object.entries(tok).reduce((t, [m, a]) => t + a * KNOWN[m][1], 0);
      const tokState = { ...evs[0].tq };
      const init = { sol: evs[0].so, st: val(tokState) };
      const points = evs.map(e => { Object.assign(tokState, e.tp); return { t: e.t, sol: e.sp, st: val(tokState) }; });
      S.hist[addr] = { init, points, count: evs.length, truncated: sigs.length >= MAX_SIGS };
    }
    S.histTime[addr] = Date.now(); delete S.histErr[addr];
  } catch (e) { S.histErr[addr] = e.message; }
}
async function ensureHistory() {
  if (S.histBusy || mode !== "portfolio") return;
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
  if (mode === "portfolio" && scopeAddrs().some(a => !S.hist[a] && !S.histErr[a])) ensureHistory();
}

/* ---------- Phantom, import, account UI ---------- */
function note(msg, err) { $("#add-hint").textContent = msg; $("#add-hint").style.color = err ? "var(--down)" : ""; }
function reportAdd(r, what) {
  const parts = [];
  if (r.added) parts.push(`Added ${r.added} ${what}.`);
  if (r.dup) parts.push(`${r.dup} already in your list.`);
  if (r.over) parts.push(`${r.over} skipped (limit is ${MAX_WALLETS}).`);
  note(parts.join(" ") || "Nothing to add.", !r.added && !r.dup);
}
async function connectPhantom() {
  const p = window.phantom?.solana || (window.solana?.isPhantom ? window.solana : null);
  if (!p) { note("Phantom was not found in this browser. Install it from phantom.app, or paste an address instead.", true); return; }
  try {
    const { publicKey } = await p.connect();
    const address = publicKey.toString();
    reportAdd(await addWallets([{ address, label: "Phantom " + short(address) }]), "wallet");
  } catch (e) { note("Phantom connection was not approved.", true); }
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

function wireUi() {
  $("#add-form").addEventListener("submit", async e => {
    e.preventDefault();
    const address = $("#add-addr").value.trim();
    if (!new RegExp("^" + BASE58_RE.source + "$").test(address)) { note("That does not look like a Solana address.", true); return; }
    reportAdd(await addWallets([{ address, label: $("#add-label").value.trim() }]), "wallet");
    $("#add-addr").value = ""; $("#add-label").value = "";
  });
  $("#phantom").addEventListener("click", connectPhantom);
  $("#bulk-go").addEventListener("click", async () => {
    const { found, bad } = parseImport($("#bulk-text").value);
    const r = await addWallets(found); reportAdd(r, "wallets");
    if (bad.length) note($("#add-hint").textContent + ` ${bad.length} line(s) had no address.`, !r.added);
    if (r.added) $("#bulk-text").value = "";
  });
  $("#w-wallets").addEventListener("click", async e => {
    const b = e.target.closest("button[data-act]"); if (!b) return;
    const addr = b.dataset.addr, act = b.dataset.act;
    if (act === "view") { S.scope = S.scope === addr ? "all" : addr; scopeChanged(); }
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
      renderAuth(); walletsChanged();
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
      setStatus(kind === "register" ? "Account created. Your wallet list is saved." : "Signed in. Your wallet list is loaded.");
    } catch (e) { msg.textContent = e.message; }
  };
  $("#au-login").addEventListener("click", () => authSubmit("login"));
  $("#au-register").addEventListener("click", () => authSubmit("register"));
  $("#au-cancel").addEventListener("click", () => $("#authdlg").close());
  $("#authform").addEventListener("submit", e => { e.preventDefault(); authSubmit("login"); });
}
function scopeChanged() {
  store.set("scope", S.scope); S.activity = [];
  renderScope(); renderAll(); applyMode(); loadActivity(); ensureHistory();
}

/* ---------- boot ---------- */
async function init() {
  wireUi(); initChart(); tick(); setInterval(tick, TICK_MS);
  try { S.user = await api("/me"); } catch { S.user = null; }
  try { await loadWallets(); } catch (e) { setStatus("Could not load your wallet list: " + e.message, true); }
  renderAuth(); renderScope(); renderAll(); applyMode(); start();
}
init();
