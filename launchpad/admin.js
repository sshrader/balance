"use strict";
// Admin-only coin launcher (Raydium LaunchLab), adapted from TrumpPad.
// The server never holds a key and never signs: the admin's own wallet signs in the browser. The server only
//   - checks ADMIN_TOKEN,
//   - hosts each coin's image and metadata (in Postgres),
//   - relays the browser's RPC calls to the private RPC, and
//   - reads each launch back from the chain before listing it.
const crypto = require("crypto");
const path = require("path");
const fs = require("fs");
const chain = require("./chain");

const B58_RE = /^[1-9A-HJ-NP-Za-km-z]{32,44}$/;
const SIG_RE = /^[1-9A-HJ-NP-Za-km-z]{60,100}$/;
// Raydium's own platform config. Used unless PLATFORM_ID names a platform of your own.
const RAYDIUM_PLATFORM = { mainnet: "4Bu96XjU84XjPDSpveTVf6LYGCkfW5FK7SNkREWcEfV4", devnet: "2Jx4KTDrVSdWNazuGpcA8n3ZLTRGGBDxAWhuKe2Xcj2a" };
const RPC_METHODS = new Set(["getLatestBlockhash", "getBlockHeight", "getAccountInfo", "getMultipleAccounts", "getBalance", "getSlot",
  "simulateTransaction", "sendTransaction", "getSignatureStatuses", "getTransaction", "getGenesisHash", "getFeeForMessage",
  "getMinimumBalanceForRentExemption", "getRecentPrioritizationFees", "getTokenAccountBalance", "getTokenAccountsByOwner", "getEpochInfo", "getVersion"]);
const ADMIN_CSP = "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline'; img-src 'self' data: blob:; " +
  "connect-src 'self' https://*.raydium.io https://api.devnet.solana.com; frame-ancestors 'none'; base-uri 'none'; form-action 'self'";

