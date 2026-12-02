// Handelszeiten der US-Börsen (alle Zeiten in New Yorker Zeit, ET).
//
// NASDAQ / NYSE (seit 6.12.2026 inkl. Nachthandel):
//   04:00–09:30 Vorbörse · 09:30–16:00 Haupthandel · 16:00–20:00 Nachbörse
//   20:00–21:00 Pause     · 21:00–04:00 Nachthandel (So–Do Nacht)
// OTC: 04:00–09:30 Vorbörse · 09:30–16:00 Haupthandel · 16:00–20:00 Nachbörse, kein Nachthandel
(function () {
  const HOLIDAYS = new Set([
    "2026-01-01","2026-01-19","2026-02-16","2026-04-03","2026-05-25","2026-06-19",
    "2026-07-03","2026-09-07","2026-11-26","2026-12-25",
    "2027-01-01","2027-01-18","2027-02-15","2027-03-26","2027-05-31","2027-06-18",
    "2027-07-05","2027-09-06","2027-11-25","2027-12-24",
  ]);
  // Frühschluss um 13:00 (Nachbörse bis 17:00)
  const EARLY_CLOSE = new Set(["2026-11-27","2026-12-24","2027-11-26"]);
  // Start des Nachthandels: Sonntag 6.12.2026, 21:00 ET
  const OVERNIGHT_START = Date.UTC(2026, 11, 7, 2, 0); // = 6.12.2026 21:00 ET (EST = UTC-5)

  const nyFmt = new Intl.DateTimeFormat("en-CA", {
    timeZone: "America/New_York", year: "numeric", month: "2-digit", day: "2-digit",
    hour: "2-digit", minute: "2-digit", hourCycle: "h23", weekday: "short",
  });
  const WD = { Sun: 0, Mon: 1, Tue: 2, Wed: 3, Thu: 4, Fri: 5, Sat: 6 };

  function nyParts(ms) {
    const p = {};
    for (const x of nyFmt.formatToParts(new Date(ms))) p[x.type] = x.value;
    return { date: `${p.year}-${p.month}-${p.day}`, wd: WD[p.weekday], min: (+p.hour) * 60 + (+p.minute) };
  }
  function addDays(dateStr, n) {
    const d = new Date(dateStr + "T12:00:00Z"); d.setUTCDate(d.getUTCDate() + n);
    return d.toISOString().slice(0, 10);
  }
  function isTradingDay(dateStr) {
    const wd = new Date(dateStr + "T12:00:00Z").getUTCDay();
    return wd >= 1 && wd <= 5 && !HOLIDAYS.has(dateStr);
  }

  const H = h => h * 60;
  // Liefert die Sitzung: open | pre | post | pause | night | closed
  function session(exchange, ms) {
    const { date, min } = nyParts(ms);
    const today = isTradingDay(date);
    const early = EARLY_CLOSE.has(date);
    const close = early ? H(13) : H(16);
    const postEnd = early ? H(17) : H(20);
    const hasNight = exchange !== "OTC";
    const tomorrow = isTradingDay(addDays(date, 1));
    const at21 = ms + (H(21) - min) * 60000; // heute 21:00 ET

    // Nachthandel: 21:00–04:00, gehört zum nächsten Handelstag
    if (hasNight && ms >= OVERNIGHT_START) {
      if (min >= H(21) && tomorrow) return "night";
      if (min < H(4) && today) return "night";
    }
    if (!today) return "closed";
    if (min >= H(4) && min < H(9) + 30) return "pre";
    if (min >= H(9) + 30 && min < close) return "open";
    if (min >= close && min < postEnd) return "post";
    // Pause 20:00–21:00 vor dem Nachthandel
    if (hasNight && min >= H(20) && min < H(21) && tomorrow && at21 >= OVERNIGHT_START) return "pause";
    return "closed";
  }

  // Nächster Wechsel der Sitzung (in 5-Minuten-Schritten, max. 5 Tage voraus)
  function nextChange(exchange, ms) {
    const now = session(exchange, ms);
    let t = Math.ceil(ms / 300000) * 300000;
    for (let i = 0; i < 1500; i++, t += 300000) {
      const s = session(exchange, t);
      if (s !== now) return { at: t, to: s };
    }
    return null;
  }

  const LABELS = {
    open:   "Geöffnet",
    pre:    "Vorbörse",
    post:   "Nachbörse (After Hours)",
    pause:  "Pause",
    night:  "Nachthandel",
    closed: "Geschlossen",
  };

  window.Market = { session, nextChange, LABELS, isTradingDay, nyParts };
})();
