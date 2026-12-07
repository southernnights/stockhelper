(function () {
"use strict";

const STOCKS = window.STOCKS;
const FINNHUB_KEY = window.FINNHUB_KEY || "";
const TD_KEY = window.TWELVEDATA_KEY || "";
const $ = id => document.getElementById(id);
const bySym = Object.fromEntries(STOCKS.map(s => [s.t, s]));

/* =========================================================
   Hilfsfunktionen
   ========================================================= */
const sleep = ms => new Promise(r => setTimeout(r, ms));
const esc = v => String(v ?? "").replace(/[&<>"']/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" }[c]));
const safeUrl = u => /^https?:\/\//i.test(u || "") ? u : "#";
const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const nf = (v, d = 2) => v.toLocaleString("de-CH", { minimumFractionDigits: d, maximumFractionDigits: d });
const usd = v => v == null ? "–" : (v >= 10000 ? "$ " + nf(v, 0) : "$ " + nf(v, 2));
const chf = v => v == null ? "–" : "CHF " + nf(v, v >= 10000 ? 0 : 2);
const pct = (v, sign = true) => v == null ? "–" : (sign && v > 0 ? "+" : "") + nf(v, 2) + " %";
function capText(m) {
  if (m == null) return "–";
  if (m >= 1e6) return nf(m / 1e6, 2) + " Bio. $";
  if (m >= 1e3) return nf(m / 1e3, 1) + " Mrd. $";
  return nf(m, 0) + " Mio. $";
}
function store(key, val) { try { localStorage.setItem(key, JSON.stringify({ time: Date.now(), val })); } catch (e) {} }
function recall(key, maxAgeMs) {
  try {
    const o = JSON.parse(localStorage.getItem(key) || "null");
    if (o && Date.now() - o.time < maxAgeMs) return o.val;
  } catch (e) {}
  return null;
}
const DAY = 24 * 3600 * 1000;

/* =========================================================
   Finnhub mit Limit (Gratis-Plan: 60 Anfragen / Minute)
   ========================================================= */
const MAX_PER_MIN = 58;   // für Detailansicht (Priorität)
const BG_PER_MIN = 46;    // für Hintergrund-Abrufe – lässt Reserve für Klicks
let callTimes = [];
const queue = [];
let pumping = false;
let pauseUntil = 0;
let anyOk = false;     // hat überhaupt schon eine Anfrage geklappt?   // nach "429 Limit" alle Anfragen kurz anhalten

function finnhub(path, priority = false) {
  return new Promise((resolve, reject) => {
    const job = { path, resolve, reject, priority };
    priority ? queue.unshift(job) : queue.push(job);
    pump();
  });
}
async function pump() {
  if (pumping) return;
  pumping = true;
  while (queue.length) {
    if (Date.now() < pauseUntil) { await sleep(pauseUntil - Date.now()); continue; }
    const now = Date.now();
    callTimes = callTimes.filter(t => now - t < 60000);
    const limit = queue[0].priority ? MAX_PER_MIN : BG_PER_MIN;
    if (callTimes.length >= limit) { await sleep(Math.min(1000, 60000 - (now - callTimes[callTimes.length - limit]) + 50)); continue; }
    const job = queue.shift();
    callTimes.push(Date.now());
    const sep = job.path.includes("?") ? "&" : "?";
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 12000); // hängende Anfrage nicht ewig warten
    // Limit-Antworten (429) kommen teils ohne CORS-Header an und sehen dann wie ein Netzwerkfehler aus
    const retry = (err, max = 4) => {
      job.tries = (job.tries || 0) + 1;
      if (job.tries > max) return job.reject(err);
      pauseUntil = Math.max(pauseUntil, Date.now() + 5000);
      queue.unshift(job); pump();
    };
    fetch(`https://finnhub.io/api/v1${job.path}${sep}token=${encodeURIComponent(FINNHUB_KEY)}`, { signal: ctl.signal })
      .finally(() => clearTimeout(timer))
      .then(r => {
        if (r.status === 401 || r.status === 403) return job.reject(new Error("auth"));
        if (r.status === 429 || r.status >= 500) return retry(new Error("Limit/Server " + r.status));
        anyOk = true;
        return r.json().then(job.resolve, () => job.resolve(null));
      }, err => retry(err, anyOk ? 4 : 1)); // nie etwas erreicht (z. B. Blocker) → schnell aufgeben
    await sleep(40);
  }
  pumping = false;
}

/* =========================================================
   Daten
   ========================================================= */
const quotes = recall("sh_quotes_v1", DAY) || {};    // t -> {c,d,dp,h,l,o,pc} – letzte Kurse aus dem Speicher
const metrics = recall("sh_metrics_v2", DAY) || {};  // t -> {...}
const recs = recall("sh_recs_v1", DAY) || {};        // t -> {strongBuy,...,period} | null
const profiles = recall("sh_profiles_v1", 7 * DAY) || {};
let usdChf = 0.80;
let lastUpdate = (() => { try { const o = JSON.parse(localStorage.getItem("sh_quotes_v1")); return o && Date.now() - o.time < DAY ? new Date(o.time) : null; } catch (e) { return null; } })();
let authFailed = false;

function showAlert(html) { $("alert").innerHTML = html; $("alert").style.display = "block"; }

function onApiError(e) {
  if (e && e.message === "auth" && !authFailed) {
    authFailed = true;
    showAlert("<strong>Finnhub-Schlüssel ungültig.</strong> Bitte in <code>config.js</code> einen gültigen Schlüssel eintragen.");
  }
}

async function loadQuotes(force = false) {
  // Beim Neuladen nicht sofort wieder alle Kurse holen, wenn die gespeicherten noch frisch sind
  const fresh = (window.REFRESH_SECONDS || 120) * 1000 - 5000;
  if (!force && lastUpdate && Date.now() - lastUpdate < fresh) { updateTodayOutliers(); return; }
  let ok = 0, lastErr = "";
  await Promise.all(STOCKS.map(s =>
    finnhub(`/quote?symbol=${encodeURIComponent(s.t)}`)
      .then(q => { if (q && q.c) { ok++; quotes[s.t] = q; scheduleRender(); renderTodaySoon(); } else if (q && q.error) lastErr = q.error; })
      .catch(e => { lastErr = (e && e.message) || String(e); onApiError(e); })));
  if (!ok && !authFailed && !Object.keys(quotes).length) {
    showAlert(`<strong>Kurse konnten nicht geladen werden.</strong> Möglicherweise blockiert ein Werbeblocker oder der Tracking-Schutz des Browsers <code>finnhub.io</code>. Fehler: <code>${esc(lastErr || "keine Daten")}</code>`);
  }
  if (ok) { lastUpdate = new Date(); store("sh_quotes_v1", quotes); }
  updateTodayOutliers();
  updateMeta();
  if (current) fillHeader(current);
}

// Live-Kurse per WebSocket: eine Verbindung für alle Aktien, zählt nicht ans Abfrage-Limit
let wsLive = 0, wsSaved = 0, wsWhy = 0;
function startLive() {
  if (!window.WebSocket) return;
  let ws;
  try { ws = new WebSocket(`wss://ws.finnhub.io?token=${encodeURIComponent(FINNHUB_KEY)}`); } catch (e) { return; }
  ws.onopen = () => STOCKS.forEach(s => ws.send(JSON.stringify({ type: "subscribe", symbol: s.t })));
  ws.onmessage = ev => {
    let m; try { m = JSON.parse(ev.data); } catch (e) { return; }
    if (!m || m.type !== "trade" || !Array.isArray(m.data)) return;
    let changed = false;
    for (const tr of m.data) {
      const q = quotes[tr.s];
      if (!q || !q.pc || !(tr.p > 0)) continue;
      q.c = tr.p; q.d = tr.p - q.pc; q.dp = q.d / q.pc * 100;
      if (q.h && tr.p > q.h) q.h = tr.p;
      if (q.l && tr.p < q.l) q.l = tr.p;
      changed = true;
    }
    if (!changed) return;
    const now = Date.now();
    wsLive = now; lastUpdate = new Date(now);
    scheduleRender(); renderTodaySoon(); updateMeta();
    if (current && m.data.some(tr => tr.s === current.t)) fillHeader(current);
    if (now - wsSaved > 30000) { wsSaved = now; store("sh_quotes_v1", quotes); }
    if (now - wsWhy > 60000) { wsWhy = now; updateTodayOutliers(); }
  };
  ws.onclose = () => setTimeout(startLive, 30000);
}

async function loadMetric(t, priority = false) {
  const r = await finnhub(`/stock/metric?symbol=${encodeURIComponent(t)}&metric=all`, priority);
  const m = (r && r.metric) || {};
  metrics[t] = {
    div: m.currentDividendYieldTTM ?? m.dividendYieldIndicatedAnnual ?? null,
    cap: m.marketCapitalization ?? null,
    pe: m.peTTM ?? m.peBasicExclExtraTTM ?? m.peNormalizedAnnual ?? null,
    beta: m.beta ?? null,
    eps: m.epsTTM ?? m.epsBasicExclExtraItemsTTM ?? null,
    hi52: m["52WeekHigh"] ?? null,
    lo52: m["52WeekLow"] ?? null,
    ret52: m["52WeekPriceReturnDaily"] ?? null,
  };
  store("sh_metrics_v2", metrics);
  scheduleRender();
}

