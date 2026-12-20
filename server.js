"use strict";
const express = require("express");
const crypto = require("crypto");
const path = require("path");
const { promisify } = require("util");
const { Pool } = require("pg");
const { mountAdmin, initAdminDb } = require("./launchpad/admin");

const scrypt = promisify(crypto.scrypt);
const BASE58 = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const USERNAME = /^[a-z0-9_]{3,24}$/;
const MAX_WALLETS = 25;
const SESSION_DAYS = 30;
// The RPC proxy only forwards read calls the dashboard needs, so it cannot be used as an open relay.
const ALLOWED_RPC = new Set(["getBalance", "getTokenAccountsByOwner", "getSignaturesForAddress", "getTransaction"]);

/* ---------- small helpers ---------- */
function makeLimiter() {
  const buckets = new Map();
  setInterval(() => {
    const now = Date.now();
    for (const [k, v] of buckets) if (v.reset < now) buckets.delete(k);
  }, 60_000).unref();
  // returns true when the call is allowed
  return (key, max, windowMs) => {
    const now = Date.now();
    let b = buckets.get(key);
    if (!b || b.reset < now) { b = { count: 0, reset: now + windowMs }; buckets.set(key, b); }
    b.count++;
    return b.count <= max;
  };
}

async function hashPassword(pw) {
  const salt = crypto.randomBytes(16);
  const key = await scrypt(pw, salt, 64);
  return `scrypt$${salt.toString("hex")}$${key.toString("hex")}`;
}
async function checkPassword(pw, stored) {
  const [alg, saltHex, keyHex] = String(stored).split("$");
  if (alg !== "scrypt") return false;
  const expected = Buffer.from(keyHex, "hex");
  const key = await scrypt(pw, Buffer.from(saltHex, "hex"), expected.length);
  return crypto.timingSafeEqual(key, expected);
}



/* ---------- balance history: each transaction is fetched once and kept in Postgres ---------- */
const WSOL = "So11111111111111111111111111111111111111112";
const STABLE = new Set(["EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v", "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB"]); // USDC, USDT, counted at $1
const HIST_DAYS = 330, MAX_SIGS = 2000;
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function extractTx(tx, addr) {
  if (!tx || !tx.meta) return null;
  const msg = tx.transaction && tx.transaction.message;
  if (!msg || !Array.isArray(msg.accountKeys)) throw new Error("unrecognised transaction format");
  const keys = msg.accountKeys.map((k) => k.pubkey || k);
  const la = tx.meta.loadedAddresses; // address-table accounts, when the RPC lists them separately
  if (la && keys.length < tx.meta.preBalances.length) keys.push(...(la.writable || []), ...(la.readonly || []));
  const i = keys.indexOf(addr); if (i < 0) return null;
  const sum = (list) => {
    const o = {};
    for (const b of list || []) if (b.owner === addr && (b.mint === WSOL || STABLE.has(b.mint))) o[b.mint] = (o[b.mint] || 0) + (b.uiTokenAmount.uiAmount || 0);
    return o;
  };
  const pre = sum(tx.meta.preTokenBalances), post = sum(tx.meta.postTokenBalances);
  for (const m in pre) if (!(m in post)) post[m] = 0;
  return { t: tx.blockTime, sl: tx.slot, so: tx.meta.preBalances[i] / 1e9, sp: tx.meta.postBalances[i] / 1e9, tq: pre, tp: post };
}
// Replays transactions oldest to newest into balance points: native SOL plus wrapped SOL, and stablecoins in USD.
function replay(events, truncated) {
  const evs = events.filter((e) => e && e.t).sort((a, b) => a.sl - b.sl);
  if (!evs.length) return { init: { sol: 0, st: 0 }, points: [], count: 0, truncated: false };
  const stables = (tok) => Object.entries(tok).reduce((t, [m, a]) => (m === WSOL ? t : t + a), 0);
  const tok = { ...evs[0].tq };
  const init = { sol: evs[0].so + (tok[WSOL] || 0), st: stables(tok) };
  const points = evs.map((e) => { Object.assign(tok, e.tp); return { t: e.t, sol: e.sp + (tok[WSOL] || 0), st: stables(tok) }; });
  return { init, points, count: evs.length, truncated };
}

