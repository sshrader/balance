"use strict";
(function () {
  var $ = function (s) { return document.querySelector(s); };
  var token = "", cfg = null, provider = null, pubkey = "", busy = false;
  try { token = sessionStorage.getItem("adminToken") || ""; } catch (e) { /* private mode */ }

  function api(path, method, body) {
    return fetch("/api/admin" + path, {
      method: method || "GET", headers: { "Content-Type": "application/json", Authorization: "Bearer " + token },
      body: body ? JSON.stringify(body) : undefined
    }).then(function (r) {
      return r.json().catch(function () { return {}; }).then(function (j) {
        if (!r.ok) { var e = new Error(j.error || "Request failed (" + r.status + ")"); e.status = r.status; throw e; }
        return j;
      });
    });
  }
  var short = function (a) { return a.slice(0, 4) + "…" + a.slice(-4); };
  function el(tag, props, kids) {
    var n = document.createElement(tag);
    Object.keys(props || {}).forEach(function (k) { if (k === "text") n.textContent = props[k]; else n.setAttribute(k, props[k]); });
    (kids || []).forEach(function (c) { n.appendChild(c); });
    return n;
  }

  /* ---------- sign in ---------- */
  function open() {
    $("#tok-err").textContent = "";
    token = $("#tok").value.trim() || token;
    if (!token) { $("#tok-err").textContent = "Enter the admin token."; return; }
    api("/config").then(function (c) {
      cfg = c;
      try { sessionStorage.setItem("adminToken", token); } catch (e) { /* ignore */ }
      window.MYBAG_ADMIN_TOKEN = token;
      $("#s-token").hidden = true; $("#app").hidden = false;
      var n = $("#net"); n.hidden = false; n.textContent = c.cluster === "mainnet" ? "Mainnet" : "Devnet"; n.className = "net" + (c.cluster === "mainnet" ? " main" : "");
      $("#mainwarn").hidden = c.cluster !== "mainnet";
      $("#faucet").hidden = c.cluster !== "devnet";
      $("#f-buy").setAttribute("title", "At most " + c.maxBuy + " SOL");
      $("#platnote").textContent = (c.ownPlatform ? "Platform: your own (" : "Platform: Raydium's own (") + short(c.platformId) + "). Coin details are hosted at " + c.base + "." + (c.publicUrlSet ? "" : " PUBLIC_URL is not set, so that address comes from this page's address.");
      loadList();
    }).catch(function (e) {
      token = ""; try { sessionStorage.removeItem("adminToken"); } catch (x) { /* ignore */ }
      $("#tok-err").textContent = e.message;
    });
  }
  $("#tok-go").onclick = open;
  $("#tok").addEventListener("keydown", function (e) { if (e.key === "Enter") open(); });
  if (token) open();

  /* ---------- wallet ---------- */
  function getProvider() { return (window.phantom && window.phantom.solana) || window.solana || null; }
  function connect() {
    provider = getProvider();
    if (!provider || !provider.isPhantom) { $("#go-err").textContent = "Phantom was not found. Install it from phantom.app, then reload."; return Promise.resolve(false); }
    return provider.connect().then(function (r) {
      pubkey = r.publicKey.toString(); $("#wal").textContent = "Connected: " + short(pubkey); $("#connect").textContent = "Switch account";
      $("#go-err").textContent = ""; return true;
    }).catch(function () { $("#go-err").textContent = "The connection request was declined."; return false; });
  }
  $("#connect").onclick = function () { if (provider && pubkey) { provider.disconnect().catch(function () {}); pubkey = ""; } connect(); };
  $("#faucet").onclick = function () {
    connect().then(function (ok) {
      if (!ok) return;
      $("#go-err").textContent = "Asking the devnet faucet…";
      window.MyBagLaunch.airdrop(pubkey, 1).then(function () { $("#go-err").textContent = "1 devnet SOL requested."; }, function () { $("#go-err").textContent = "The faucet did not answer. Try https://faucet.solana.com"; });
    });
  };

  /* ---------- image: square PNG ---------- */
  var logo = "";
  $("#f-img").onchange = function (e) {
    var f = e.target.files[0]; logo = ""; $("#f-prev").hidden = true;
    if (!f) return;
    var url = URL.createObjectURL(f), img = new Image();
    img.onload = function () {
      var side = Math.min(img.width, img.height), size = 512, out;
      function draw(px) {
        var cv = document.createElement("canvas"); cv.width = cv.height = px;
        cv.getContext("2d").drawImage(img, (img.width - side) / 2, (img.height - side) / 2, side, side, 0, 0, px, px);
        return cv.toDataURL("image/png");
      }
      out = draw(size);
      if (out.length > 1.5e6) out = draw(256); // keep it under the 1 MB limit
      URL.revokeObjectURL(url);
      logo = out; $("#f-prev").src = out; $("#f-prev").hidden = false; $("#go-err").textContent = "";
    };
    img.onerror = function () { $("#go-err").textContent = "That image could not be read."; };
    img.src = url;
  };

  /* ---------- step log ---------- */
  function stepper(list) {
    return function (label) {
      var mark = el("span", { text: "…", class: "run" }), detail = el("small"), li = el("li", {}, [mark, el("div", {}, [el("span", { text: label }), detail])]);
      list.appendChild(li);
      return function (state, text, href) {
        mark.className = state === "ok" ? "ok" : state === "err" ? "err2" : state === "warn" ? "warn2" : "run";
        mark.textContent = state === "ok" ? "✓" : state === "err" ? "✕" : state === "warn" ? "!" : "…";
        detail.textContent = text || "";
        if (href) { detail.appendChild(document.createTextNode(" ")); detail.appendChild(el("a", { href: href, target: "_blank", rel: "noopener noreferrer", text: "View" })); }
      };
    };
  }

  /* ---------- launch ---------- */
  $("#go").onclick = function () {
    if (busy) return;
    var err = $("#go-err"); err.textContent = "";
    var name = $("#f-name").value.trim(), sym = $("#f-sym").value.trim().toUpperCase().replace(/^\$/, ""), buy = Number($("#f-buy").value || 0);
    if (!name) { err.textContent = "Add a name."; return; }
    if (!/^[A-Za-z0-9._-]{1,10}$/.test(sym)) { err.textContent = "The ticker is 1 to 10 letters or digits."; return; }
    if (!logo) { err.textContent = "Add an image."; return; }
    if (!(buy >= 0 && buy <= cfg.maxBuy)) { err.textContent = "The first buy is 0 to " + cfg.maxBuy + " SOL."; return; }
    if (!window.MyBagLaunch) { err.textContent = "The launcher code did not load. Reload the page."; return; }
    if (cfg.cluster === "mainnet" && !window.confirm("Launch $" + sym + " on MAINNET" + (buy ? " and spend up to " + buy + " SOL on the first buy" : "") + "? This uses real SOL.")) return;
    busy = true; $("#go").disabled = true;
    var log = $("#log"); log.innerHTML = ""; var step = stepper(log);
    (pubkey ? Promise.resolve(true) : connect()).then(function (ok) {
      if (!ok) throw new Error("Connect your wallet first.");
      var d = step("Save coin details");
      return api("/metadata", "POST", { logo: logo, name: name, symbol: sym, description: $("#f-desc").value, twitter: $("#f-tw").value, website: $("#f-web").value }).then(function (m) {
        d("ok", m.uri); return m;
      }, function (e) { d("err", e.message); throw e; });
    }).then(function (m) {
      return window.MyBagLaunch.launchBatch({
        cluster: cfg.cluster, wallet: provider, user: pubkey, programId: cfg.program, platformId: cfg.platformId,
        coins: [{ id: m.id, name: name, symbol: sym, uri: m.uri, buySol: buy }]
      }, step).then(function (results) { return { m: m, r: results[0] }; });
    }).then(function (x) {
      if (!x.r.ok) throw new Error(x.r.unknown ? "Not confirmed yet. Check the signature on Solana Explorer before launching again: " + x.r.signature : x.r.error || "The launch failed.");
      var d = step("List the coin");
      return api("/launched", "POST", { id: x.m.id, mint: x.r.mint, signature: x.r.signature }).then(function () { d("ok", "Mint " + x.r.mint); }, function (e) { d("err", e.message + " The coin is on the chain at " + x.r.mint + "."); });
    }).then(loadList).catch(function (e) { err.textContent = e.message || String(e); }).then(function () { busy = false; $("#go").disabled = false; });
  };

  /* ---------- list ---------- */
  function loadList() {
    api("/launches").then(function (j) {
      var box = $("#list"); box.innerHTML = "";
      if (!j.launches.length) { box.appendChild(el("p", { class: "note", text: "Nothing yet." })); return; }
      var net = j.cluster === "devnet" ? "?cluster=devnet" : "";
      j.launches.forEach(function (c) {
        var info = el("div", {}, [
          el("div", {}, [el("b", { text: c.name }), document.createTextNode(" $" + c.symbol)]),
          el("div", { class: "mint", text: c.mint }),
          el("div", { class: "links" }, [
            el("a", { href: "https://explorer.solana.com/address/" + c.mint + net, target: "_blank", rel: "noopener noreferrer", text: "Explorer" }),
            el("a", { href: "https://raydium.io/launchpad/token/?mint=" + c.mint, target: "_blank", rel: "noopener noreferrer", text: "Raydium" })
          ])]);
        var rm = el("button", { class: "btn quiet", type: "button", text: "Remove" });
        rm.onclick = function () { if (window.confirm("Take $" + c.symbol + " off this list? The coin stays on the chain.")) api("/release", "POST", { id: c.id }).then(loadList, function (e) { $("#go-err").textContent = e.message; }); };
        box.appendChild(el("div", { class: "coin" }, [c.image ? el("img", { src: c.image, alt: "" }) : el("span"), info, rm]));
      });
    }).catch(function (e) { $("#list").textContent = e.message; });
  }
})();