async function loadRecs(t, priority = false) {
  const r = await finnhub(`/stock/recommendation?symbol=${encodeURIComponent(t)}`, priority);
  recs[t] = Array.isArray(r) && r.length ? r[0] : null;
  store("sh_recs_v1", recs);
  scheduleRender();
}

// Täglich von der GitHub Action erzeugte Datei – macht die Bewertung sofort verfügbar
async function loadSnapshot() {
  try {
    const r = await fetch("data/fundamentals.json", { cache: "no-cache" });
    if (!r.ok) return;
    const j = await r.json();
    if (Date.now() - Date.parse(j.updated) > 5 * DAY) return; // zu alt
    Object.assign(metrics, j.metrics || {});
    Object.assign(recs, j.recs || {});
    for (const [t, q] of Object.entries(j.quotes || {})) if (!quotes[t] && q && q.c) quotes[t] = q;
    if (!lastUpdate && j.quotes) lastUpdate = new Date(j.updated);
    for (const [t, p] of Object.entries(j.profiles || {})) if (!profiles[t]) profiles[t] = p;
    scheduleRender();
  } catch (e) {}
}

// Fallback, falls die Datei fehlt: zuerst Kennzahlen (genügen für eine Bewertung), dann Analysten
async function loadFundamentals() {
  await Promise.all(STOCKS.filter(s => !metrics[s.t]).map(s => loadMetric(s.t).catch(onApiError)));
  await Promise.all(STOCKS.filter(s => !(s.t in recs)).map(s => loadRecs(s.t).catch(onApiError)));
}

async function loadFx() {
  try {
    const r = await fetch("https://api.frankfurter.app/latest?from=USD&to=CHF");
    const j = await r.json();
    if (j && j.rates && j.rates.CHF) { usdChf = j.rates.CHF; scheduleRender(); }
  } catch (e) {}
}

/* =========================================================
   Bewertung 1–10
   ========================================================= */
function lerp(x, pts) { // stückweise linear
  if (x <= pts[0][0]) return pts[0][1];
  for (let i = 1; i < pts.length; i++) {
    if (x <= pts[i][0]) {
      const [x0, y0] = pts[i - 1], [x1, y1] = pts[i];
      return y0 + (y1 - y0) * (x - x0) / (x1 - x0);
    }
  }
  return pts[pts.length - 1][1];
}

function scoreOf(s) {
  const m = metrics[s.t];
  const r = recs[s.t];
  const parts = [];

  // Analysten (35 %)
  let a = null, aTxt = "keine Daten";
  if (r) {
    const total = r.strongBuy + r.buy + r.hold + r.sell + r.strongSell;
    if (total > 0) {
      const v = (2 * r.strongBuy + r.buy - r.sell - 2 * r.strongSell) / total; // −2 … +2
      a = clamp(5 + v * 4, 0, 10);
      aTxt = `${total} Analysten`;
    }
  }
  parts.push({ label: "Analysten", v: a, w: 0.35, txt: aTxt });

  // Kursentwicklung 52 Wochen (25 %)
  let mo = null;
  if (m && m.ret52 != null) mo = clamp(5 + m.ret52 / 10, 0, 10);
  parts.push({ label: "Kurs 52 Wochen", v: mo, w: 0.25, txt: m && m.ret52 != null ? pct(m.ret52) : "keine Daten" });

  // Bewertung über KGV (20 %)
  let va = null;
  if (m) va = (m.pe == null || m.pe <= 0) ? 3 : lerp(m.pe, [[8, 9], [15, 8], [25, 6.5], [40, 4.5], [80, 2.5], [150, 1]]);
  parts.push({ label: "Bewertung (KGV)", v: va, w: 0.20, txt: m ? (m.pe > 0 ? "KGV " + nf(m.pe, 1) : "kein Gewinn") : "keine Daten" });

  // Risiko (20 %)
  parts.push({ label: "Risiko", v: (6 - s.risk) * 2, w: 0.20, txt: `${s.risk}/5` });

  const have = parts.filter(p => p.v != null);
  if (!m) return { score: null, parts };
  const wsum = have.reduce((x, p) => x + p.w, 0);
  const raw = have.reduce((x, p) => x + p.v * p.w, 0) / wsum;
  return { score: clamp(Math.round(raw), 1, 10), parts };
}

function scoreLabel(n) {
  if (n == null) return "wird berechnet …";
  if (n >= 8) return "Investieren erwägen";
  if (n >= 6) return "Eher positiv";
  if (n >= 4) return "Neutral";
  return "Eher nicht investieren";
}
const scoreClass = n => n == null ? "" : n >= 7 ? "sc-high" : n >= 4 ? "sc-mid" : "sc-low";

function scoreHtml(n) {
  const bars = Array.from({ length: 10 }, (_, i) => `<i class="${n != null && i < n ? "on" : ""}"></i>`).join("");
  return `<div class="score ${scoreClass(n)}">
      <span class="score-num">${n == null ? "–" : n + "/10"}</span>
      <span class="score-bar" aria-hidden="true">${bars}</span>
      <span class="score-label">${scoreLabel(n)}</span>
    </div>`;
}

/* =========================================================
   Sortierung & Liste
   ========================================================= */
/* =========================================================
   Ausreisser – aussergewöhnliche Kursbewegungen und ihr Grund
   ========================================================= */
// Ab dieser Tagesveränderung (in %) gilt eine Bewegung als aussergewöhnlich – abhängig vom Risiko
const OUTLIER_PCT = [0, 3, 4, 5, 6, 8];
const isOutlier = s => { const c = quotes[s.t]?.dp; return c != null && Math.abs(c) >= OUTLIER_PCT[s.risk]; };
const etDate = ms => Market.nyParts(ms).date;
const shiftDate = (d, n) => { const x = new Date(d + "T12:00:00Z"); x.setUTCDate(x.getUTCDate() + n); return x.toISOString().slice(0, 10); };
const fmtDate = d => new Date(d + "T12:00:00Z").toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit", year: "numeric" });

// Gründe, an Stichworten in (englischen) Schlagzeilen erkannt
const REASONS = [
  ["Quartalszahlen / Prognose", /\b(earnings|results|quarter(ly)?|q[1-4]|revenue|sales|eps|profit|guidance|outlook|forecast)\b/],
  ["Analysten stufen hoch", /\b(upgrades?|upgraded|raises? (its )?(price )?target|outperform|overweight)\b/],
  ["Analysten stufen ab", /\b(downgrades?|downgraded|(cuts?|lowers?) (its )?(price )?target|underperform|underweight)\b/],
  ["Zulassung / Studie", /\b(fda|approv\w*|clinical|trial|study)\b/],
  ["Übernahme / Deal", /\b(acquir\w*|acquisition|merger|takeover|buyout|bid for)\b/],
  ["Klage / Ermittlung", /\b(lawsuit|sued|probe|investigation|antitrust|fined?|settlement|recall)\b/],
  ["Auftrag / Partnerschaft", /\b(contract|partnership|partners with|order|agreement|collaborat\w*)\b/],
  ["Management-Wechsel", /\b(ceo|cfo|resign\w*|steps? down|appoint\w*|succession)\b/],
  ["Kapitalmassnahme", /\b(offering|dilution|share sale|stock split|buyback|repurchase|dividend)\b/],
  ["Marktumfeld / Konjunktur", /\b(fed|interest rates?|inflation|tariffs?|jobs report|recession|sell-?off|broader market)\b/],
];
const MOVE_UP = /\b(soar\w*|surg\w*|jump\w*|rall\w*|climb\w*|spik\w*|skyrocket\w*|gain\w*|ris(e|es|ing)|higher|pops?)\b/;
const MOVE_DOWN = /\b(plung\w*|tumbl\w*|sink\w*|sank|slump\w*|drop\w*|fall\w*|fell|slid\w*|plummet\w*|crash\w*|lower|declin\w*)\b/;

const newsCache = {};
function getNews(t, from, to, priority = false) {
  const key = `${t}|${from}|${to}`;
  if (!newsCache[key]) {
    newsCache[key] = finnhub(`/company-news?symbol=${encodeURIComponent(t)}&from=${from}&to=${to}`, priority)
      .then(l => Array.isArray(l) ? l.filter(n => {
        if (!n.headline) return false;
        const d = etDate(n.datetime * 1000);
        return d >= shiftDate(from, -1) && d <= shiftDate(to, 1);
      }) : [])
      .catch(e => { delete newsCache[key]; onApiError(e); return null; });
  }
  return newsCache[key];
}