const text = (v, max) => (typeof v === "string" ? v.trim().slice(0, max) : "");
const cluster = () => (process.env.CLUSTER === "mainnet" ? "mainnet" : "devnet"); // devnet unless asked, so a missing setting can never spend real SOL
const platformId = () => { const p = String(process.env.PLATFORM_ID || "").trim(); return B58_RE.test(p) ? p : RAYDIUM_PLATFORM[cluster()]; };
const maxBuy = () => (cluster() === "mainnet" ? 10 : 5);
const devnetRpc = () => { const u = String(process.env.DEVNET_RPC_URL || "").trim(); return /^https?:\/\//.test(u) ? u : "https://api.devnet.solana.com"; };
const rpcFor = (c, mainnetUrl) => (c === "devnet" ? devnetRpc() : mainnetUrl);
const publicRpc = (c) => (c === "devnet" ? "https://api.devnet.solana.com" : "https://api.mainnet-beta.solana.com");

function cleanTwitter(v) {
  const t = text(v, 120);
  if (!t) return "";
  const host = "^(?:https?:\\/\\/)?(?:www\\.|mobile\\.)?(?:x|twitter)\\.com\\/";
  let m = new RegExp(host + "@?([A-Za-z0-9_]{1,15})\\/?(?:[?#].*)?$", "i").exec(t);
  if (m) return "https://x.com/" + m[1];
  m = new RegExp(host + "([A-Za-z0-9_]{1,15})\\/status\\/(\\d{1,25})\\/?(?:[?#].*)?$", "i").exec(t);
  if (m) return "https://x.com/" + m[1] + "/status/" + m[2];
  m = new RegExp(host + "i\\/communities\\/(\\d{1,25})\\/?(?:[?#].*)?$", "i").exec(t);
  if (m) return "https://x.com/i/communities/" + m[1];
  return /^@?[A-Za-z0-9_]{1,15}$/.test(t) ? "https://x.com/" + t.replace(/^@/, "") : null;
}
function cleanWebsite(v) {
  const t = text(v, 120);
  if (!t) return "";
  let u;
  try { u = new URL(/^https?:\/\//i.test(t) ? t : "https://" + t); } catch { return null; }
  if (u.protocol !== "https:" || u.username || u.password || !u.hostname.includes(".") || /\s/.test(t)) return null;
  return u.href.length <= 150 ? u.href : null;
}

async function initAdminDb(pool) {
  await pool.query(`CREATE TABLE IF NOT EXISTS launch_meta(
    id TEXT PRIMARY KEY, name TEXT NOT NULL, symbol TEXT NOT NULL, description TEXT NOT NULL DEFAULT '',
    twitter TEXT NOT NULL DEFAULT '', website TEXT NOT NULL DEFAULT '', base TEXT NOT NULL, image TEXT NOT NULL, -- PNG, base64
    created_at TIMESTAMPTZ NOT NULL DEFAULT now())`);
  await pool.query(`CREATE TABLE IF NOT EXISTS launches(
    id SERIAL PRIMARY KEY, cluster TEXT NOT NULL, mint TEXT NOT NULL, signature TEXT NOT NULL, wallet TEXT NOT NULL,
    name TEXT NOT NULL, symbol TEXT NOT NULL, meta_id TEXT, created_at TIMESTAMPTZ NOT NULL DEFAULT now(),
    UNIQUE(cluster, mint))`);
}

// Reads a launch transaction from the chain: asks the configured node, then the public one, so one lagging node cannot block a listing.
async function readTx(c, sig, mainnetUrl) {
  const urls = [rpcFor(c, mainnetUrl)];
  if (!urls.includes(publicRpc(c))) urls.push(publicRpc(c));
  const retryMs = Number(process.env.LAUNCH_RETRY_MS) || 1500;
  let tx = null, why = "";
  const until = Date.now() + 30000;
  for (let i = 0; i < 8 && !tx && Date.now() < until; i++) {
    for (const u of urls) {
      try {
        const r = await fetch(u, { method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(12000),
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getTransaction", params: [sig, { encoding: "json", commitment: "confirmed", maxSupportedTransactionVersion: 0 }] }) });
        const j = await r.json();
        if (j.error) why = String(j.error.message || "error").slice(0, 100);
        else if (!j.result) why = "no record of this transaction yet";
        else { tx = j.result; break; }
      } catch (e) { why = "the node did not answer"; }
    }
    if (!tx) await new Promise((ok) => setTimeout(ok, retryMs));
  }
  if (tx && tx.meta && tx.meta.err) return { error: "That transaction failed on " + c + ", so there is nothing to list." };
  if (!tx) return { error: "Could not find that launch on " + c + " (" + why + "). If it just went through, try again in a few seconds." };
  const msg = tx.transaction && tx.transaction.message;
  let keys = ((msg && msg.accountKeys) || []).slice();
  if (tx.meta && tx.meta.loadedAddresses) keys = keys.concat(tx.meta.loadedAddresses.writable || [], tx.meta.loadedAddresses.readonly || []);
  const signers = keys.slice(0, (msg && msg.header && msg.header.numRequiredSignatures) || 1);
  return { msg, keys, signers };
}
// True when the transaction is a LaunchLab launch of this coin: the coin signed it, and it touches the LaunchLab pool for it.
async function verifyLaunch(c, sig, mint, mainnetUrl) {
  const t = await readTx(c, sig, mainnetUrl);
  if (t.error) return t;
  const { msg, keys, signers } = t, program = chain.PROGRAMS[c];
  const data = (msg.instructions || []).filter((ix) => keys[ix.programIdIndex] === program).map((ix) => { try { return chain.b58decode(ix.data); } catch { return Buffer.alloc(0); } });
  if (signers.includes(mint) && keys.includes(program) && keys.includes(chain.poolFor(mint, program))) return { wallet: signers[0], keys, data };
  return { error: "That transaction is not a LaunchLab launch for this coin." };
}

function mountAdmin(app, { pool, express, wrap, limit, mainnetRpcUrl }) {
  const fails = new Map(); // wrong-token tries per client, an hour at a time
  function auth(req, res, next) {
    const token = String(process.env.ADMIN_TOKEN || "").trim();
    if (!token) return res.status(503).json({ error: "Launch tools are off. Set ADMIN_TOKEN on the server." });
    const now = Date.now();
    let f = fails.get(req.ip);
    if (!f || f.reset < now) { f = { n: 0, reset: now + 3600_000 }; fails.set(req.ip, f); }
    if (f.n >= 20) return res.status(429).json({ error: "Too many wrong tries. Wait an hour." });
    const h = String(req.headers.authorization || "");
    const given = h.startsWith("Bearer ") ? h.slice(7).trim() : "";
    const ok = crypto.timingSafeEqual(crypto.createHash("sha256").update(given).digest(), crypto.createHash("sha256").update(token).digest());
    if (!ok) { f.n++; return res.status(401).json({ error: "Wrong token." }); }
    next();
  }
  const baseUrl = (req) => (process.env.PUBLIC_URL ? process.env.PUBLIC_URL.replace(/\/+$/, "") : req.protocol + "://" + req.get("host"));
  const send = (res, name, type, headers) => { // the launcher page and its code. They hold no secrets: everything they do needs the token.
    res.set({ "Content-Security-Policy": ADMIN_CSP, "Cache-Control": "no-store", "X-Robots-Tag": "noindex", "X-Frame-Options": "DENY", ...headers });
    res.type(type); res.send(fs.readFileSync(name));
  };

  /* ----- the page ----- */
  app.get("/admin", (req, res) => send(res, path.join(__dirname, "..", "admin", "admin.html"), "html"));
  app.get("/admin/admin.js", (req, res) => send(res, path.join(__dirname, "..", "admin", "admin.js"), "js"));
  app.get("/admin/launch.js", (req, res) => {
    const f = path.join(__dirname, "..", "dist", "launch.js");
    if (!fs.existsSync(f)) return res.status(404).type("text").send("The launcher code is not built. Run npm run build.");
    send(res, f, "js");
  });

  /* ----- public: each coin's image and metadata, which wallets and explorers fetch from the coin's on-chain link ----- */
  const CORS = { "Access-Control-Allow-Origin": "*", "Cache-Control": "public, max-age=3600", "X-Content-Type-Options": "nosniff" };
  app.get("/images/:id.png", wrap(async (req, res) => {
    const r = await pool.query("SELECT image FROM launch_meta WHERE id=$1", [req.params.id]);
    if (!r.rows[0]) return res.status(404).type("text").send("Not found");
    res.set(CORS).type("png").send(Buffer.from(r.rows[0].image, "base64"));
  }));
  app.get("/metadata/:id.json", wrap(async (req, res) => {
    const r = await pool.query("SELECT * FROM launch_meta WHERE id=$1", [req.params.id]);
    const m = r.rows[0];
    if (!m) return res.status(404).type("text").send("Not found");
    const doc = { name: m.name, symbol: m.symbol, description: m.description, image: m.base + "/images/" + m.id + ".png", external_url: m.base };
    if (m.twitter) doc.twitter = m.twitter;
    if (m.website) doc.website = m.website;
    res.set(CORS).json(doc);
  }));

  /* ----- admin API: everything here needs ADMIN_TOKEN ----- */
  app.use("/api/admin", auth);
  // The coin image comes as a data URL, so this one route takes a larger body. The token was checked first.
  app.use("/api/admin", (req, res, next) => express.json({ limit: req.path === "/metadata" ? "2mb" : "100kb" })(req, res, next));
  app.use("/api/admin", (req, res, next) => (req.method !== "GET" && !req.is("application/json") ? res.status(415).json({ error: "JSON required." }) : next()));

  app.get("/api/admin/config", (req, res) => {
    const c = cluster();
    res.json({ cluster: c, program: chain.PROGRAMS[c], platformId: platformId(), ownPlatform: !!String(process.env.PLATFORM_ID || "").trim(), maxBuy: maxBuy(),
      base: baseUrl(req), publicUrlSet: !!process.env.PUBLIC_URL, privateRpc: c === "devnet" ? !!String(process.env.DEVNET_RPC_URL || "").trim() : !!String(process.env.SOLANA_RPC_URL || "").trim() });
  });

  // Relays one RPC call to the private node of the network in use, so the node's address and key never reach the browser.
  app.post("/api/admin/rpc/:cluster", wrap(async (req, res) => {
    if (req.params.cluster !== cluster()) return res.status(404).json({ error: "This server is set to " + cluster() + "." });
    if (!limit("adminrpc:" + req.ip, 6000, 3600_000)) return res.status(429).json({ error: "Too many requests. Try again later." });
    const b = req.body;
    if (!b || Array.isArray(b) || typeof b !== "object" || !RPC_METHODS.has(b.method)) return res.status(400).json({ error: "That call is not allowed." });
    try {
      const r = await fetch(rpcFor(cluster(), mainnetRpcUrl), { method: "POST", headers: { "Content-Type": "application/json" }, signal: AbortSignal.timeout(20000),
        body: JSON.stringify({ jsonrpc: "2.0", id: b.id == null ? 1 : b.id, method: b.method, params: Array.isArray(b.params) ? b.params : [] }) });
      const out = await r.text();
      res.status(r.status === 429 ? 429 : 200).type("json").send(out);
    } catch { res.status(502).json({ error: "The RPC did not answer." }); }
  }));

  // Step 1: save the coin's image and details, get the link that goes on the chain.
  app.post("/api/admin/metadata", wrap(async (req, res) => {
    const input = req.body || {};
    const m = /^data:image\/png;base64,([A-Za-z0-9+/=]+)$/.exec(String(input.logo || ""));
    const logo = m ? Buffer.from(m[1], "base64") : null;
    if (!logo) return res.status(400).json({ error: "Add a coin image first." });
    if (logo.length < 100 || logo.length > 1.3 * 1024 * 1024 || logo.subarray(0, 4).toString("hex") !== "89504e47") return res.status(400).json({ error: "The coin image must be a PNG under 1 MB." });
    const iw = logo.readUInt32BE(16), ih = logo.readUInt32BE(20);
    if (iw < 64 || ih < 64 || iw > 1024 || ih > 1024) return res.status(400).json({ error: "The coin image must be between 64 and 1024 px." });
    const name = text(input.name, 32), symbol = text(input.symbol, 10), description = text(input.description, 500);
    if (!name) return res.status(400).json({ error: "Name is required." });
    if (!/^[A-Za-z0-9$._-]{1,10}$/.test(symbol)) return res.status(400).json({ error: "Ticker must be 1 to 10 letters or digits." });
    const twitter = cleanTwitter(input.twitter);
    if (twitter === null) return res.status(400).json({ error: "Twitter must be a handle like @yourcoin, or an x.com profile, post or community link." });
    const website = cleanWebsite(input.website);
    if (website === null) return res.status(400).json({ error: "Website must be a link starting with https://." });
    const id = crypto.randomBytes(8).toString("hex"), base = baseUrl(req);
    await pool.query("INSERT INTO launch_meta(id,name,symbol,description,twitter,website,base,image) VALUES($1,$2,$3,$4,$5,$6,$7,$8)",
      [id, name, symbol, description, twitter, website, base, logo.toString("base64")]);
    res.status(201).json({ id, uri: base + "/metadata/" + id + ".json", image: base + "/images/" + id + ".png" });
  }));

  // Step 3 (after the launch lands): read the transaction from the chain, then list the coin.
  app.post("/api/admin/launched", wrap(async (req, res) => {
    const b = req.body || {}, c = cluster();
    const mint = text(b.mint, 60), sig = text(b.signature, 120), id = text(b.id, 20);
    if (!B58_RE.test(mint) || chain.b58decode(mint).length !== 32) return res.status(400).json({ error: "That is not a valid coin address." });
    if (!SIG_RE.test(sig)) return res.status(400).json({ error: "That is not a valid transaction signature." });
    const meta = (await pool.query("SELECT * FROM launch_meta WHERE id=$1", [id])).rows[0];
    if (!meta) return res.status(400).json({ error: "Unknown coin details. Start the launch again." });
    if ((await pool.query("SELECT 1 FROM launches WHERE cluster=$1 AND mint=$2", [c, mint])).rows[0]) return res.status(409).json({ error: "That coin is already listed." });
    const vr = await verifyLaunch(c, sig, mint, mainnetRpcUrl);
    if (vr.error) return res.status(422).json({ error: vr.error });
    if (!vr.keys.includes(platformId())) return res.status(422).json({ error: "That coin was not launched on this site's platform." });
    const uri = meta.base + "/metadata/" + meta.id + ".json";
    if (!vr.data.some((x) => x.includes(Buffer.from(uri, "utf8")))) return res.status(422).json({ error: "That launch used different coin details." });
    await pool.query("INSERT INTO launches(cluster,mint,signature,wallet,name,symbol,meta_id) VALUES($1,$2,$3,$4,$5,$6,$7)", [c, mint, sig, vr.wallet, meta.name, meta.symbol, meta.id]);
    res.json({ ok: true });
  }));

  app.get("/api/admin/launches", wrap(async (req, res) => {
    const r = await pool.query("SELECT id,mint,signature,wallet,name,symbol,meta_id,created_at FROM launches WHERE cluster=$1 ORDER BY id DESC LIMIT 100", [cluster()]);
    res.json({ cluster: cluster(), launches: r.rows.map((x) => ({ id: x.id, mint: x.mint, signature: x.signature, wallet: x.wallet, name: x.name, symbol: x.symbol, image: x.meta_id ? "/images/" + x.meta_id + ".png" : "", at: x.created_at })) });
  }));
  // Takes a coin off this list (for example after a devnet test). The coin itself stays on the chain.
  app.post("/api/admin/release", wrap(async (req, res) => {
    const id = Number((req.body || {}).id);
    if (!Number.isInteger(id)) return res.status(400).json({ error: "No such entry." });
    const r = await pool.query("DELETE FROM launches WHERE id=$1 AND cluster=$2", [id, cluster()]);
    if (!r.rowCount) return res.status(404).json({ error: "No such entry." });
    res.json({ ok: true });
  }));
}

module.exports = { mountAdmin, initAdminDb, cleanTwitter, cleanWebsite };
