// Holt einmal täglich Kennzahlen, Analystenmeinungen und Profile aller Aktien
// von Finnhub und speichert sie in data/fundamentals.json.
// Die Website lädt diese Datei, damit die Bewertung sofort angezeigt wird.
import { readFileSync, writeFileSync, mkdirSync } from "node:fs";
import vm from "node:vm";

function loadStocks() {
  const ctx = { window: {} };
  vm.createContext(ctx);
  vm.runInContext(readFileSync("config.js", "utf8"), ctx);
  vm.runInContext(readFileSync("data.js", "utf8"), ctx);
  return ctx.window;
}
const KEY = process.env.FINNHUB_KEY || loadStocks().FINNHUB_KEY;
if (!KEY) throw new Error("Kein Finnhub-Schlüssel gefunden");

const sleep = ms => new Promise(r => setTimeout(r, ms));
async function api(path, tries = 4) {
  for (let i = 0; i < tries; i++) {
    await sleep(2200); // max. ~27 Anfragen pro Minute – lässt der Website genug Platz
    const r = await fetch(`https://finnhub.io/api/v1${path}&token=${encodeURIComponent(KEY)}`);
    if (r.status === 429) { await sleep(15000); continue; }
    if (!r.ok) throw new Error(`${r.status} bei ${path}`);
    return r.json();
  }
  throw new Error(`Limit bei ${path}`);
}

// Jede Nacht prüfen, ob Anthropic bzw. OpenAI an der Börse sind – wenn ja, automatisch aufnehmen
const WATCH = [
  { name: "Anthropic", re: /^anthropic\b/i, s: "KI", txt: "Entwickler der KI Claude – frisch an der Börse, noch wenig Kursgeschichte." },
  { name: "OpenAI", re: /^open\s?ai\b/i, s: "KI", txt: "Entwickler von ChatGPT – frisch an der Börse, noch wenig Kursgeschichte." },
];
function exchangeOf(x = "") {
  x = x.toUpperCase();
  if (x.includes("NASDAQ")) return "NASDAQ";
  if (x.includes("NEW YORK") || x.includes("NYSE")) return "NYSE";
  if (x.includes("OTC")) return "OTC";
  return null;
}
for (const w of WATCH) {
  try {
    if (loadStocks().STOCKS.some(s => w.re.test(s.n))) { console.log(w.name, "schon in der Liste"); continue; }
    const res = await api(`/search?q=${encodeURIComponent(w.name)}&exchange=US`);
    const hit = (res.result || []).find(r => r.type === "Common Stock" && w.re.test(r.description || "") && !r.symbol.includes("."));
    if (!hit) { console.log(w.name, "noch nicht an der Börse"); continue; }
    const p = await api(`/stock/profile2?symbol=${encodeURIComponent(hit.symbol)}`);
    const ex = exchangeOf(p && p.exchange);
    if (!p || !w.re.test(p.name || "") || !ex) { console.log(w.name, "Treffer unsicher, übersprungen:", hit.symbol, p && p.exchange); continue; }
    const line = `  { n:${JSON.stringify(w.name)}, t:${JSON.stringify(hit.symbol)}, ex:"${ex}", from:"USA", risk:5, s:${JSON.stringify(w.s)}, tags:["up","hr"], txt:${JSON.stringify(w.txt)} },\n`;
    let src = readFileSync("data.js", "utf8");
    const mark = ex === "NASDAQ" ? "  // NYSE\n" : ex === "NYSE" ? "  // OTC" : "];";
    const i = src.indexOf(mark);
    if (i < 0) throw new Error("Stelle in data.js nicht gefunden");
    src = src.slice(0, i) + line + src.slice(i);
    writeFileSync("data.js", src);
    console.log("NEU AN DER BÖRSE:", w.name, hit.symbol, ex);
  } catch (e) {
    console.warn("Prüfung", w.name, "fehlgeschlagen:", e.message);
  }
}
const STOCKS = loadStocks().STOCKS;

const out = { updated: new Date().toISOString(), metrics: {}, recs: {}, profiles: {}, quotes: {} };
let failed = 0;
for (const s of STOCKS) {
  const sym = encodeURIComponent(s.t);
  try {
    const m = (await api(`/stock/metric?symbol=${sym}&metric=all`)).metric || {};
    out.metrics[s.t] = {
      div: m.currentDividendYieldTTM ?? m.dividendYieldIndicatedAnnual ?? null,
      cap: m.marketCapitalization ?? null,
      pe: m.peTTM ?? m.peBasicExclExtraTTM ?? m.peNormalizedAnnual ?? null,
      beta: m.beta ?? null,
      eps: m.epsTTM ?? m.epsBasicExclExtraItemsTTM ?? null,
      hi52: m["52WeekHigh"] ?? null,
      lo52: m["52WeekLow"] ?? null,
      ret52: m["52WeekPriceReturnDaily"] ?? null,
    };
    const r = await api(`/stock/recommendation?symbol=${sym}`);
    out.recs[s.t] = Array.isArray(r) && r.length ? r[0] : null;
    const p = await api(`/stock/profile2?symbol=${sym}`);
    out.profiles[s.t] = p && p.name ? { logo: p.logo, finnhubIndustry: p.finnhubIndustry, ipo: p.ipo, weburl: p.weburl } : {};
    const q = await api(`/quote?symbol=${sym}`);
    if (q && q.c) out.quotes[s.t] = q;
    console.log("ok", s.t);
  } catch (e) {
    failed++;
    console.warn("Fehler", s.t, e.message);
  }
}
if (failed > STOCKS.length / 2) throw new Error(`Zu viele Fehler (${failed})`);
mkdirSync("data", { recursive: true });
writeFileSync("data/fundamentals.json", JSON.stringify(out));
console.log(`Fertig: ${STOCKS.length - failed}/${STOCKS.length}`);