// ---------- Zusammenfassung «Warum?» ----------
// Fakten, die in (englischen) Schlagzeilen und Artikel-Zusammenfassungen erkannt werden.
// who: "co" = das Unternehmen hat …, "an" = Analysten haben …
const FACTS = [
  [/\b(beat|beats|tops?|topped|exceed\w*|surpass\w*)\b[^.]{0,40}\b(estimates?|expectations?|forecasts?|consensus)\b|better[- ]than[- ]expected/, "co", "die Erwartungen der Analysten übertroffen"],
  [/\b(miss(es|ed)?|fell short of|falls short of)\b[^.]{0,40}\b(estimates?|expectations?|forecasts?|consensus)\b|worse[- ]than[- ]expected/, "co", "die Erwartungen der Analysten verfehlt"],
  [/\brecord (revenue|sales|profit|quarter|earnings)\b/, "co", "Rekordzahlen gemeldet"],
  [/\b(rais\w*|boost\w*|lift\w*|hik\w*|increas\w*)\b[^.]{0,30}\b(guidance|outlook|forecast)\b/, "co", "die Prognose angehoben"],
  [/\b(cut\w*|lower\w*|slash\w*|reduc\w*|trim\w*)\b[^.]{0,30}\b(guidance|outlook|forecast)\b|\b(weak|disappointing|soft)\b (guidance|outlook|forecast)/, "co", "einen schwächeren Ausblick gegeben"],
  [/\bfda\b[^.]{0,30}\bapprov\w*|\bapprov\w*\b[^.]{0,30}\bfda\b/, "co", "eine Zulassung der US-Gesundheitsbehörde FDA erhalten"],
  [/\b(trial|study)\b[^.]{0,40}\b(fail\w*|halt\w*|disappoint\w*)\b/, "co", "einen Rückschlag bei einer Studie erlitten"],
  [/\b(trial|study)\b[^.]{0,40}\b(succe\w*|positive|met (its )?(primary )?endpoint)\b/, "co", "positive Studienergebnisse veröffentlicht"],
  [/\b(buyback|repurchase)\b/, "co", "einen Aktienrückkauf angekündigt"],
  [/\b(stock|share|secondary|public) offering\b|\bdilut\w*/, "co", "neue Aktien ausgegeben, was bestehende Anteile verwässert"],
  [/\bstock split\b/, "co", "einen Aktiensplit angekündigt"],
  [/\bdividend\b[^.]{0,20}\b(rais\w*|increas\w*|hik\w*)\b|\b(rais\w*|increas\w*|hik\w*)\b[^.]{0,20}\bdividend\b/, "co", "die Dividende erhöht"],
  [/\b(ceo|chief executive)\b[^.]{0,30}\b(resign\w*|steps? down|stepping down|depart\w*|ousted|fired)\b/, "co", "den Abgang des Chefs bekanntgegeben"],
  [/\b(lawsuit|sued|class action)\b/, "co", "mit einer Klage zu kämpfen"],
  [/\b(probe|investigation)\b/, "co", "mit Ermittlungen von Behörden zu tun"],
  [/\bupgrade[sd]?\b[^.]{0,40}\bto (buy|strong buy|outperform|overweight)\b/, "an", "die Aktie auf «Kaufen» hochgestuft"],
  [/\bupgrade[sd]?\b/, "an", "die Aktie hochgestuft"],
  [/\bdowngrade[sd]?\b[^.]{0,40}\bto (sell|underperform|underweight)\b/, "an", "die Aktie auf «Verkaufen» abgestuft"],
  [/\bdowngrade[sd]?\b/, "an", "die Aktie abgestuft"],
];
const CAT_TEXT = {
  "Quartalszahlen / Prognose": "Auslöser sind vermutlich die neuen Geschäftszahlen bzw. der Ausblick des Unternehmens",
  "Analysten stufen hoch": "Auslöser ist vermutlich eine positivere Einschätzung von Analysten",
  "Analysten stufen ab": "Auslöser ist vermutlich eine negativere Einschätzung von Analysten",
  "Zulassung / Studie": "Auslöser sind vermutlich Neuigkeiten zu einer Zulassung oder klinischen Studie",
  "Übernahme / Deal": "Auslöser sind vermutlich Nachrichten über eine Übernahme oder einen grösseren Deal",
  "Klage / Ermittlung": "Auslöser sind vermutlich rechtliche Probleme wie eine Klage oder Ermittlungen",
  "Auftrag / Partnerschaft": "Auslöser ist vermutlich ein neuer Auftrag oder eine Partnerschaft",
  "Management-Wechsel": "Auslöser ist vermutlich ein Wechsel in der Unternehmensführung",
  "Kapitalmassnahme": "Auslöser ist vermutlich eine Kapitalmassnahme (z. B. Aktienrückkauf, Dividende oder neue Aktien)",
  "Marktumfeld / Konjunktur": "Die Bewegung hängt vermutlich mit dem allgemeinen Marktumfeld zusammen (z. B. Zinsen, Zölle oder Konjunkturdaten)",
  "Unternehmensnachrichten": "Es gibt aktuelle Unternehmensnachrichten, die den Kurs bewegen",
};
const listDe = a => a.length <= 1 ? (a[0] || "") : a.slice(0, -1).join(", ") + " und " + a[a.length - 1];
const money = (n, unit) => n + " " + (/^b/i.test(unit) ? "Mrd." : "Mio.") + " $";

function buildReason(s, top, label, up) {
  if (!top.length) return "In den Nachrichten der letzten Tage findet sich kein klarer Auslöser.";
  const raw = top.map(x => x.n.headline + ". " + (x.n.summary || "")).join(" ");
  const low = raw.toLowerCase();
  const co = [], an = [];
  for (const [re, who, txt] of FACTS) {
    if (!re.test(low)) continue;
    const arr = who === "co" ? co : an;
    if (who === "an" && an.length) continue; // nur eine Analysten-Aussage
    if (!arr.includes(txt)) arr.push(txt);
  }
  let m;
  if ((m = low.match(/\b(revenue|sales)\b[^.]{0,25}?\b(rose|grew|jumped|increased|climbed|surged|up)\b[^.]{0,12}?(\d+(?:\.\d+)?)\s?%/))) co.push(`den Umsatz um ${m[3]} % gesteigert`);
  else if ((m = low.match(/\b(revenue|sales)\b[^.]{0,25}?\b(fell|declined|dropped|slipped|down)\b[^.]{0,12}?(\d+(?:\.\d+)?)\s?%/))) co.push(`einen Umsatzrückgang von ${m[3]} % gemeldet`);
  if ((m = raw.match(/\$\s?(\d+(?:\.\d+)?)\s?(billion|million|bn|b|m)\b[^.]{0,25}\b(contract|order|award|deal)\b/i))) co.push(`einen Auftrag bzw. Deal über ${money(m[1], m[2])} bekanntgegeben`);
  const acq = raw.match(/\b(?:to acquire|acquires|agreed to buy|agrees to buy|to buy)\s+([A-Z][\w&.'-]*(?:\s+[A-Z][\w&.'-]*){0,3})(?:[^.]{0,30}?\$\s?(\d+(?:\.\d+)?)\s?(billion|million|bn|b|m)\b)?/);
  const firm = raw.match(/\b([A-Z][A-Za-z&.]+(?:\s[A-Z][A-Za-z&.]+){0,2})\s(?:upgrades|downgrades|upgraded|downgraded)\b/);
  const target = low.match(/price target[^.]{0,30}?\$\s?(\d+(?:[.,]\d+)?)/);

  const parts = [];
  let lead = CAT_TEXT[label] || CAT_TEXT["Unternehmensnachrichten"];
  const name = s.n.replace(/\s+(A|Platforms|Technologies|Holding|Inc\.?)$/i, "");
  const sent = [];
  if (co.length) sent.push(`${name} hat ${listDe(co)}.`);
  if (an.length) {
    const who = firm && !firm[1].toLowerCase().startsWith(name.split(" ")[0].toLowerCase()) ? `${firm[1]} hat` : "Analysten haben";
    sent.push(`${who} ${an[0]}${target ? ` (Kursziel: ${target[1]} $)` : ""}.`);
  } else if (target) {
    sent.push(`Analysten nennen ein Kursziel von ${target[1]} $.`);
  }
  if (acq && !/^(the|a|an|its|their)\b/i.test(acq[1])) sent.push(`Es geht um eine Übernahme von ${acq[1]}${acq[2] ? ` für ${money(acq[2], acq[3])}` : ""}.`);
  parts.push(lead + (sent.length ? ": " + sent.join(" ") : "."));
  return parts.join(" ").replace(/:\s+(\S)/, (x, c) => ": " + c.toUpperCase());
}

function marketMedian() {
  const v = STOCKS.map(s => quotes[s.t]?.dp).filter(x => x != null).sort((a, b) => a - b);
  return v.length > 10 ? v[Math.floor(v.length / 2)] : null;
}