/* ---------- market data and news (fetched once, cached, shared by all visitors) ---------- */
function cached(ttlMs, fn) {
  let value = null, at = 0, inflight = null;
  return async () => {
    if (value && Date.now() - at < ttlMs) return value;
    if (inflight) return inflight;
    inflight = (async () => {
      try { value = await fn(); at = Date.now(); return value; }
      catch (e) { if (value) return value; throw e; } // serve stale data if the source is down
      finally { inflight = null; }
    })();
    return inflight;
  };
}
async function getJson(url, headers = {}) {
  const r = await fetch(url, { headers: { Accept: "application/json", "User-Agent": "my-bag", ...headers }, signal: AbortSignal.timeout(10_000) });
  if (!r.ok) throw new Error(`${new URL(url).host} ${r.status}`);
  return r.json();
}
// Pegged or wrapped coins make a dull heatmap, so they are left out.
const SKIP = new Set(["usdt", "usdc", "dai", "usde", "fdusd", "tusd", "usds", "pyusd", "usdd", "usdg", "usd1", "busd", "frax", "susde",
  "steth", "wsteth", "weth", "wbtc", "weeth", "cbbtc", "wbeth", "usdt0", "bsc-usd", "buidl", "usdtb", "susds", "rlusd", "usdf", "xaut", "paxg"]);

function makeMarket(cgKey) {
  const cg = cgKey ? { "x-cg-demo-api-key": cgKey } : {};
  return cached(60_000, async () => {
    const [g, list, fng] = await Promise.all([
      getJson("https://api.coingecko.com/api/v3/global", cg),
      getJson("https://api.coingecko.com/api/v3/coins/markets?vs_currency=usd&order=market_cap_desc&per_page=60&page=1&price_change_percentage=24h", cg),
      getJson("https://api.alternative.me/fng/?limit=2").catch(() => null),
    ]);
    const d = g.data, f = fng && fng.data;
    // TOTAL2 (market without BTC), TOTAL3 (without BTC and ETH), OTHERS (without the top 10), with 24h changes
    const dominance = (() => {
      try {
        const cap = (c) => c.market_cap, prev = (c) => c.market_cap - (c.market_cap_change_24h || 0);
        const chg = (c) => c.price_change_percentage_24h_in_currency ?? c.price_change_percentage_24h ?? 0;
        const btc = list.find((c) => c.id === "bitcoin"), eth = list.find((c) => c.id === "ethereum");
        const total = d.total_market_cap.usd, totalPrev = total / (1 + (d.market_cap_change_percentage_24h_usd || 0) / 100);
        const piece = (v, p) => ({ cap: v, change: p > 0 ? (v / p - 1) * 100 : 0 });
        const top10 = list.slice(0, 10), sum = (arr, fn) => arr.reduce((a, c) => a + fn(c), 0);
        return {
          btc: { price: btc.current_price, change: chg(btc) }, eth: { price: eth.current_price, change: chg(eth) },
          total2: piece(total - cap(btc), totalPrev - prev(btc)),
          total3: piece(total - cap(btc) - cap(eth), totalPrev - prev(btc) - prev(eth)),
          others: piece(total - sum(top10, cap), totalPrev - sum(top10, prev)),
        };
      } catch { return null; }
    })();
    return {
      dominance,
      global: {
        marketCap: d.total_market_cap.usd, change24h: d.market_cap_change_percentage_24h_usd,
        btcDom: d.market_cap_percentage.btc, ethDom: d.market_cap_percentage.eth, coins: d.active_cryptocurrencies,
      },
      coins: list.filter((c) => !SKIP.has(String(c.symbol).toLowerCase())).slice(0, 40).map((c) => ({
        id: c.id, symbol: String(c.symbol).toUpperCase(), name: c.name, price: c.current_price, cap: c.market_cap,
        change: c.price_change_percentage_24h_in_currency ?? c.price_change_percentage_24h ?? 0,
      })),
      fng: f && f[0] ? { value: Number(f[0].value), label: f[0].value_classification, prev: f[1] ? Number(f[1].value) : null } : null,
      updated: new Date().toISOString(),
    };
  });
}

