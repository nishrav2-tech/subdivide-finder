// The Utopian CRM's calculator, read live from the CRM. There is NO copy of the math in this repo.
//
// On load this fetches the CRM page, takes the Markets subdivide calculator (mkCalcRows) out of it by name,
// with every CRM function and setting it uses, and runs that. So lot $/ac, net resale, offers, multiples and
// time to sell are the CRM's code, and edits there show up here the next time the page is opened.
// The data loaders the CRM's calculator starts (e.g. the county listings trend) are run the same way.
// If the CRM changes in a way this can't follow, the calculator says so instead of showing old math.
//
// Only this rule is Subdivide Finder's own: every lot count is tried, and the pick is the fewest lots that
// reach the target multiple.
//
// Also runs in node:  require("./site/crm-calc.js").build(<text of the CRM's index.html>).calc(row, cfg)
// where row is a whole market_counties row. Set engine.MK.hist[fips] to that county's market_county_history
// rows (oldest first) to include the listings trend; the site loads them itself.
(function (root) {
  "use strict";
  var CRM_URL = "https://team.utopiancapitalinvest.com/index.html";
  var ROOTS = ["mkCalcRows", "mkPpaNear"];
  // Page state the CRM functions read. We hand them ours instead.
  var STUBS = ["MK", "mkUi", "mkCalcCfg", "MK_CALC_SIZES"];

  function parses(code) { try { new Function(code); return true; } catch (e) { return false; } }

  // Top-level declarations in the CRM page, by name.
  function indexOfNames(text) {
    var re = /^(?:async\s+)?(?:function|const|let|var)\s+([A-Za-z_$][\w$]*)/gm, m, at = Object.create(null);
    while ((m = re.exec(text))) at[m[1]] = m.index;
    return at;
  }
  // The whole declaration: add lines until it is complete JavaScript.
  function chunk(text, start) {
    var end = start;
    for (var n = 0; n < 400; n++) {
      end = text.indexOf("\n", end + 1);
      if (end < 0) end = text.length;
      var code = text.slice(start, end);
      if (parses(code)) return code;
      if (end === text.length) break;
    }
    return null;
  }

  function build(text, env) {
    var at = indexOfNames(text), done = {}, out = [];
    function add(name) {
      if (done[name] || STUBS.indexOf(name) >= 0) return;
      done[name] = true;
      if (at[name] == null) throw new Error("the CRM no longer has " + name);
      var code = chunk(text, at[name]);
      if (!code) throw new Error("couldn't read " + name + " in the CRM");
      done[name] = code;
      var bare = code.replace(/\/\*[\s\S]*?\*\//g, "").replace(/(^|\s)\/\/.*$/gm, "$1");
      var ids = (bare.match(/\bmk\w*/gi) || []).concat((bare.match(/(?:^|[^.\w$])[A-Za-z_$][\w$]*(?=\()/g) || []).map(function (x) { return x.replace(/^[^A-Za-z_$]/, ""); }));
      ids.forEach(function (id) { if (id !== name && at[id] != null) add(id); });
      out.push(code);
    }
    ROOTS.forEach(add);
    // Loaders the CRM's calculator starts when it is shown. Prices come from the row we already have.
    var shown = at.renderMkCalc != null ? chunk(text, at.renderMkCalc) || "" : "", loaders = [];
    (shown.match(/\bloadMk\w*(?=\(fips\))/g) || []).forEach(function (n) {
      if (n !== "loadMkPpaFull" && loaders.indexOf(n) < 0) { loaders.push(n); add(n); }
    });
    // The calculator's own time-to-sell line, so one lot count can be asked for without running every split
    // (c = county row, L = lot acres, N = lots).
    var line = /\bsell\s*=\s*(mk\w+\([^;]*\));/.exec(done.mkCalcRows);
    if (!line) throw new Error("couldn't find the time to sell in the CRM's calculator");

    var MK = { ppaFull: {}, counties: {}, hist: {} }, store = { supabase: null };
    var M = new Function("MK", "StorageAdapter", "app",
      "var __cfg = {}, MK_CALC_SIZES = [], state = {activeView: 'markets'};\n" +
      "function mkUi(){ return {}; }\nfunction mkCalcCfg(){ return __cfg; }\n" + out.join("\n") + "\n" +
      "return {\n" +
      "  split: function(fips, cfg, sizes){ __cfg = cfg; MK_CALC_SIZES = sizes; return mkCalcRows(fips); },\n" +
      "  sell: function(fips, L, N){ var c = MK.counties[fips]; return " + line[1] + "; },\n" +
      "  load: function(fips){ " + loaders.map(function (n) { return n + "(fips);"; }).join(" ") + " },\n" +
      "  minN: typeof MK_CALC_MIN_N === 'number' ? MK_CALC_MIN_N : 8\n" +
      "};")(MK, store, { render: function () { if (env && env.render) env.render(); } });

    function use(row) {
      MK.counties[row.fips] = row; MK.ppaFull[row.fips] = row.ppa;
      if (store.supabase) M.load(row.fips);
    }
    // Time to sell `lots` lots of `lotAc` acres in this county, as the CRM's calculator works it out.
    function sellOut(row, lotAc, lots) {
      if (!row || !row.bins || !row.bins.a || !(lotAc > 0)) return null;
      use(row);
      return M.sell(row.fips, lotAc, Math.max(1, lots || 1));
    }

    function calc(row, cfg) {
      var A = +cfg.acres;
      if (!row || !row.ppa || !row.ppa.e || !(A > 0)) return null;
      var ask = +cfg.ask > 0 ? +cfg.ask : 0, mult = cfg.mult || 2;
      // Every lot count from 2 up to the cap, fewest first. The cap is a plain max lots (the property calculator);
      // without one it is max lots per 10 acres scaled to the tract (the search filter).
      var per10 = +cfg.maxLotsPer10 > 0 ? +cfg.maxLotsPer10 : 4;
      var nMax = +cfg.maxLots > 0 ? Math.max(2, Math.floor(+cfg.maxLots + 1e-9)) : Math.max(2, Math.floor(A * per10 / 10 + 1e-9));
      var ca = +cfg.childAc, simN = ca > 0 && ca <= A ? Math.max(1, Math.floor(A / ca + 1e-9)) : 0;
      var counts = []; for (var i = 2; i <= nMax; i++) counts.push(i);
      if (simN > nMax) counts.push(simN);
      // The CRM turns a lot size into a lot count, so give it the exact size for each count (a hair under, for rounding).
      use(row);
      var res = M.split(row.fips, { acres: A, ask: ask || "", discPct: cfg.discPct || 0, costPct: cfg.costPct || 0, mult: mult, maxLots: Math.max(nMax, simN) },
        counts.map(function (n) { return A / n * (1 - 1e-9); }));
      if (!res) return null;
      var finish = function (o) {
        o.slow = !!(cfg.maxMonths && o.sell && o.sell.all != null && o.sell.all > cfg.maxMonths);
        return o;
      };
      var byN = {};
      res.rows.forEach(function (o) { o.kind = "split"; byN[o.N] = finish(o); });
      var rows = counts.filter(function (n) { return n <= nMax && byN[n]; }).map(function (n) { return byN[n]; });
      // Selling whole, from the CRM's own whole-tract value.
      var w = res.whole, wholeRow = null;
      if (w && w.n && res.wholeVal != null) {
        var netMed = res.wholeVal * (1 - (cfg.costPct || 0) / 100), at = function (p) { return netMed * p / w.med; };
        wholeRow = finish({ kind: "whole", N: 1, L: A, d: w, sell: sellOut(row, A, 1), netLow: at(w.p25), netMed: netMed, netHigh: at(w.p75),
          offerLow: at(w.p25) / mult, offerHigh: netMed / mult, cv: w.med ? w.sd / w.med : 0, capped: false,
          multLow: ask ? at(w.p25) / ask : null, multMed: ask ? netMed / ask : null });
      }
      // The fewest lots that reach the target multiple at the price. If none does, the lot count with the best multiple.
      var best = null, reached = false;
      if (ask) {
        if (wholeRow && wholeRow.multMed >= mult) { best = wholeRow; reached = true; }
        for (var k = 0; !best && k < rows.length; k++) if (rows[k].multMed >= mult) { best = rows[k]; reached = true; }
        if (!best) rows.forEach(function (x) { if (!best || x.multMed > best.multMed) best = x; });
      } else rows.forEach(function (x) { if (!best || x.offerHigh > best.offerHigh) best = x; });
      if (!best) best = wholeRow;
      return { A: A, ask: ask, whole: w, wholeVal: res.wholeVal, rows: rows, wholeRow: wholeRow, mult: mult, best: best, reached: reached,
        nMax: nMax, per10: per10, sim: simN === 1 ? wholeRow : (byN[simN] || null), childAc: ca > 0 ? ca : null };
    }
    // Run it once on made-up numbers, so a CRM change this page can't follow is caught here and not mid-page.
    var p = { e: [0, 1000, 5000, 10000, 20000], s12: [] }, b = { a: [], s1: [], s6: [], s12: [] };
    for (var i = 0; i < 16; i++) { p.s12.push([0, 3, 5, 3, 1]); b.a.push(10); b.s1.push(1); b.s6.push(6); b.s12.push(12); }
    var probe = { fips: "probe", ppa: p, bins: b, fresh_share: 0.8, stale_cutoff_days: 200, dom_days: 100 };
    var t = calc(probe, { acres: 40, ask: 100000, discPct: 10, costPct: 12, mult: 2, maxLots: 4 });
    if (!t || t.rows.length !== 3 || !(t.rows[0].netMed > 0) || !t.wholeRow || !t.rows[0].sell || !(t.rows[0].sell.all > 0) || !(t.wholeRow.sell.all > 0)) throw new Error("the CRM's calculator changed in a way this page can't follow");

    store.supabase = (env && env.supabase) || null;
    return { calc: calc, sellOut: sellOut, minN: M.minN, MK: MK, names: Object.keys(done) };
  }

  var api = { url: CRM_URL, build: build, state: "idle", error: "", engine: null };
  // Reads the CRM once per page load. "no-cache" re-checks with the server, so a new CRM version is used right away.
  api.load = function (env) {
    if (api.state === "loading" || api.state === "ready") return;
    api.state = "loading"; api.error = "";
    fetch(CRM_URL, { cache: "no-cache", credentials: "omit" }).then(function (r) {
      if (!r.ok) throw new Error("the CRM site answered " + r.status);
      return r.text();
    }).then(function (t) { api.engine = build(t, env); api.state = "ready"; })
      .catch(function (e) { api.engine = null; api.state = "error"; api.error = (e && e.message) || String(e); })
      .then(function () { env.render(); });
  };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  else root.SF_CRM = api;
})(typeof window !== "undefined" ? window : this);