// Sucht die Schlagzeilen, die eine Bewegung am ehesten erklären, und baut eine Zusammenfassung
// ctx: { day, move, today, date, interval }
function explain(s, news, up, ctx = {}) {
  if (!news) return null;
  const first = s.n.split(/[\s(&]/)[0].toLowerCase();
  const tick = new RegExp("\\b" + s.t.replace(".", "\\.") + "\\b", "i");
  const top = news.map(n => {
    const head = n.headline.toLowerCase();
    const text = head + " " + String(n.summary || "").toLowerCase();
    const cat = REASONS.find(([, re]) => re.test(text));
    let sc = 0;
    if (cat) sc += 2;
    if ((up ? MOVE_UP : MOVE_DOWN).test(head)) sc += 3;
    else if ((up ? MOVE_DOWN : MOVE_UP).test(head)) sc -= 3; // Schlagzeile passt nicht zur Richtung
    if (/\bwhy\b/.test(head)) sc += 2;
    if (head.includes(first) || tick.test(n.headline)) sc += 2;
    if (ctx.day && etDate(n.datetime * 1000) === ctx.day) sc += 1;
    return { n, sc, cat: cat ? cat[0] : null };
  }).filter(x => x.sc >= 4).sort((a, b) => b.sc - a.sc || b.n.datetime - a.n.datetime).slice(0, 3);
  const label = (top.find(x => x.cat) || {}).cat || (top.length ? "Unternehmensnachrichten" : null);

  // Einleitung
  const amt = ctx.move != null ? nf(Math.abs(ctx.move), 1) + " %" : "";
  let intro;
  if (ctx.today) intro = `${s.n} ${up ? "steigt" : "fällt"} heute um ${amt} – deutlich stärker als für diese Aktie üblich.`;
  else if (ctx.interval === "1week") intro = `In der Woche ab dem ${fmtDate(ctx.date)} ${up ? "stieg" : "fiel"} ${s.n} um ${amt}.`;
  else if (ctx.interval === "1month") intro = `Im Monat ab dem ${fmtDate(ctx.date)} ${up ? "stieg" : "fiel"} ${s.n} um ${amt}.`;
  else intro = `Am ${fmtDate(ctx.date)} ${up ? "stieg" : "fiel"} ${s.n} um ${amt}.`;

  // Gesamtmarkt (nur heute bekannt)
  let mkt = "";
  const med = ctx.today ? marketMedian() : null;
  if (med != null) {
    const m = pct(med);
    if (up && med >= 1) mkt = `Auch der Gesamtmarkt ist heute fest (Median ${m}), was den Anstieg zusätzlich stützt.`;
    else if (!up && med <= -1) mkt = `Auch der Gesamtmarkt ist heute schwach (Median ${m}), was den Rückgang verstärkt.`;
    else if (Math.abs(med) < 0.7) mkt = `Der Gesamtmarkt bewegt sich kaum (Median ${m}) – die Bewegung ist also vor allem firmenspezifisch.`;
    if (!top.length && ((up && med >= 1) || (!up && med <= -1))) mkt += " Wahrscheinlich folgt die Aktie einfach dem Markt.";
  }

  const reason = top.length || ctx.today ? buildReason(s, top, label, up)
    : "In den Nachrichten rund um diesen Termin findet sich kein klarer Auslöser.";
  const best = top[0] && top[0].n;
  return {
    label, items: top.map(x => x.n), reason,
    summary: [intro, reason, mkt].filter(Boolean).join(" "),
    quoteSrc: best ? { text: shortText(best), source: best.source } : null,
  };
}

// Kurzfassung des wichtigsten Artikels (max. ~2 Sätze, Limit des Übersetzers: 500 Zeichen)
function shortText(n) {
  let t = String(n.summary || "").replace(/\s+/g, " ").trim();
  if (t.length < 40) return n.headline;
  const sents = t.split(/(?<=[.!?])\s+/);
  let out = "";
  for (const x of sents) { if ((out + " " + x).length > 380) break; out = (out + " " + x).trim(); }
  return (out || t.slice(0, 380) + " …");
}

// Automatische Übersetzung EN → DE (kostenlos über MyMemory, ohne Schlüssel)
const trCache = recall("sh_tr_v1", 7 * DAY) || {};
async function translate(text) {
  if (trCache[text]) return trCache[text];
  try {
    const ctl = new AbortController();
    const timer = setTimeout(() => ctl.abort(), 6000);
    const r = await fetch(`https://api.mymemory.translated.net/get?langpair=${encodeURIComponent("en|de")}&q=${encodeURIComponent(text)}`, { signal: ctl.signal });
    clearTimeout(timer);
    const j = await r.json();
    const out = j && Number(j.responseStatus) === 200 && j.responseData && j.responseData.translatedText;
    if (!out || /MYMEMORY WARNING|QUERY LENGTH LIMIT|INVALID/i.test(out)) return null;
    const ta = document.createElement("textarea");
    ta.innerHTML = out; // HTML-Entities wie &#39; auflösen (wird danach wieder maskiert)
    trCache[text] = ta.value;
    store("sh_tr_v1", trCache);
    return ta.value;
  } catch (e) { return null; }
}
async function withTranslation(res) {
  if (!res || !res.quoteSrc) return res;
  const de = await translate(res.quoteSrc.text);
  res.quote = { text: de || res.quoteSrc.text, de: !!de, source: res.quoteSrc.source };
  return res;
}

function whyHtml(res) {
  if (res === undefined) return `<p class="muted why-p">Grund wird gesucht …</p>`;
  if (res === null) return `<p class="muted why-p">Nachrichten konnten nicht geladen werden.</p>`;
  if (res.tooOld) return `<p class="muted why-p">Nachrichten älter als ein Jahr sind im Gratis-Plan nicht verfügbar.</p>`;
  const quote = res.quote ? `<blockquote class="why-quote">${esc(res.quote.text)}
      <span class="src">– ${esc(res.quote.source)}${res.quote.de ? ", automatisch übersetzt" : " (Englisch)"}</span></blockquote>` : "";
  if (!res.items.length) return `<p class="why-sum">${esc(res.summary)}</p>`;
  return `<p class="why-sum">${esc(res.summary)}</p>${quote}
    <div class="why-label">Quellen · Kategorie: ${esc(res.label)}</div>
    <ul class="why-list">${res.items.map(n => `<li><a href="${esc(safeUrl(n.url))}" target="_blank" rel="noopener">${esc(n.headline)}</a>
      <span class="src">${esc(n.source)} · ${new Date(n.datetime * 1000).toLocaleDateString("de-CH")}</span></li>`).join("")}</ul>`;
}

// Heutige Ausreisser
const todayWhy = {};
const outlierKey = s => s.t + "|" + etDate(((quotes[s.t] && quotes[s.t].t) || Date.now() / 1000) * 1000);
const todayList = () => STOCKS.filter(isOutlier).sort((a, b) => Math.abs(quotes[b.t].dp) - Math.abs(quotes[a.t].dp));

function loadTodayWhy(s, priority = false) {
  const key = outlierKey(s);
  if (key in todayWhy) return;
  todayWhy[key] = undefined;
  const day = key.split("|")[1];
  const up = quotes[s.t].dp > 0;
  getNews(s.t, shiftDate(day, -2), day, priority)
    .then(news => withTranslation(explain(s, news, up, { day, move: quotes[s.t].dp, today: true })))
    .then(res => {
    todayWhy[key] = res;
    if (res === null) delete todayWhy[key]; // später nochmals versuchen
    renderToday();
    if (current === s) fillWhy(s);
  });
}
let todayTimer = 0;
function renderTodaySoon() { if (!todayTimer) todayTimer = setTimeout(() => { todayTimer = 0; renderToday(); }, 300); }
function updateTodayOutliers() { todayList().slice(0, 8).forEach(s => loadTodayWhy(s, true)); renderToday(); }

function renderToday() {
  const box = $("today");
  const moves = STOCKS.map(s => quotes[s.t]?.dp).filter(v => v != null).sort((a, b) => a - b);
  if (!moves.length) { box.hidden = true; return; }
  box.hidden = false;
  const list = todayList();
  const med = moves[Math.floor(moves.length / 2)];
  const mkt = `Median aller ${moves.length} Aktien: <span class="${med >= 0 ? "pos" : "neg"}">${pct(med)}</span>`;
  const short = res => {
    if (res === undefined) return `<span class="muted">Grund wird gesucht …</span>`;
    if (!res) return `<span class="muted">Nachrichten konnten nicht geladen werden</span>`;
    if (!res.items.length) return `<span class="muted">${esc(res.reason)}</span>`;
    const n = res.items[0];
    return `<div class="tr-reason"><b>${esc(res.label)}</b> – ${esc(res.reason.includes(": ") ? res.reason.slice(res.reason.indexOf(": ") + 2) : res.reason)}</div>
      <div class="tr-src"><a href="${esc(safeUrl(n.url))}" target="_blank" rel="noopener">${esc(n.headline)}</a> · ${esc(n.source)}</div>`;
  };
  box.innerHTML = `
    <div class="today-head">
      <h2>Auffällige Kursbewegungen heute <span class="live"><span class="ind"></span>LIVE</span></h2>
      <span class="sub">${list.length ? list.length + (list.length === 1 ? " Ausreisser" : " Ausreisser") : "Keine aussergewöhnlichen Bewegungen"} · ${mkt}</span>
    </div>
    ${list.slice(0, 8).map(s => {
      const c = quotes[s.t].dp;
      return `<div class="today-row" data-t="${esc(s.t)}" tabindex="0" role="button">
        <span class="tr-name"><span class="sym">${esc(s.t)}</span><span class="cname">${esc(s.n)}</span></span>
        <span class="tr-chg ${c >= 0 ? "pos" : "neg"}"><span>${pct(c)}</span></span>
        <div class="tr-why">${short(todayWhy[outlierKey(s)])}</div>
      </div>`;
    }).join("")}
    ${list.length > 8 ? `<div class="today-more muted">… und ${list.length - 8} weitere (Sortierung «Tagesgewinner» / «Tagesverlierer»)</div>` : ""}`;
}
$("today").addEventListener("click", e => {
  if (e.target.closest("a")) return;
  const row = e.target.closest(".today-row"); if (row) openDetail(row.dataset.t);
});
$("today").addEventListener("keydown", e => {
  const row = e.target.closest(".today-row");
  if (row && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openDetail(row.dataset.t); }
});

const price = s => quotes[s.t]?.c ?? null;
const chg = s => quotes[s.t]?.dp ?? null;
const div = s => metrics[s.t]?.div ?? null;
const cap = s => metrics[s.t]?.cap ?? null;
const score = s => scoreOf(s).score;
const byName = (a, b) => a.n.localeCompare(b.n, "de");
const num = (f, dir) => (a, b) => {
  const x = f(a), y = f(b);
  if (x == null && y == null) return byName(a, b);
  if (x == null) return 1;
  if (y == null) return -1;
  return dir * (x - y) || byName(a, b);
};

const SORTS = {
  upcoming:  { filter: s => s.tags.includes("up"), cmp: num(score, -1) },
  highrisk:  { filter: s => s.tags.includes("hr") || s.risk >= 5, cmp: num(score, -1) },
  safe:      { cmp: (a, b) => a.risk - b.risk || num(score, -1)(a, b) },
  scoreHigh: { cmp: num(score, -1) },
  scoreLow:  { cmp: num(score, 1) },
  gainers:   { cmp: num(chg, -1) },
  losers:    { cmp: num(chg, 1) },
  az:        { cmp: byName },
  za:        { cmp: (a, b) => byName(b, a) },
  divHigh:   { cmp: num(div, -1) },
  divLow:    { cmp: num(div, 1) },
  priceHigh: { cmp: num(price, -1) },
  priceLow:  { cmp: num(price, 1) },
  capHigh:   { cmp: num(cap, -1) },
  riskHigh:  { cmp: (a, b) => b.risk - a.risk || byName(a, b) },
};

const EXCHANGES = [["Alle", "Alle"], ["NASDAQ", "NASDAQ"], ["NYSE", "NYSE"], ["OTC", "OTC"]];
let exchange = "Alle";
// Gleitende Tabs (Uiverse.io by Pradeepsaranbishnoi): die Pille gleitet zum aktiven Knopf
function buildSeg(el, items, active) {
  el.innerHTML = items.map(([k, l]) => `<button type="button" data-k="${k}" class="${k === active ? "active" : ""}">${l}</button>`).join("") +
    `<span class="glider" aria-hidden="true"></span>`;
  el.classList.add("no-anim");
  syncGlider(el);
  requestAnimationFrame(() => requestAnimationFrame(() => el.classList.remove("no-anim")));
}
function setSeg(el, key) {
  el.querySelectorAll("button").forEach(b => b.classList.toggle("active", b.dataset.k === key));
  syncGlider(el);
}
function syncGlider(el) {
  const b = el.querySelector("button.active"), g = el.querySelector(".glider");
  if (!b || !g) return;
  el.style.setProperty("--gx", b.offsetLeft + "px");
  el.style.setProperty("--gw", b.offsetWidth + "px");
}
window.addEventListener("resize", () => document.querySelectorAll(".seg").forEach(syncGlider));
if (document.fonts) document.fonts.ready.then(() => document.querySelectorAll(".seg").forEach(syncGlider));

function renderExchanges() { buildSeg($("exchanges"), EXCHANGES, exchange); }
$("exchanges").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  exchange = b.dataset.k; setSeg($("exchanges"), exchange); render();
});