const FEEDS = [
  ["CoinDesk", "https://www.coindesk.com/arc/outboundfeeds/rss/"],
  ["Cointelegraph", "https://cointelegraph.com/rss"],
  ["Decrypt", "https://decrypt.co/feed"],
];
const decodeEntities = (t) => t.replace(/&#(\d+);/g, (_, n) => String.fromCodePoint(+n)).replace(/&#x([0-9a-f]+);/gi, (_, n) => String.fromCodePoint(parseInt(n, 16)))
  .replace(/&quot;/g, '"').replace(/&apos;/g, "'").replace(/&lt;/g, "<").replace(/&gt;/g, ">").replace(/&amp;/g, "&");
const cleanText = (t) => decodeEntities(String(t).replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1")).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
// Headlines and links only. Article text is never copied.
function parseRss(xml, source) {
  const out = [];
  for (const block of String(xml).match(/<item[\s>][\s\S]*?<\/item>/gi) || []) {
    const get = (tag) => { const m = block.match(new RegExp(`<${tag}[^>]*>([\\s\\S]*?)</${tag}>`, "i")); return m ? cleanText(m[1]) : ""; };
    const title = get("title"), link = get("link"), time = Date.parse(get("pubDate") || get("dc:date")) / 1000;
    if (title && /^https?:\/\//i.test(link)) out.push({ title: title.slice(0, 220), link, source, time: Number.isFinite(time) ? time : 0 });
  }
  return out;
}
function makeNews() {
  return cached(300_000, async () => {
    const res = await Promise.allSettled(FEEDS.map(async ([name, url]) => {
      const r = await fetch(url, { headers: { "User-Agent": "my-bag" }, signal: AbortSignal.timeout(10_000) });
      if (!r.ok) throw new Error(name + " " + r.status);
      return parseRss(await r.text(), name);
    }));
    const seen = new Set(), items = [];
    for (const r of res) if (r.status === "fulfilled") for (const it of r.value) {
      const k = it.title.toLowerCase(); if (!seen.has(k)) { seen.add(k); items.push(it); }
    }
    if (!items.length) throw new Error("No news feeds reachable");
    items.sort((a, b) => b.time - a.time);
    return { items: items.slice(0, 45), updated: new Date().toISOString() };
  });
}

function createApp({ pool, secret, rpcUrl, getMarket = makeMarket(process.env.COINGECKO_API_KEY), getNews = makeNews() }) {
  const app = express();
  const limit = makeLimiter();
  const isProd = process.env.NODE_ENV === "production";
  app.set("trust proxy", 1); // Railway terminates TLS in front of the app
  app.disable("x-powered-by");

  /* ----- sessions: signed, httpOnly cookie ----- */
  const sign = (data) => crypto.createHmac("sha256", secret).update(data).digest("base64url");
  const makeToken = (uid) => {
    const body = `${uid}.${Date.now() + SESSION_DAYS * 864e5}`;
    return `${body}.${sign(body)}`;
  };
  const readToken = (tok) => {
    const parts = String(tok || "").split(".");
    if (parts.length !== 3) return null;
    const body = `${parts[0]}.${parts[1]}`;
    const a = Buffer.from(sign(body)), b = Buffer.from(parts[2]);
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    if (Number(parts[1]) < Date.now()) return null;
    return Number(parts[0]);
  };
  const cookies = (req) => Object.fromEntries(String(req.headers.cookie || "").split(";").map((c) => {
    const i = c.indexOf("="); return i < 0 ? ["", ""] : [c.slice(0, i).trim(), decodeURIComponent(c.slice(i + 1).trim())];
  }));
  const setSession = (res, uid) => res.cookie("sid", makeToken(uid), {
    httpOnly: true, sameSite: "lax", secure: isProd, maxAge: SESSION_DAYS * 864e5, path: "/",
  });

  /* ----- middleware ----- */
  app.use((req, res, next) => {
    res.setHeader("X-Content-Type-Options", "nosniff");
    res.setHeader("Referrer-Policy", "no-referrer");
    res.setHeader("Content-Security-Policy",
      "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data:; " +
      "connect-src 'self' https://api.coingecko.com https://api.coinbase.com https://api.exchange.coinbase.com; " +
      "frame-ancestors 'none'; base-uri 'none'; form-action 'self'");
    next();
  });
  // Admin launcher: its own token check and body limits, so it sits before the general parser.
  mountAdmin(app, { pool, express, wrap: (fn) => (req, res, next) => fn(req, res).catch((e) => { console.error(e); res.status(500).json({ error: "Server error." }); }), limit, mainnetRpcUrl: rpcUrl });
  app.use("/api", express.json({ limit: "100kb" }));
  app.use("/api", (req, res, next) => {
    // Cookies are SameSite=Lax; also require JSON on writes so a cross-site form post cannot change anything.
    if (req.method !== "GET" && !req.is("application/json")) return res.status(415).json({ error: "JSON required." });
    next();
  });
  const requireUser = async (req, res, next) => {
    const uid = readToken(cookies(req).sid);
    if (!uid) return res.status(401).json({ error: "Not signed in." });
    const r = await pool.query("SELECT id, username FROM users WHERE id=$1", [uid]);
    if (!r.rows[0]) return res.status(401).json({ error: "Not signed in." });
    req.user = r.rows[0];
    next();
  };
  const wrap = (fn) => (req, res) => fn(req, res).catch((e) => {
    console.error(e);
    res.status(500).json({ error: "Server error." });
  });

  /* ----- accounts ----- */
  const readCreds = (req) => {
    const username = String(req.body?.username || "").trim().toLowerCase();
    const password = String(req.body?.password || "");
    return { username, password };
  };

  app.post("/api/register", wrap(async (req, res) => {
    if (!limit("reg:" + req.ip, 10, 3600_000)) return res.status(429).json({ error: "Too many sign-ups from this network. Try later." });
    const { username, password } = readCreds(req);
    if (!USERNAME.test(username)) return res.status(400).json({ error: "Username: 3 to 24 letters, numbers or underscores." });
    if (password.length < 4 || password.length > 128) return res.status(400).json({ error: "Password must be 4 to 128 characters." });
    try {
      const r = await pool.query("INSERT INTO users(username, pw_hash) VALUES($1,$2) RETURNING id", [username, await hashPassword(password)]);
      setSession(res, r.rows[0].id);
      res.json({ username });
    } catch (e) {
      if (e.code === "23505") return res.status(409).json({ error: "That username is taken." });
      throw e;
    }
  }));

  app.post("/api/login", wrap(async (req, res) => {
    const { username, password } = readCreds(req);
    if (!limit("ip:" + req.ip, 40, 900_000) || !limit("user:" + username, 10, 900_000))
      return res.status(429).json({ error: "Too many attempts. Wait 15 minutes and try again." });
    const r = await pool.query("SELECT id, pw_hash FROM users WHERE username=$1", [username]);
    // Always run a hash so response time does not reveal whether the username exists.
    const ok = r.rows[0] ? await checkPassword(password, r.rows[0].pw_hash) : (await hashPassword(password), false);
    if (!ok) return res.status(401).json({ error: "Wrong username or password." });
    setSession(res, r.rows[0].id);
    res.json({ username });
  }));

  app.post("/api/logout", (req, res) => { res.clearCookie("sid", { path: "/" }); res.json({ ok: true }); });

  app.get("/api/me", requireUser, (req, res) => res.json({ username: req.user.username }));

  /* ----- saved wallets ----- */
  const listWallets = async (uid) => (await pool.query(
    "SELECT address, label FROM wallets WHERE user_id=$1 ORDER BY position, address", [uid])).rows;

  app.get("/api/wallets", requireUser, wrap(async (req, res) => res.json({ wallets: await listWallets(req.user.id) })));

  app.put("/api/wallets", requireUser, wrap(async (req, res) => {
    const input = Array.isArray(req.body?.wallets) ? req.body.wallets : null;
    if (!input) return res.status(400).json({ error: "wallets must be a list." });
    const seen = new Set(), clean = [];
    for (const w of input) {
      const address = String(w?.address || "").trim();
      if (!BASE58.test(address)) return res.status(400).json({ error: `Not a Solana address: ${address.slice(0, 12)}` });
      if (seen.has(address)) continue;
      seen.add(address);
      clean.push({ address, label: String(w?.label || "").trim().slice(0, 40) });
    }
    if (clean.length > MAX_WALLETS) return res.status(400).json({ error: `At most ${MAX_WALLETS} wallets.` });
    const client = await pool.connect();
    try {
      await client.query("BEGIN");
      await client.query("DELETE FROM wallets WHERE user_id=$1", [req.user.id]);
      for (let i = 0; i < clean.length; i++)
        await client.query("INSERT INTO wallets(user_id, address, label, position) VALUES($1,$2,$3,$4)", [req.user.id, clean[i].address, clean[i].label, i]);
      await client.query("COMMIT");
    } catch (e) { await client.query("ROLLBACK"); throw e; } finally { client.release(); }
    res.json({ wallets: await listWallets(req.user.id) });
  }));

  /* ----- Solana RPC proxy (keeps a paid RPC key off the browser) ----- */
  app.post("/api/rpc", wrap(async (req, res) => {
    if (!limit("rpc:" + req.ip, 900, 60_000)) return res.status(429).json({ error: { message: "RPC 429 rate limit" } });
    const { method, params } = req.body || {};
    if (!ALLOWED_RPC.has(method) || !Array.isArray(params)) return res.status(400).json({ error: { message: "Method not allowed." } });
    const up = await fetch(rpcUrl, {
      method: "POST", headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
      signal: AbortSignal.timeout(20_000),
    }).catch(() => null);
    if (!up) return res.status(502).json({ error: { message: "RPC upstream unreachable" } });
    if (!up.ok) return res.status(up.status).json({ error: { message: `RPC upstream ${up.status}` } });
    res.json(await up.json());
  }));

  /* ----- balance history ----- */
  const RPC_BATCH = Number(process.env.RPC_BATCH) || 10, RPC_CONC = Number(process.env.RPC_CONCURRENCY) || 3;
  const jobs = new Map(); let active = 0, batchOk = true;
  let txVersion = 1; // Solana keeps adding transaction versions; the RPC tells us the highest one it needs
  const txOpts = () => ({ encoding: "jsonParsed", maxSupportedTransactionVersion: txVersion, commitment: "confirmed" });
  const versionHint = (msg) => { const m = /maxSupportedTransactionVersion"?:\s*(\d+)/.exec(String(msg)); return m ? Math.min(255, Number(m[1])) : null; };
  // getTransaction that adopts a newer version number if the RPC asks for one, and falls back to 0 for old servers.
  async function getTx(sig) {
    for (let i = 0; i < 3; i++) {
      try { return await rpcCall("getTransaction", [sig, txOpts()]); }
      catch (e) {
        const hint = versionHint(e.message);
        if (hint != null && hint > txVersion) { txVersion = hint; continue; }
        if (/invalid param|maxSupportedTransactionVersion/i.test(e.message) && txVersion > 0 && hint == null) { txVersion = 0; continue; }
        throw e;
      }
    }
    throw new Error("transaction version not supported");
  }
  async function rpcRaw(body) {
    for (let i = 0; ; i++) {
      const r = await fetch(rpcUrl, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(30_000) });
      if (r.status === 429 && i < 6) { await sleep(1500 * (i + 1)); continue; }
      if (!r.ok) throw new Error("RPC " + r.status);
      return r.json();
    }
  }
  async function rpcCall(method, params) {
    const j = await rpcRaw({ jsonrpc: "2.0", id: 1, method, params });
    if (j.error) throw new Error(j.error.message);
    return j.result;
  }
  // Fetches several transactions in one request when the RPC provider allows it, otherwise one by one.
  async function txBatch(sigs, job) {
    if (batchOk && sigs.length > 1) {
      try {
        const j = await rpcRaw(sigs.map((sg, i) => ({ jsonrpc: "2.0", id: i, method: "getTransaction", params: [sg, txOpts()] })));
        if (Array.isArray(j) && j.length === sigs.length && j.every((x) => !x.error)) { const by = new Map(j.map((x) => [x.id, x.result])); return sigs.map((_, i) => by.get(i)); }
        if (!Array.isArray(j)) batchOk = false;
      } catch (e) { batchOk = false; }
    }
    // One at a time: firing a whole batch at once trips the rate limit on free RPC endpoints. undefined = failed.
    const out = [];
    for (const sg of sigs) {
      try { out.push(await getTx(sg)); }
      catch (e) { job.lastErr = e.message; out.push(undefined); }
    }
    return out;
  }
  async function runJob(addr, job) {
    active++;
    try {
      const cutoff = Date.now() / 1000 - HIST_DAYS * 86400, sigs = []; let before, done = false;
      while (!done && sigs.length < MAX_SIGS) {
        const page = await rpcCall("getSignaturesForAddress", [addr, { limit: 1000, ...(before ? { before } : {}) }]);
        for (const x of page) { sigs.push(x); if (x.blockTime && x.blockTime < cutoff) { done = true; break; } }
        if (page.length < 1000) done = true; else before = page[page.length - 1].signature;
      }
      job.truncated = sigs.length >= MAX_SIGS;
      const have = new Set((await pool.query("SELECT signature FROM tx_cache WHERE address=$1", [addr])).rows.map((r) => r.signature));
      const todo = sigs.filter((x) => !have.has(x.signature)); job.total = todo.length; job.done = 0; job.stored = 0;
      const stored = new Set();
      const save = async (x, tx) => {
        await pool.query("INSERT INTO tx_cache(address, signature, slot, data) VALUES($1,$2,$3,$4) ON CONFLICT DO NOTHING",
          [addr, x.signature, (tx && tx.slot) || x.slot || 0, JSON.stringify(extractTx(tx, addr))]);
        stored.add(x.signature); job.stored++;
      };
      let idx = 0;
      const worker = async () => {
        while (idx < todo.length) {
          const chunk = todo.slice(idx, idx + RPC_BATCH); idx += RPC_BATCH;
          const txs = await txBatch(chunk.map((x) => x.signature), job);
          for (let k = 0; k < chunk.length; k++) if (txs[k] !== undefined) await save(chunk[k], txs[k]);
          job.done += chunk.length;
        }
      };
      await Promise.all(Array.from({ length: RPC_CONC }, worker));
      // Second pass for anything that failed (usually a rate limit), slower and one request at a time.
      const missing = todo.filter((x) => !stored.has(x.signature));
      if (missing.length) {
        await sleep(3000);
        for (const x of missing) { const [tx] = await txBatch([x.signature], job); if (tx !== undefined) await save(x, tx); }
      }
      // A wallet counts as complete only once (almost) every transaction is stored. Until then the page keeps waiting,
      // so it never draws a chart from a partial history.
      const failed = todo.length - job.stored;
      if (failed <= Math.max(2, Math.floor(todo.length * 0.01))) { job.error = null; await pool.query("INSERT INTO hist_state(address) VALUES($1) ON CONFLICT DO NOTHING", [addr]); }
      else job.error = `${failed} of ${todo.length} transactions could not be read${job.lastErr ? ", last error: " + job.lastErr : ""}`;
    } catch (e) { job.error = e.message; console.error("history", addr.slice(0, 6), e.message); }
    finally { active--; job.running = false; job.finished = Date.now(); }
  }
  // Signed-in users only, and only for wallets saved in their own list, so strangers cannot spend RPC credits.
  app.get("/api/history", requireUser, wrap(async (req, res) => {
    const addr = String(req.query.address || "");
    if (!BASE58.test(addr)) return res.status(400).json({ error: "Not a Solana address." });
    const owned = await pool.query("SELECT 1 FROM wallets WHERE user_id=$1 AND address=$2", [req.user.id, addr]);
    if (!owned.rows[0]) return res.status(403).json({ error: "Add this wallet to your saved list first." });
    if (!limit("hist:" + req.ip, 120, 60_000)) return res.status(429).json({ error: "Too many requests." });
    let job = jobs.get(addr);
    if (!job || (!job.running && Date.now() - job.finished > 120_000)) {
      if (!job && !limit("histnew:" + req.ip, 20, 3_600_000)) return res.status(429).json({ error: "Too many new wallets from this network. Try later." });
      if (active >= 2) return res.json({ status: "building", done: 0, total: 0 }); // wait for a free slot
      job = { running: true, done: 0, total: 0, finished: 0, error: null, truncated: false };
      jobs.set(addr, job); runJob(addr, job);
    }
    const complete = (await pool.query("SELECT 1 FROM hist_state WHERE address=$1", [addr])).rows.length > 0;
    if (!complete) {
      if (job.running) return res.json({ status: "building", done: job.done, total: job.total });
      return res.status(502).json({ error: "Could not read all of this wallet's transactions yet (" + (job.error || "unknown error") + "). It will retry." });
    }
    const rows = (await pool.query("SELECT slot, data FROM tx_cache WHERE address=$1", [addr])).rows;
    const events = rows.map((r) => { const d = JSON.parse(r.data); return d ? { ...d, sl: Number(r.slot) || d.sl } : null; });
    res.json({ status: "ready", refreshing: job.running, ...replay(events, !!job.truncated) });
  }));

  /* ----- market overview and news (cached server side) ----- */
  const feed = (fn, name) => wrap(async (req, res) => {
    if (!limit(name + ":" + req.ip, 120, 60_000)) return res.status(429).json({ error: "Too many requests." });
    try { res.json(await fn()); } catch (e) { console.error(name, e.message); res.status(502).json({ error: "Could not load " + name + " right now." }); }
  });
  app.get("/api/market", feed(getMarket, "market"));
  app.get("/api/news", feed(getNews, "news"));

  app.get("/health", (req, res) => res.json({ ok: true }));
  app.use(express.static(path.join(__dirname, "public")));
  return app;
}

async function initDb(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS users(
    id SERIAL PRIMARY KEY,
    username TEXT NOT NULL UNIQUE,
    pw_hash TEXT NOT NULL,
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS wallets(
    user_id INTEGER NOT NULL REFERENCES users(id) ON DELETE CASCADE,
    address TEXT NOT NULL,
    label TEXT NOT NULL DEFAULT '',
    position INTEGER NOT NULL DEFAULT 0,
    PRIMARY KEY(user_id, address))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS tx_cache(
    address TEXT NOT NULL,
    signature TEXT NOT NULL,
    slot BIGINT NOT NULL DEFAULT 0,
    data TEXT NOT NULL,
    PRIMARY KEY(address, signature))`);
  await pool.query(`CREATE TABLE IF NOT EXISTS hist_state(
    address TEXT PRIMARY KEY,
    completed_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await initAdminDb(pool);
}

if (require.main === module) {
  const { DATABASE_URL, SESSION_SECRET, SOLANA_RPC_URL, PORT = 3000 } = process.env;
  if (!DATABASE_URL) { console.error("Missing DATABASE_URL. Add a Postgres database in Railway and reference its DATABASE_URL."); process.exit(1); }
  if (!SESSION_SECRET || SESSION_SECRET.length < 32) { console.error("Missing SESSION_SECRET (use a random string of 32+ characters)."); process.exit(1); }
  const rpcUrl = SOLANA_RPC_URL || "https://api.mainnet-beta.solana.com";
  if (!SOLANA_RPC_URL) console.warn("SOLANA_RPC_URL not set: using the public Solana RPC, which is rate limited.");
  const needsSsl = process.env.PGSSL === "true" || /proxy\.rlwy\.net/.test(DATABASE_URL);
  const pool = new Pool({ connectionString: DATABASE_URL, ssl: needsSsl ? { rejectUnauthorized: false } : undefined });
  initDb(pool).then(() => {
    createApp({ pool, secret: SESSION_SECRET, rpcUrl }).listen(PORT, () => console.log("Listening on " + PORT));
  }).catch((e) => { console.error("Database setup failed:", e.message); process.exit(1); });
}

module.exports = { createApp, initDb, parseRss, makeMarket };
