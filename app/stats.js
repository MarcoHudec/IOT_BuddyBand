// BuddyBand statistics page: evaluation of an outing from the alarms stored in Azure
// (GET /api/stats, cloud/api/stats). ?demo shows generated data, the Pi copy has no history.

const STAGES = ["beisammen", "entfernt sich", "kritisch", "kein Kontakt"];
// event types, in the fixed order of the categorical colours f1..f4
const TYPES = [
  { key: "away", label: "Entfernt sich / kritisch" },
  { key: "lost", label: "Kein Kontakt" },
  { key: "sos",  label: "SOS" },
  { key: "open", label: "Band geöffnet" },
];
const LOST_CAP_MS = 15 * 60 * 1000;   // longer without contact -> "keine Daten" (band switched off?)
const QUIET_CAP_MS = 3 * 60 * 60 * 1000;  // any stage: no alarm for this long -> "keine Daten" (system off,
                                          // e.g. teacher band switched off first, so no timeout was reported)
const MIN = 60000, HOUR = 60 * MIN, DAY = 24 * HOUR;

let cfg, days = 7, data = null;
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s).replace(/[&<>"]/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);
const name = (id) => (cfg.names && cfg.names[id]) || `Kind ${id}`;
const fmtTime = (t) => new Date(t).toLocaleTimeString("de-CH", { hour: "2-digit", minute: "2-digit" });
const fmtDay = (t) => new Date(t).toLocaleDateString("de-CH", { day: "2-digit", month: "2-digit" });
const fmtWhen = (t) => (days === 1 ? fmtTime(t) : `${fmtDay(t)} ${fmtTime(t)}`);
function fmtDur(ms) {
  const m = Math.round(ms / MIN);
  return m < 60 ? `${m} min` : `${Math.floor(m / 60)} h ${String(m % 60).padStart(2, "0")} min`;
}
const startOfToday = () => { const d = new Date(); d.setHours(0, 0, 0, 0); return d.getTime(); };

// ------------------------------------------------------------------ analysis
// Classifies alarms into event types and rebuilds each child's stage over time.
function analyse(alarms, from, to) {
  const events = [], lanes = new Map(), lastTimeout = new Map();
  const lane = (b) => { if (!lanes.has(b)) lanes.set(b, []); return lanes.get(b); };
  const setStage = (b, at, stage) => {
    const segs = lane(b), cur = segs[segs.length - 1];
    if (cur && cur.stage === stage) return;
    if (cur) cur.to = at;
    segs.push({ from: at, to: null, stage });
  };
  for (const a of alarms) {
    if (a.band == null || a.band < 1) continue;
    // the band's own "isolated" alarm arrives only when it is back in range: the teacher
    // band's timeout (reason 0) already reported that loss of contact
    const lateIsolated = a.reason === 1 && a.stage === 3 && a.at - (lastTimeout.get(a.band) ?? -Infinity) < 30 * MIN;
    let type = null;
    if (a.reason === 3) type = "sos";
    else if (a.reason === 2) type = "open";
    else if (a.reason === 0) { type = "lost"; lastTimeout.set(a.band, a.at); }
    else if (a.reason === 1 && a.stage === 3) type = lateIsolated ? null : "lost";
    else if (a.reason === 1 && a.stage > a.prev) type = "away";
    if (type && a.at >= from) events.push({ ...a, type });
    if (!lateIsolated) setStage(a.band, a.at, a.reason === 0 ? 3 : a.stage);
  }
  // clip to the range, cap long "no contact", fill gaps with "no data"
  const out = new Map();
  for (const [b, segs] of lanes) {
    const res = [];
    for (const s of segs) {
      let end = s.to ?? to;
      const cap = s.stage === 3 ? LOST_CAP_MS : QUIET_CAP_MS;
      if (end - s.from > cap) {
        res.push({ from: s.from, to: s.from + cap, stage: s.stage });
        res.push({ from: s.from + cap, to: end, stage: -1 });
        continue;
      }
      res.push({ from: s.from, to: end, stage: s.stage });
    }
    const clipped = res.map((s) => ({ ...s, from: Math.max(s.from, from), to: Math.min(s.to, to) })).filter((s) => s.to > s.from);
    if (clipped.length && clipped[0].from > from) clipped.unshift({ from, to: clipped[0].from, stage: -1 });
    out.set(b, clipped);
  }
  return { events, lanes: out };
}

function perChild(an) {
  const ids = new Set([...an.lanes.keys(), ...an.events.map((e) => e.band)]);
  return [...ids].sort((a, b) => a - b).map((b) => {
    const ev = an.events.filter((e) => e.band === b), segs = an.lanes.get(b) || [];
    const away = segs.filter((s) => s.stage >= 1).reduce((t, s) => t + s.to - s.from, 0);
    const lostMax = segs.filter((s) => s.stage === 3).reduce((m, s) => Math.max(m, s.to - s.from), 0);
    const n = (k) => ev.filter((e) => e.type === k).length;
    return { band: b, total: ev.length, away: n("away"), lost: n("lost"), sos: n("sos"), open: n("open"), awayMs: away, lostMax };
  });
}

// ------------------------------------------------------------------ rendering
function renderKpis(rows) {
  const sum = (k) => rows.reduce((t, r) => t + r[k], 0);
  const tile = (label, value, sub = "", sw = "") =>
    `<div class="kpi"><span>${sw ? `<i class="sw ${sw}"></i>` : ""}${label}</span><b>${value}</b><small>${sub}</small></div>`;
  $("kpis").innerHTML =
    tile("Meldungen", sum("total"), `${rows.length} ${rows.length === 1 ? "Kind" : "Kinder"}`) +
    tile("Kein Kontakt", sum("lost"), "Verbindung abgebrochen", "f2") +
    tile("SOS", sum("sos"), "per Doppeltippen", "f3") +
    tile("Band geöffnet", sum("open"), "Verschluss offen", "f4") +
    tile("Zeit ausserhalb der Gruppe", fmtDur(sum("awayMs")), "alle Kinder zusammen");
}

function bins(from, to) {
  const step = days === 1 ? HOUR : DAY, out = [];
  for (let t = from; t < to; t += step) {
    const d = new Date(t);
    out.push({ from: t, to: t + step, label: days === 1 ? `${d.getHours()}` : fmtDay(t), counts: [0, 0, 0, 0] });
  }
  return out;
}

function niceMax(v) {                      // 4 gridline steps of 1, 2, 2.5 or 5 x 10^n
  const raw = Math.max(v, 4) / 4, p = 10 ** Math.floor(Math.log10(raw));
  const step = [1, 2, 2.5, 5, 10].map((m) => m * p).find((x) => x >= raw && (x >= 1 && Number.isInteger(x)));
  return step * 4;
}
function topRounded(x, y, w, h, r) {           // bar segment with rounded top corners
  r = Math.min(r, h, w / 2);
  return `M${x},${y + h}V${y + r}Q${x},${y} ${x + r},${y}H${x + w - r}Q${x + w},${y} ${x + w},${y + r}V${y + h}Z`;
}

function renderBars(events, from, to) {
  const bs = bins(from, to);
  for (const e of events) {
    const b = bs.find((x) => e.at >= x.from && e.at < x.to);
    if (b) b.counts[TYPES.findIndex((t) => t.key === e.type)]++;
  }
  $("bars-title").textContent = days === 1 ? "Meldungen pro Stunde (heute)" : "Meldungen pro Tag";
  const W = Math.max(300, $("bars").clientWidth), H = 230, L = 30, R = 8, T = 10, B = 26, pw = W - L - R, ph = H - T - B;
  const max = niceMax(Math.max(1, ...bs.map((b) => b.counts.reduce((a, c) => a + c, 0))));
  const slot = pw / bs.length, bw = Math.max(3, Math.min(28, slot * 0.62));
  const y = (v) => T + ph - (v / max) * ph;
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="${esc($("bars-title").textContent)}">`;
  for (let i = 0; i <= 4; i++) {
    const v = (max / 4) * i, yy = y(v);
    s += `<line class="${i ? "grid" : "base"}" x1="${L}" x2="${W - R}" y1="${yy}" y2="${yy}"/><text x="${L - 6}" y="${yy + 4}" text-anchor="end">${Math.round(v)}</text>`;
  }
  const every = Math.ceil(bs.length / Math.max(3, Math.floor(pw / 52)));   // a label every ~52 px
  bs.forEach((b, i) => {
    const x = L + i * slot + (slot - bw) / 2, total = b.counts.reduce((a, c) => a + c, 0);
    if (i % every === 0) s += `<text x="${x + bw / 2}" y="${H - 8}" text-anchor="middle">${b.label}</text>`;
    s += `<rect class="hit" x="${L + i * slot}" y="${T}" width="${slot}" height="${ph}" data-bin="${i}"/><g>`;
    let acc = 0;
    const last = b.counts.reduce((li, c, k) => (c ? k : li), -1);
    b.counts.forEach((c, k) => {
      if (!c) return;
      const y0 = y(acc + c), h = y(acc) - y0 - (acc ? 2 : 0);   // 2px surface gap between segments
      s += k === last ? `<path class="f${k + 1}" d="${topRounded(x, y0, bw, Math.max(h, 1), 4)}"/>`
                      : `<rect class="f${k + 1}" x="${x}" y="${y0}" width="${bw}" height="${Math.max(h, 1)}"/>`;
      acc += c;
    });
    s += `</g>`;
    b.total = total;
  });
  if (!events.length) s += `<text class="empty" x="${L + pw / 2}" y="${T + ph / 2}">Keine Meldungen in diesem Zeitraum</text>`;
  $("bars").innerHTML = s + "</svg>";
  $("bars").onmousemove = (ev) => {
    const r = ev.target.closest?.(".hit");
    if (!r) return hideTip();
    const b = bs[Number(r.dataset.bin)];
    showTip(ev, `<b>${days === 1 ? `${b.label}–${Number(b.label) + 1} Uhr` : fmtDay(b.from)}: ${b.total} ${b.total === 1 ? "Meldung" : "Meldungen"}</b>` +
      TYPES.map((t, k) => (b.counts[k] ? `<div><i class="sw f${k + 1}"></i>${t.label}: ${b.counts[k]}</div>` : "")).join(""));
  };
  $("bars").onmouseleave = hideTip;
  $("bars-legend").innerHTML = TYPES.map((t, k) => `<li><i class="sw f${k + 1}"></i>${t.label}</li>`).join("");
  $("bars-table").innerHTML = `<table><thead><tr><th>${days === 1 ? "Stunde" : "Tag"}</th>${TYPES.map((t) => `<th>${t.label}</th>`).join("")}<th>Total</th></tr></thead><tbody>` +
    bs.filter((b) => b.total).map((b) => `<tr><td>${days === 1 ? `${b.label} Uhr` : fmtDay(b.from)}</td>${b.counts.map((c) => `<td>${c}</td>`).join("")}<td><b>${b.total}</b></td></tr>`).join("") +
    `</tbody></table>${events.length ? "" : `<p class="muted">Keine Meldungen.</p>`}`;
}

function renderTimeline(lanes, from, to) {
  const ids = [...lanes.keys()].sort((a, b) => a - b);
  const W = Math.max(300, $("timeline").clientWidth), L = 70, R = 8, T = 6, rowH = 30, B = 24, H = T + Math.max(ids.length, 1) * rowH + B;
  const x = (t) => L + ((t - from) / (to - from)) * (W - L - R);
  let s = `<svg viewBox="0 0 ${W} ${H}" role="img" aria-label="Stufenverlauf pro Kind">`;
  const narrow = W < 520;
  const tickStep = days === 1 ? (narrow ? 6 : 3) * HOUR : days <= 7 ? (narrow ? 2 : 1) * DAY : (narrow ? 10 : 5) * DAY;
  const first = days === 1 ? from : Math.ceil(from / DAY) * DAY;
  for (let t = first; t <= to; t += tickStep) {
    const xx = x(t);
    if (xx < L || xx > W - R) continue;
    s += `<line class="grid" x1="${xx}" x2="${xx}" y1="${T}" y2="${H - B}"/><text x="${xx}" y="${H - 8}" text-anchor="middle">${days === 1 ? fmtTime(t) : fmtDay(t)}</text>`;
  }
  const segs = [];
  ids.forEach((b, i) => {
    const yy = T + i * rowH;
    s += `<text class="lane" x="0" y="${yy + rowH / 2 + 4}">${esc(name(b))}</text>`;
    for (const sg of lanes.get(b)) {
      const x0 = x(sg.from), w = Math.max(x(sg.to) - x0 - 1, 1);   // 1px gap between segments
      segs.push({ ...sg, band: b });
      s += `<rect class="${sg.stage < 0 ? "stx" : `st${sg.stage}`}" x="${x0}" y="${yy + 5}" width="${w}" height="${rowH - 10}" rx="3" data-seg="${segs.length - 1}"/>`;
    }
  });
  if (!ids.length) s += `<text class="empty" x="${W / 2}" y="${T + 20}">Keine Stufenwechsel in diesem Zeitraum</text>`;
  $("timeline").innerHTML = s + "</svg>";
  $("timeline").onmousemove = (ev) => {
    const r = ev.target.closest?.("rect[data-seg]");
    if (!r) return hideTip();
    const sg = segs[Number(r.dataset.seg)];
    showTip(ev, `<b>${esc(name(sg.band))}: ${sg.stage < 0 ? "keine Daten" : STAGES[sg.stage]}</b>${fmtWhen(sg.from)} – ${fmtWhen(sg.to)} (${fmtDur(sg.to - sg.from)})`);
  };
  $("timeline").onmouseleave = hideTip;
  $("timeline-legend").innerHTML = STAGES.map((n, k) => `<li><i class="sw st${k}"></i>${n}</li>`).join("") + `<li><i class="sw stx"></i>keine Daten</li>`;
}

function renderPerChild(rows) {
  const av = (b) => `<span class="avatar sm" style="--a:${["#334155", "#3b82f6", "#8b5cf6", "#ec4899", "#14b8a6", "#f97316"][b % 6]}">${b}</span>`;
  $("per-child").innerHTML = rows.length ? `<table><thead><tr><th>Kind</th><th>Meldungen</th><th>Entfernt / kritisch</th><th>Kein Kontakt</th>
      <th>SOS</th><th>Geöffnet</th><th>Zeit ausserhalb</th><th>Längster Kontaktverlust</th></tr></thead><tbody>` +
    rows.map((r) => `<tr><td>${av(r.band)}${esc(name(r.band))}</td><td><b>${r.total}</b></td><td>${r.away}</td><td>${r.lost}</td>
      <td>${r.sos}</td><td>${r.open}</td><td>${fmtDur(r.awayMs)}</td><td>${r.lostMax ? fmtDur(r.lostMax) : "–"}</td></tr>`).join("") +
    `</tbody></table>` : `<p class="muted">Noch keine Daten in diesem Zeitraum.</p>`;
}

const tip = () => $("tip");
function showTip(ev, html) {
  const t = tip(); t.innerHTML = html; t.hidden = false;
  const w = t.offsetWidth, h = t.offsetHeight;
  t.style.left = `${Math.min(ev.clientX + 14, innerWidth - w - 8)}px`;
  t.style.top = `${ev.clientY - h - 12 < 8 ? ev.clientY + 16 : ev.clientY - h - 12}px`;
}
function hideTip() { tip().hidden = true; }

function render() {
  if (!data) return;
  const to = data.server_time, from = days === 1 ? startOfToday() : to - days * DAY;
  const an = analyse(data.alarms, from, to), rows = perChild(an);
  renderKpis(rows);
  renderBars(an.events, from, to);
  renderTimeline(an.lanes, from, to);
  renderPerChild(rows);
  $("status").textContent = `Stand ${fmtTime(to)}${data.demo ? " · Demo-Daten" : ""}${data.truncated ? " · nur die ersten 5000 Meldungen" : ""}`;
}

// ------------------------------------------------------------------ data
function demoData() {                       // a school day with three excursions per child
  let seed = 7; const rnd = () => ((seed = (seed * 16807) % 2147483647) / 2147483647);
  const now = Date.now(), alarms = [];
  for (let d = 29; d >= 0; d--) {
    const day = startOfToday() - d * DAY;
    if (new Date(day).getDay() % 6 === 0 && d) continue;           // no outings on weekends
    for (const band of [1, 2, 3]) {
      let t = day + 9 * HOUR + rnd() * HOUR;
      for (let k = 0; k < 2 + Math.floor(rnd() * 3); k++) {
        t += (20 + rnd() * 70) * MIN;
        if (t > now) break;
        const deep = rnd(), add = (dt, stage, prev, reason = 1) => { if (t + dt <= now) alarms.push({ band, at: Math.round(t + dt), stage, prev, reason, hops: 0 }); };
        add(0, 1, 0);
        if (deep > 0.35) add(2 * MIN, 2, 1);
        if (deep > 0.8) { add(4 * MIN, 3, 2, 0); add(9 * MIN, 2, 3); add(10 * MIN, 0, 2); }
        else add((deep > 0.35 ? 5 : 3) * MIN, 0, deep > 0.35 ? 2 : 1);
        if (rnd() > 0.93) add(1 * MIN, 1, 1, 3);
        if (rnd() > 0.97) add(1.5 * MIN, 1, 1, 2);
        t += 12 * MIN;
      }
      const off = day + 16 * HOUR + rnd() * HOUR;                     // bands switched off after the outing
      if (off < now) alarms.push({ band, at: Math.round(off), stage: 3, prev: 0, reason: 0, hops: 0 });
    }
  }
  alarms.sort((a, b) => a.at - b.at);
  return { alarms, server_time: now, demo: true };
}

async function load() {
  $("status").textContent = "lade …";
  if (cfg.mode === "demo") { data = demoData(); return render(); }
  try {
    const r = await fetch(`${cfg.api_base || "/api"}/stats?group=${cfg.group}&days=${days}`, { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    data = await r.json();
    $("message").hidden = true;
    render();
  } catch (e) {
    $("status").textContent = "";
    $("message").hidden = false;
    $("message").textContent = `Statistik konnte nicht geladen werden (${e.message || e}).`;
  }
}

function setDays(d) {
  days = d;
  for (const b of document.querySelectorAll(".filters button")) b.setAttribute("aria-pressed", String(Number(b.dataset.days) === d));
  try { localStorage.setItem("bb-stats-days", String(d)); } catch { /* storage blocked */ }
  load();
}

async function main() {
  cfg = await fetch("config.json", { cache: "no-store" }).then((r) => r.json())
    .catch(() => ({ mode: location.protocol === "https:" ? "cloud" : "local", group: 1 }));
  cfg.group ??= 1;
  if (new URLSearchParams(location.search).has("demo")) cfg.mode = "demo";
  $("trip").textContent = `Statistik · ${cfg.trip || "Ausflug"} · Gruppe ${cfg.group}`;
  if (cfg.mode === "demo") document.querySelector(".navlink").href = "index.html?demo";
  for (const b of document.querySelectorAll(".filters button")) b.addEventListener("click", () => setDays(Number(b.dataset.days)));
  if (cfg.mode === "local") {               // the Pi copy keeps no history (raw data: event logger CSV)
    $("message").hidden = false;
    $("message").innerHTML = `Die Statistik gibt es nur in der Cloud-Kopie, denn dort werden die Meldungen gespeichert.
      Hier eine Vorschau mit Demo-Daten: <a href="stats.html?demo">Demo ansehen</a>`;
    return;
  }
  let saved = 7;
  try { saved = Number(localStorage.getItem("bb-stats-days")) || 7; } catch { /* storage blocked */ }
  setDays([1, 7, 30].includes(saved) ? saved : 7);
  setInterval(() => document.visibilityState === "visible" && load(), 60000);   // refresh once a minute
  let rt; addEventListener("resize", () => { clearTimeout(rt); rt = setTimeout(render, 150); });
}
main();