let renderQueued = false;
function scheduleRender() {
  if (renderQueued) return;
  renderQueued = true;
  requestAnimationFrame(() => { renderQueued = false; render(); });
}

const hue = t => [...t].reduce((a, c) => (a * 31 + c.charCodeAt(0)) % 360, 7);
const badLogos = new Set();
window.SH_badLogo = t => { badLogos.add(t); };
function avatarHtml(s) {
  const p = profiles[s.t];
  const initials = esc(s.t.replace(/[^A-Z]/g, "").slice(0, 3));
  const img = p && p.logo && !badLogos.has(s.t)
    ? `<img class="av-img" src="${esc(safeUrl(p.logo))}" alt="" loading="lazy" onerror="SH_badLogo(this.closest('.card')?.dataset.t);this.remove()">` : "";
  return `<span class="avatar" style="--h:${hue(s.t)}">${initials}${img}</span>`;
}

function cardHtml(s, i = 0) {
  const q = quotes[s.t], m = metrics[s.t];
  const p = q ? q.c : null, c = q ? q.dp : null;
  const cls = c == null ? "muted" : c >= 0 ? "pos" : "neg";
  const d = m ? m.div : null;
  const { score: sc } = scoreOf(s);
  const flags = [
    s.tags.includes("up") ? '<span class="flag up">Up and Coming</span>' : "",
    s.tags.includes("hr") ? '<span class="flag hr">High Risk</span>' : "",
    d != null && d >= 4 ? '<span class="flag dv">Dividende</span>' : "",
    isOutlier(s) ? '<span class="flag ol">Ausreisser</span>' : "",
  ].join("");
  return `
  <article class="card" tabindex="0" role="button" data-t="${esc(s.t)}" style="--i:${Math.min(i, 18)}" aria-label="${esc(s.n)} – Details öffnen">
    <div class="card-head">
      <div class="sym-wrap">
        ${avatarHtml(s)}
        <div style="min-width:0">
          <div class="sym">${esc(s.t)}</div>
          <div class="cname" title="${esc(s.n)}">${esc(s.n)}</div>
        </div>
      </div>
      <div class="px">
        <div class="px-val">${p == null ? (FINNHUB_KEY ? `<span class="skel"></span>` : `<span class="muted">–</span>`) : usd(p)}</div>
        <div class="px-chg ${cls}">${c == null ? "&nbsp;" : pct(c)}</div>
      </div>
    </div>
    ${scoreHtml(sc)}
    <dl class="kv">
      <div><dt>in CHF</dt><dd>${p == null ? "–" : chf(p * usdChf)}</dd></div>
      <div><dt>Dividende</dt><dd>${d == null ? "–" : d > 0 ? nf(d, 2) + " %" : "keine"}</dd></div>
      <div><dt>Risiko</dt><dd>${s.risk}/5</dd></div>
    </dl>
    <div class="card-foot">
      <span>${esc(s.ex)} · ${esc(s.s)}</span>
      <span class="flags">${flags}</span>
    </div>
  </article>`;
}

let lastSig = "", animTimer = null;
const prevPx = {};
function render() {
  const mode = SORTS[$("sort").value];
  const q = $("search").value.trim().toLowerCase();
  const list = STOCKS
    .filter(s => exchange === "Alle" || s.ex === exchange)
    .filter(s => !mode.filter || mode.filter(s))
    .filter(s => !q || s.n.toLowerCase().includes(q) || s.t.toLowerCase().includes(q))
    .sort(mode.cmp);
  $("count").textContent = `${list.length} ${list.length === 1 ? "Aktie" : "Aktien"}`;
  const grid = $("grid");
  if (!list.length) { grid.innerHTML = `<p class="empty">Keine Aktien gefunden.</p>`; lastSig = ""; renderToday(); return; }
  const sig = list.map(s => s.t).join(",");
  if (sig === lastSig && grid.children.length === list.length) {
    // gleiche Reihenfolge: Karten an Ort und Stelle aktualisieren (keine neue Einblend-Animation)
    const tpl = document.createElement("template");
    tpl.innerHTML = list.map((s, i) => cardHtml(s, i)).join("");
    [...grid.children].forEach((el, i) => {
      const n = tpl.content.children[i];
      if (n && el.innerHTML !== n.innerHTML) el.innerHTML = n.innerHTML;
    });
  } else {
    lastSig = sig;
    grid.classList.add("animate");
    grid.innerHTML = list.map((s, i) => cardHtml(s, i)).join("");
    clearTimeout(animTimer);
    animTimer = setTimeout(() => grid.classList.remove("animate"), 1600);
  }
  // Kurs hat sich geändert → kurz aufblitzen
  for (const el of grid.children) {
    const t = el.dataset.t, q = quotes[t];
    if (!t || !q) continue;
    if (prevPx[t] != null && q.c !== prevPx[t]) {
      el.classList.remove("flash-up", "flash-down");
      void el.offsetWidth;
      el.classList.add(q.c > prevPx[t] ? "flash-up" : "flash-down");
    }
    prevPx[t] = q.c;
  }
  renderToday();
}

function updateMeta() {
  $("updated").textContent = lastUpdate
    ? "Kurse aktualisiert " + (new Date().toDateString() === lastUpdate.toDateString() ? "" : lastUpdate.toLocaleDateString("de-CH") + " ") + lastUpdate.toLocaleTimeString("de-CH", { hour: "2-digit", minute: "2-digit" })
    : FINNHUB_KEY ? "Kurse werden geladen …" : "";
}

$("sort").addEventListener("change", render);
$("search").addEventListener("input", render);
$("grid").addEventListener("pointermove", e => {
  const c = e.target.closest(".card"); if (!c) return;
  const r = c.getBoundingClientRect();
  c.style.setProperty("--mx", (e.clientX - r.left) + "px");
  c.style.setProperty("--my", (e.clientY - r.top) + "px");
});
$("grid").addEventListener("click", e => {
  const c = e.target.closest(".card"); if (c) openDetail(c.dataset.t);
});
$("grid").addEventListener("keydown", e => {
  if ((e.key === "Enter" || e.key === " ") && e.target.classList.contains("card")) { e.preventDefault(); openDetail(e.target.dataset.t); }
});

/* =========================================================
   Börsenstatus & Uhr
   ========================================================= */
const chTime = new Intl.DateTimeFormat("de-CH", { timeZone: "Europe/Zurich", hour: "2-digit", minute: "2-digit" });
const chDay = new Intl.DateTimeFormat("de-CH", { timeZone: "Europe/Zurich", weekday: "short" });
const nyTime = new Intl.DateTimeFormat("de-CH", { timeZone: "America/New_York", hour: "2-digit", minute: "2-digit" });
const chDate = new Intl.DateTimeFormat("en-CA", { timeZone: "Europe/Zurich" });

function whenText(ms) {
  const sameDay = chDate.format(new Date(ms)) === chDate.format(new Date());
  return (sameDay ? "" : chDay.format(new Date(ms)) + " ") + chTime.format(new Date(ms));
}

function renderMarkets() {
  const now = Date.now();
  $("markets").innerHTML = ["NASDAQ", "NYSE", "OTC"].map(ex => {
    const s = Market.session(ex, now);
    const n = Market.nextChange(ex, now);
    const next = n ? (s === "closed"
      ? `Öffnet ${whenText(n.at)} (${Market.LABELS[n.to]})`
      : `Bis ${whenText(n.at)} · danach ${Market.LABELS[n.to]}`) : "";
    return `<div class="mkt s-${s}">
      <div class="mkt-head"><span class="ind"></span><span class="mkt-name">${ex}</span><span class="mkt-state">${Market.LABELS[s]}</span></div>
      <div class="mkt-next">${next} <span title="Schweizer Zeit">(CH-Zeit)</span></div>
    </div>`;
  }).join("");
  $("clock").innerHTML = `Zürich ${chTime.format(new Date(now))}<br>New York ${nyTime.format(new Date(now))}`;
}

/* =========================================================
   Theme
   ========================================================= */
// Schalter: Uiverse.io by Galahhad. Der Wechsel breitet sich als Kreis vom Schalter aus (View Transitions API).
const themeToggle = $("themeToggle");
themeToggle.checked = document.documentElement.dataset.theme === "dark";
themeToggle.addEventListener("change", () => {
  const next = themeToggle.checked ? "dark" : "light";
  const apply = () => {
    document.documentElement.dataset.theme = next;
    try { localStorage.setItem("sh_theme", next); } catch (e) {}
    if (chart) applyChartTheme();
  };
  const reduce = window.matchMedia("(prefers-reduced-motion: reduce)").matches;
  if (!document.startViewTransition || reduce) { apply(); return; }
  const r = themeToggle.closest(".theme-switch").getBoundingClientRect();
  const x = r.left + r.width / 2, y = r.top + r.height / 2;
  const radius = Math.hypot(Math.max(x, innerWidth - x), Math.max(y, innerHeight - y));
  // kurz warten, damit die Sonne/Mond-Animation des Schalters startet
  setTimeout(() => {
    document.startViewTransition(apply).ready.then(() => {
      document.documentElement.animate(
        { clipPath: [`circle(0px at ${x}px ${y}px)`, `circle(${radius}px at ${x}px ${y}px)`] },
        { duration: 700, easing: "cubic-bezier(.4, 0, .2, 1)", pseudoElement: "::view-transition-new(root)" });
    }).catch(() => {});
  }, 120);
});

/* =========================================================
   Detailansicht
   ========================================================= */
let current = null;
let chart = null, mainSeries = null, volSeries = null, smaSeries = null;
let range = "6M", ctype = "candle";
const candleCache = {};

const RANGES = [
  { k: "1D", l: "1T", interval: "5min", size: 160, intraday: true, lastDay: true },
  { k: "5D", l: "1W", interval: "30min", size: 70, intraday: true },
  { k: "1M", l: "1M", interval: "1day", size: 23 },
  { k: "6M", l: "6M", interval: "1day", size: 128 },
  { k: "1Y", l: "1J", interval: "1day", size: 252 },
  { k: "5Y", l: "5J", interval: "1week", size: 262 },
  { k: "MAX", l: "Max", interval: "1month", size: 600 },
];
const CTYPES = [["candle", "Kerzen"], ["bar", "OHLC"], ["line", "Linie"], ["area", "Fläche"]];

function renderChartTools() {
  if (!$("ranges").querySelector(".glider")) {
    buildSeg($("ranges"), RANGES.map(r => [r.k, r.l]), range);
    buildSeg($("ctypes"), CTYPES, ctype);
  } else {
    setSeg($("ranges"), range); setSeg($("ctypes"), ctype);
  }
}
$("ranges").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  range = b.dataset.k; setSeg($("ranges"), range); loadChart();
});
$("ctypes").addEventListener("click", e => {
  const b = e.target.closest("button"); if (!b) return;
  ctype = b.dataset.k; setSeg($("ctypes"), ctype); drawChart();
});
$("volToggle").addEventListener("change", drawChart);
$("smaToggle").addEventListener("change", drawChart);

function cssVar(n) { return getComputedStyle(document.documentElement).getPropertyValue(n).trim(); }

function ensureChart() {
  if (chart || !window.LightweightCharts) return;
  chart = LightweightCharts.createChart($("chart"), {
    autoSize: true,
    rightPriceScale: { borderVisible: false },
    timeScale: { borderVisible: false, rightOffset: 2 },
    crosshair: { mode: LightweightCharts.CrosshairMode.Normal },
    localization: { locale: "de-CH" },
  });
  chart.subscribeClick(p => {
    const o = p && p.time != null && chartOutliers.find(x => x.time === p.time);
    if (o) showChartWhy(o);
  });
  applyChartTheme();
}
function applyChartTheme() {
  if (!chart) return;
  chart.applyOptions({
    layout: { background: { type: "solid", color: cssVar("--surface") }, textColor: cssVar("--muted"), fontFamily: "Inter, system-ui, sans-serif" },
    grid: { vertLines: { color: cssVar("--border") }, horzLines: { color: cssVar("--border") } },
  });
  drawChart();
}

function chartMsg(text) {
  const el = $("chartMsg");
  if (text === "Lädt …") {
    // Balken-Loader: Uiverse.io by NlghtM4re
    el.innerHTML = `<div class="loader"><div class="loader-inner">${'<div class="loader-block"></div>'.repeat(16)}</div><div class="loader-text">Kursverlauf wird geladen …</div></div>`;
  } else {
    el.textContent = text || "";
  }
  el.style.display = text ? "grid" : "none";
}

async function fetchCandles(t, r) {
  const key = t + "|" + r.k;
  const hit = candleCache[key];
  if (hit && Date.now() - hit.time < (r.intraday ? 5 * 60000 : 6 * 3600000)) return hit.data;
  const url = `https://api.twelvedata.com/time_series?symbol=${encodeURIComponent(t)}&interval=${r.interval}` +
              `&outputsize=${r.size}&order=asc&apikey=${encodeURIComponent(TD_KEY)}`;
  const j = await (await fetch(url)).json();
  if (j.status === "error") throw new Error(j.code === 429 ? "limit" : "nodata");
  let rows = (j.values || []).map(v => ({
    time: Math.floor(Date.parse(v.datetime.replace(" ", "T") + (v.datetime.length > 10 ? "" : "T00:00:00") + "Z") / 1000),
    open: +v.open, high: +v.high, low: +v.low, close: +v.close, volume: +v.volume || 0,
  })).filter(x => isFinite(x.close));
  if (r.lastDay && rows.length) {
    const lastDay = new Date(rows[rows.length - 1].time * 1000).toISOString().slice(0, 10);
    rows = rows.filter(x => new Date(x.time * 1000).toISOString().slice(0, 10) === lastDay);
  }
  candleCache[key] = { time: Date.now(), data: rows };
  return rows;
}

let candles = [];
let chartReq = 0;
let chartOutliers = [];

// Tage/Wochen mit aussergewöhnlicher Bewegung (> 3 Standardabweichungen und Mindestgrösse)
function findOutliers(rows, r) {
  if (r.intraday || rows.length < 10) return [];
  const rets = rows.slice(1).map((c, i) => ({ time: c.time, ret: (c.close / rows[i].close - 1) * 100 }));
  const mean = rets.reduce((a, x) => a + x.ret, 0) / rets.length;
  const sd = Math.sqrt(rets.reduce((a, x) => a + (x.ret - mean) ** 2, 0) / rets.length);
  const minPct = r.interval === "1day" ? 4 : r.interval === "1week" ? 8 : 15;
  return rets.filter(x => Math.abs(x.ret) >= Math.max(3 * sd, minPct))
    .sort((a, b) => Math.abs(b.ret) - Math.abs(a.ret)).slice(0, 8)
    .sort((a, b) => a.time - b.time)
    .map(x => ({ ...x, date: new Date(x.time * 1000).toISOString().slice(0, 10), interval: r.interval }));
}

function renderOutlierList() {
  const el = $("dOutliers");
  if (!chartOutliers.length) { el.hidden = true; return; }
  el.hidden = false;
  const unit = { "1day": "", "1week": " (Woche)", "1month": " (Monat)" };
  el.innerHTML = `<div class="ol-head">Ausreisser in diesem Zeitraum <span class="muted">– Pfeil im Chart oder Datum anklicken</span></div>
    <div class="ol-list">${chartOutliers.map((o, i) =>
      `<button type="button" class="ol-btn" data-i="${i}">${fmtDate(o.date)}${unit[o.interval] || ""} <b class="${o.ret >= 0 ? "pos" : "neg"}">${pct(o.ret)}</b></button>`).join("")}</div>`;
}
$("dOutliers").addEventListener("click", e => {
  const b = e.target.closest(".ol-btn"); if (b) showChartWhy(chartOutliers[+b.dataset.i]);
});

async function showChartWhy(o) {
  const s = current; if (!s || !o) return;
  document.querySelectorAll(".ol-btn").forEach(b => b.classList.toggle("active", chartOutliers[+b.dataset.i] === o));
  const el = $("dOutlierWhy");
  el.hidden = false;
  el.className = "why-box " + (o.ret >= 0 ? "up" : "down");
  const span = o.interval === "1day" ? [-1, 0] : o.interval === "1week" ? [-1, 6] : [0, 30];
  const from = shiftDate(o.date, span[0]), to = shiftDate(o.date, span[1]);
  const title = `<div class="why-title">${fmtDate(o.date)}: <span class="${o.ret >= 0 ? "pos" : "neg"}">${pct(o.ret)}</span></div>`;
  if (to < shiftDate(etDate(Date.now()), -365)) { el.innerHTML = title + whyHtml({ tooOld: true }); return; }
  el.innerHTML = title + whyHtml(undefined);
  const news = await getNews(s.t, from, to, true);
  if (current !== s) return;
  const res = await withTranslation(explain(s, news, o.ret > 0, { day: o.interval === "1day" ? o.date : null, move: o.ret, date: o.date, interval: o.interval }));
  if (current !== s) return;
  el.innerHTML = title + whyHtml(res);
}

function fillWhy(s) {
  const el = $("dWhy");
  if (!isOutlier(s)) { el.hidden = true; return; }
  const c = quotes[s.t].dp;
  loadTodayWhy(s, true);
  el.hidden = false;
  el.className = "why-box " + (c >= 0 ? "up" : "down");
  el.innerHTML = `<div class="why-title">Aussergewöhnliche Bewegung heute: <span class="${c >= 0 ? "pos" : "neg"}">${pct(c)}</span></div>` +
    whyHtml(todayWhy[outlierKey(s)]);
}
async function loadChart() {
  if (!current) return;
  const r = RANGES.find(x => x.k === range);
  const req = ++chartReq;
  if (!window.LightweightCharts) { chartMsg("Die Chart-Bibliothek konnte nicht geladen werden."); return; }
  ensureChart();
  if (!TD_KEY) {
    candles = []; drawChart();
    chartMsg("Für Charts wird ein kostenloser Twelve-Data-Schlüssel benötigt (in config.js eintragen).");
    return;
  }
  chartMsg("Lädt …");
  try {
    const rows = await fetchCandles(current.t, r);
    if (req !== chartReq) return;
    candles = rows;
    chartOutliers = findOutliers(rows, r);
    renderOutlierList();
    drawChart();
    chartMsg(rows.length ? "" : "Keine Kursdaten für diesen Zeitraum.");
  } catch (e) {
    if (req !== chartReq) return;
    candles = []; drawChart();
    chartMsg(e.message === "limit"
      ? "Abruflimit erreicht (8 pro Minute). Bitte in einer Minute erneut versuchen."
      : "Für dieses Wertpapier sind keine historischen Daten verfügbar.");
  }
  const intr = r.intraday ? "Zeiten in New Yorker Zeit (ET). " : "";
  $("chartNote").textContent = intr + "Historische Kurse: Twelve Data. Haupthandel ohne Vor-/Nachbörse.";
}

function drawChart() {
  if (!chart) return;
  for (const s of [mainSeries, volSeries, smaSeries]) if (s) chart.removeSeries(s);
  mainSeries = volSeries = smaSeries = null;
  if (!candles.length) return;
  const r = RANGES.find(x => x.k === range);
  const up = cssVar("--pos"), down = cssVar("--neg"), acc = cssVar("--accent");
  chart.applyOptions({ timeScale: { timeVisible: !!r.intraday, secondsVisible: false } });

  if (ctype === "candle") {
    mainSeries = chart.addCandlestickSeries({ upColor: up, downColor: down, wickUpColor: up, wickDownColor: down, borderVisible: false });
    mainSeries.setData(candles.map(({ time, open, high, low, close }) => ({ time, open, high, low, close })));
  } else if (ctype === "bar") {
    mainSeries = chart.addBarSeries({ upColor: up, downColor: down, thinBars: false });
    mainSeries.setData(candles.map(({ time, open, high, low, close }) => ({ time, open, high, low, close })));
  } else if (ctype === "line") {
    mainSeries = chart.addLineSeries({ color: acc, lineWidth: 2 });
    mainSeries.setData(candles.map(c => ({ time: c.time, value: c.close })));
  } else {
    mainSeries = chart.addAreaSeries({ lineColor: acc, lineWidth: 2, topColor: acc + "55", bottomColor: acc + "05" });
    mainSeries.setData(candles.map(c => ({ time: c.time, value: c.close })));
  }
  if (chartOutliers.length) {
    mainSeries.setMarkers(chartOutliers.map(o => ({
      time: o.time, position: o.ret >= 0 ? "belowBar" : "aboveBar", color: o.ret >= 0 ? up : down,
      shape: o.ret >= 0 ? "arrowUp" : "arrowDown", text: (o.ret > 0 ? "+" : "") + Math.round(o.ret) + "%",
    })));
  }
  mainSeries.priceScale().applyOptions({ scaleMargins: { top: 0.08, bottom: $("volToggle").checked ? 0.24 : 0.06 } });

  if ($("volToggle").checked && candles.some(c => c.volume)) {
    volSeries = chart.addHistogramSeries({ priceFormat: { type: "volume" }, priceScaleId: "vol", lastValueVisible: false, priceLineVisible: false });
    volSeries.priceScale().applyOptions({ scaleMargins: { top: 0.8, bottom: 0 } });
    volSeries.setData(candles.map(c => ({ time: c.time, value: c.volume, color: (c.close >= c.open ? up : down) + "66" })));
  }
  if ($("smaToggle").checked && candles.length > 20) {
    const pts = [];
    let sum = 0;
    candles.forEach((c, i) => {
      sum += c.close;
      if (i >= 20) sum -= candles[i - 20].close;
      if (i >= 19) pts.push({ time: c.time, value: sum / 20 });
    });
    smaSeries = chart.addLineSeries({ color: cssVar("--warn"), lineWidth: 1.5, lastValueVisible: false, priceLineVisible: false, crosshairMarkerVisible: false });
    smaSeries.setData(pts);
  }
  chart.timeScale().fitContent();
}

function fillHeader(s) {
  const q = quotes[s.t];
  $("dName").textContent = s.n;
  $("dSub").textContent = `${s.t} · ${s.ex} · ${s.from} · ${s.s}`;
  $("dPrice").textContent = q ? usd(q.c) : "–";
  $("dChg").innerHTML = q
    ? `<span class="${q.dp >= 0 ? "pos" : "neg"}">${q.d > 0 ? "+" : ""}${nf(q.d, 2)} (${pct(q.dp)})</span> <span class="muted">· ${chf(q.c * usdChf)}</span>`
    : "";
}

function fillFacts(s) {
  const q = quotes[s.t] || {}, m = metrics[s.t] || {};
  const rows = [
    ["Eröffnung", usd(q.o)], ["Vortag", usd(q.pc)],
    ["Tageshoch", usd(q.h)], ["Tagestief", usd(q.l)],
    ["52 W. Hoch", usd(m.hi52)], ["52 W. Tief", usd(m.lo52)],
    ["52 W. Perf.", pct(m.ret52)], ["Börsenwert", capText(m.cap)],
    ["KGV", m.pe > 0 ? nf(m.pe, 1) : "–"], ["Gewinn/Aktie", m.eps != null ? usd(m.eps) : "–"],
    ["Dividende", m.div != null ? (m.div > 0 ? nf(m.div, 2) + " %" : "keine") : "–"], ["Beta", m.beta != null ? nf(m.beta, 2) : "–"],
  ];
  $("dFacts").innerHTML = rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("");
}

function fillScore(s) {
  const { score: sc, parts } = scoreOf(s);
  $("dScore").innerHTML = scoreHtml(sc);
  $("dBreakdown").innerHTML = parts.map(p => `
    <div class="bd-row">
      <span>${p.label} <span class="muted">· ${esc(p.txt)}</span></span>
      <span class="bd-track"><span class="bd-fill" style="width:${p.v == null ? 0 : p.v * 10}%"></span></span>
      <span class="val">${p.v == null ? "–" : nf(p.v, 1)}</span>
    </div>`).join("");
}

function fillRecs(s) {
  const r = recs[s.t];
  if (r === undefined) { $("dRecs").innerHTML = `<p class="muted">Lädt …</p>`; return; }
  const total = r ? r.strongBuy + r.buy + r.hold + r.sell + r.strongSell : 0;
  if (!total) { $("dRecs").innerHTML = `<p class="muted">Keine Analystenbewertungen verfügbar.</p>`; return; }
  const segs = [
    ["Starker Kauf", r.strongBuy, "#0b6b34"], ["Kauf", r.buy, "#3fa463"], ["Halten", r.hold, "#9aa1ab"],
    ["Verkauf", r.sell, "#e0787d"], ["Starker Verkauf", r.strongSell, "#a91d24"],
  ];
  const period = r.period ? new Date(r.period).toLocaleDateString("de-CH", { month: "long", year: "numeric" }) : "";
  $("dRecs").innerHTML = `
    <div class="recs-bar">${segs.filter(x => x[1]).map(([l, v, c]) =>
      `<span style="width:${v / total * 100}%;background:${c}" title="${l}: ${v}">${v / total >= .08 ? v : ""}</span>`).join("")}</div>
    <div class="recs-legend">${segs.map(([l, v, c]) => `<span><i style="background:${c}"></i>${l}: ${v}</span>`).join("")}</div>
    <p class="bd-note">${total} Analysten${period ? " · Stand " + period : ""}</p>`;
}

async function fillProfile(s) {
  $("dAbout").textContent = s.txt;
  const render = p => {
    if (p && p.logo) { $("dLogo").onerror = () => { $("dLogo").style.display = "none"; }; $("dLogo").src = safeUrl(p.logo); $("dLogo").style.display = "block"; }
    const rows = [
      ["Herkunft", esc(s.from)], ["Branche", esc((p && p.finnhubIndustry) || s.s)],
      ["Börsengang", p && p.ipo ? new Date(p.ipo).toLocaleDateString("de-CH") : "–"],
      ["Website", p && p.weburl ? `<a href="${esc(safeUrl(p.weburl))}" target="_blank" rel="noopener">${esc(p.weburl.replace(/^https?:\/\/(www\.)?/, "").replace(/\/$/, ""))}</a>` : "–"],
    ];
    $("dProfile").innerHTML = rows.map(([k, v]) => `<div><dt>${k}</dt><dd>${v}</dd></div>`).join("");
  };
  render(profiles[s.t]);
  if (!profiles[s.t] && FINNHUB_KEY) {
    try {
      const p = await finnhub(`/stock/profile2?symbol=${encodeURIComponent(s.t)}`, true);
      profiles[s.t] = p || {};
      store("sh_profiles_v1", profiles);
      if (current === s) render(p);
    } catch (e) { onApiError(e); }
  }
}

async function fillNews(s) {
  $("dNews").innerHTML = `<li class="muted">Lädt …</li>`;
  if (!FINNHUB_KEY) { $("dNews").innerHTML = `<li class="muted">Keine Daten.</li>`; return; }
  const to = new Date(), from = new Date(Date.now() - 14 * DAY);
  const f = d => d.toISOString().slice(0, 10);
  try {
    const list = await finnhub(`/company-news?symbol=${encodeURIComponent(s.t)}&from=${f(from)}&to=${f(to)}`, true);
    if (current !== s) return;
    const items = (Array.isArray(list) ? list : []).filter(n => n.headline).slice(0, 6);
    $("dNews").innerHTML = items.length ? items.map(n => `
      <li>
        <a href="${esc(safeUrl(n.url))}" target="_blank" rel="noopener">${esc(n.headline)}</a>
        <div class="src">${esc(n.source)} · ${new Date(n.datetime * 1000).toLocaleString("de-CH", { day: "2-digit", month: "2-digit", hour: "2-digit", minute: "2-digit" })}</div>
      </li>`).join("") : `<li class="muted">Keine aktuellen Nachrichten (englischsprachige Quellen).</li>`;
  } catch (e) { onApiError(e); $("dNews").innerHTML = `<li class="muted">Nachrichten konnten nicht geladen werden.</li>`; }
}

async function openDetail(t) {
  const s = bySym[t]; if (!s) return;
  current = s;
  $("dLogo").style.display = "none"; $("dLogo").removeAttribute("src");
  fillHeader(s); fillFacts(s); fillScore(s); fillRecs(s); fillWhy(s);
  chartOutliers = []; candles = []; renderOutlierList(); $("dOutlierWhy").hidden = true;
  $("overlay").classList.remove("closing");
  $("overlay").classList.add("show");
  document.body.style.overflow = "hidden";
  if (location.hash !== "#" + t) history.replaceState(null, "", "#" + encodeURIComponent(t));
  renderChartTools();
  loadChart();
  fillProfile(s);
  fillNews(s);
  $("dClose").focus();
  if (FINNHUB_KEY) {
    const jobs = [];
    if (!metrics[t]) jobs.push(loadMetric(t, true));
    if (!(t in recs)) jobs.push(loadRecs(t, true));
    if (!quotes[t]) jobs.push(finnhub(`/quote?symbol=${encodeURIComponent(t)}`, true).then(q => { if (q && q.c) quotes[t] = q; }));
    if (jobs.length) {
      await Promise.all(jobs.map(j => j.catch(onApiError)));
      if (current === s) { fillHeader(s); fillFacts(s); fillScore(s); fillRecs(s); }
    }
  }
}

function closeDetail() {
  if (!current) return;
  const t = current.t;
  current = null;
  const ov = $("overlay");
  ov.classList.add("closing");
  setTimeout(() => { if (!current) ov.classList.remove("show", "closing"); }, 240);
  document.body.style.overflow = "";
  history.replaceState(null, "", location.pathname + location.search);
  const card = document.querySelector(`.card[data-t="${CSS.escape(t)}"]`);
  if (card) card.focus();
}
$("dClose").addEventListener("click", closeDetail);
$("overlay").addEventListener("click", e => { if (e.target === $("overlay")) closeDetail(); });
document.addEventListener("keydown", e => { if (e.key === "Escape") closeDetail(); });

/* =========================================================
   Start
   ========================================================= */
window.SH_STARTED = true;
renderExchanges();
renderMarkets();
setInterval(renderMarkets, 30000);
render();
updateMeta();

if (!FINNHUB_KEY) {
  showAlert('<strong>Kein Finnhub-Schlüssel eingetragen.</strong> Gratis registrieren auf <a href="https://finnhub.io/register" target="_blank" rel="noopener">finnhub.io</a> und den Schlüssel in <code>config.js</code> einfügen.');
} else {
  loadFx();
  loadSnapshot().then(() => loadQuotes()).then(() => { startLive(); loadFundamentals(); });
  // Abfragen nur, wenn der WebSocket gerade keine Kurse liefert (z. B. Börse zu)
  let lastPoll = Date.now();
  setInterval(() => {
    if (document.hidden) return;
    const wsOk = Date.now() - wsLive < 90000;
    if (!wsOk || Date.now() - lastPoll > 10 * 60000) { lastPoll = Date.now(); loadQuotes(true); }
  }, (window.REFRESH_SECONDS || 120) * 1000);
}

const initial = decodeURIComponent(location.hash.slice(1));
if (bySym[initial]) openDetail(initial);

})();
