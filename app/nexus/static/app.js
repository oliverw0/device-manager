// NEXUS page. /api/overview every 30 s draws everything; /api/net every 5 s moves the traffic on the map.
// All the shaping is in nexus.py's build(); this file only draws it and wires up the buttons.
"use strict";
const $ = (id) => document.getElementById(id);
const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
const LED = { ok: "on", warn: "warn", bad: "off", neutral: "" };
const CDN = "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons";
const NET_HISTORY = 48; // samples at 5 s = 4 minutes of sparkline
let view = null;        // last /api/overview
const store = { get(k) { try { return localStorage.getItem(k); } catch { return null; } },
                set(k, v) { try { localStorage.setItem(k, v); } catch { /* private window: just don't remember */ } } };
let lastOk = 0;
const hist = new Map(); // key -> [{d, u}]
const localTurns = [];  // things asked from this page, until Willow's log has them
let reqFilter = "all";

// ---------- formatting
function ago(sec) {
  if (!sec) return "";
  const s = Date.now() / 1000 - sec;
  if (s < 0) return "soon";
  if (s < 60) return "just now";
  if (s < 3600) return `${Math.round(s / 60)}m ago`;
  if (s < 86400) return `${Math.round(s / 3600)}h ago`;
  return `${Math.round(s / 86400)}d ago`;
}
function until(sec) {
  const s = sec - Date.now() / 1000;
  if (s <= 60) return "any moment";
  if (s < 3600) return `${Math.round(s / 60)} min left`;
  return `${Math.floor(s / 3600)}h ${Math.round((s % 3600) / 60)}m left`;
}
function rate(bps) { // bytes/s -> bits/s, Night Panel style: "14 Mbit/s"
  const b = (bps || 0) * 8;
  if (b < 1000) return `${Math.round(b)} bit/s`;
  if (b < 1e6) return `${(b / 1e3).toFixed(b < 1e4 ? 1 : 0)} kbit/s`;
  if (b < 1e9) return `${(b / 1e6).toFixed(b < 1e7 ? 1 : 0)} Mbit/s`;
  return `${(b / 1e9).toFixed(2)} Gbit/s`;
}
const clockTime = (d) => d.toLocaleTimeString("en-AU", { hour: "2-digit", minute: "2-digit", hour12: false });
const dayName = (d) => d.toLocaleDateString("en-AU", { weekday: "short", day: "2-digit", month: "short" }).replace(",", "");
function dueInfo(due) {
  if (!due) return null;
  const d = new Date(`${due}T23:59:59`), days = (d - Date.now()) / 864e5;
  return { text: days < 0 ? `overdue ${dayName(d)}` : days < 1 ? "due today" : days < 2 ? "due tomorrow" : `due ${dayName(d)}`,
           cls: days < 0 ? "due-late" : days < 2 ? "due-soon" : "" };
}
const plural = (n, w) => `${n} ${w}${n === 1 ? "" : "s"}`;

// ---------- icons: dashboard-icons from jsDelivr, ours from static/icons, letters when neither loads
function icon(slug, name, small) {
  const src = !slug ? "" : slug.includes("/") ? `${slug}?v=25` : `${CDN}/svg/${slug}.svg`;
  const letters = esc((name || "?").replace(/[^A-Za-z0-9 ]/g, "").split(" ").map((w) => w[0]).join("").slice(0, 2).toUpperCase());
  const cors = src.startsWith("http") ? ' crossorigin="anonymous"' : "";
  return `<span class="ico${small ? " sm" : ""}">${src ? `<img src="${esc(src)}"${cors} data-slug="${esc(slug)}" data-letters="${letters}" alt="" loading="lazy">` : `<span class="mono-ico">${letters}</span>`}</span>`;
}
// A few brand icons are black (ASUS, Frigate): measure each once and invert the dark ones so they read on the dark tiles.
const darkness = new Map();
function checkDark(img) {
  const key = img.currentSrc || img.src;
  if (!darkness.has(key)) {
    try {
      const c = document.createElement("canvas"), n = 24;
      c.width = c.height = n;
      const x = c.getContext("2d", { willReadFrequently: true });
      x.drawImage(img, 0, 0, n, n);
      const d = x.getImageData(0, 0, n, n).data;
      let lum = 0, chroma = 0, seen = 0;
      for (let i = 0; i < d.length; i += 4) if (d[i + 3] > 128) {
        lum += 0.2126 * d[i] + 0.7152 * d[i + 1] + 0.0722 * d[i + 2];
        chroma += Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]);
        seen++;
      }
      // only grey/black marks: inverting a coloured logo (Debian's red) would change its colour
      if (seen) darkness.set(key, seen > 20 && lum / seen < 60 && chroma / seen < 40); // nothing drawn yet: measure again next time
    } catch { return; } // a cross-origin image without CORS can't be measured: leave it as it is
  }
  img.classList.toggle("inv", !!darkness.get(key));
}
document.addEventListener("load", (e) => { if (e.target.tagName === "IMG" && e.target.dataset.slug) checkDark(e.target); }, true);
// where something came from: the app's own icon and name in grey. Display only, so no signal colour.
const SOURCES_ICON = { plex: ["icons/plex.svg", "Plex"], jellyfin: ["jellyfin", "Jellyfin"], WILLOW: ["icons/willow.png", "Willow"], PULSE: ["logo.svg", "Health"],
                       SEERR: ["overseerr", "Seerr"], PROXMOX: ["proxmox", "Proxmox"], NEXUS: ["logo.svg", "NEXUS"], LIST: ["icons/willow.png", "Willow list"] };
function srcTag(k) {
  const [ic, name] = SOURCES_ICON[k] || SOURCES_ICON[String(k).split(" ")[0]] || [null, k];
  return `<span class="srctag">${ic ? icon(ic, name, true).replace('class="ico sm"', 'class="ico xs"') : ""}${esc(String(name).toUpperCase())}</span>`;
}
function poster(img, title, big) {
  const l = esc((title || "?").trim()[0] || "?");
  return img ? `<span class="poster${big ? " big" : ""}"><img src="${esc(img)}" alt="" loading="lazy" data-poster="${l}"></span>`
             : `<span class="poster empty${big ? " big" : ""}"><span>${l}</span></span>`;
}
document.addEventListener("error", (e) => {
  const img = e.target;
  if (img.tagName !== "IMG") return;
  if (img.dataset.poster !== undefined) { // a poster that didn't load: the dotted stand-in
    img.parentElement.classList.add("empty");
    img.replaceWith(Object.assign(document.createElement("span"), { textContent: img.dataset.poster }));
    return;
  }
  if (img.dataset.slug && !img.dataset.tried && !img.dataset.slug.includes("/")) {
    img.dataset.tried = "1";
    img.src = `${CDN}/png/${img.dataset.slug}.png`;
    return;
  }
  if (img.dataset.letters !== undefined) img.replaceWith(Object.assign(document.createElement("span"), { className: "mono-ico", textContent: img.dataset.letters }));
}, true);

// ---------- the top bar is the shared one (templates/_shell.html, static/shell.js); the board keeps its line current
// The top bar is NEXUS, the time, the weather and one status line: everything that needs Oliver (approvals and
// warnings) counted as issues. The detail is in For you.
function hud(v) {
  const n = v.needs.length + v.warnings.length;
  const line = document.getElementById("nxs-brief-t");
  if (line) {
    line.textContent = n ? `${n} thing${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} you` : "Nothing needs you";
    document.getElementById("nxs-brief").classList.toggle("has", n > 0);
  }
  document.title = n ? `(${n}) NEXUS` : "NEXUS";
}

// The weather in the top bar, and its card, are /static/weather.js (shared with the other pages).

// ---------- two screens: the board, and apps & media (the switch beside NEXUS in the top bar)
const VIEWS = ["overview", "network", "media", "willow"];
function route() {
  const h = location.hash.slice(1);
  const view = VIEWS.includes(h) ? h : h === "apps" || h === "lab" || h === "map" ? "network" : "overview"; // old links
  document.body.dataset.view = view;
  document.querySelectorAll("#board-tabs a").forEach((a) => {
    const on = a.dataset.v === view;
    a.classList.toggle("active", on);
    if (on) a.setAttribute("aria-current", "page"); else a.removeAttribute("aria-current");
  });
  requestAnimationFrame(() => {
    if (view === "network") { mapFitKey = ""; wires(); }
    if (view === "willow") fitJobs();
  });
  scrollTo(0, 0);
}
// switching tabs crossfades (the backdrop, menu and top bar stay put: static/shell.css), unless motion is turned down
addEventListener("hashchange", () => (window.nxsTransition ? nxsTransition(route) : route()));
route();
// phones: swipe left or right across the page for the next or previous tab
(() => {
  let x0 = null, y0 = 0;
  const deck = document.getElementById("deck");
  deck.addEventListener("touchstart", (e) => { if (e.touches.length === 1) { x0 = e.touches[0].clientX; y0 = e.touches[0].clientY; } }, { passive: true });
  deck.addEventListener("touchend", (e) => {
    if (x0 === null) return;
    const dx = e.changedTouches[0].clientX - x0, dy = e.changedTouches[0].clientY - y0;
    x0 = null;
    if (Math.abs(dx) < 70 || Math.abs(dx) < Math.abs(dy) * 1.6 || e.target.closest(".topo, input, textarea")) return;
    const i = VIEWS.indexOf(document.body.dataset.view) + (dx < 0 ? 1 : -1);
    if (i >= 0 && i < VIEWS.length) location.hash = `#${VIEWS[i]}`;
  }, { passive: true });
})();

// ---------- services: grouped by what they're for
const CATS = [
  ["Media", ["Plex", "Jellyfin", "Seerr", "Sonarr", "Radarr", "Lidarr", "Prowlarr", "qBittorrent", "Tautulli"]],
  ["Home & apps", ["Home Assistant", "Frigate", "Willow", "Galley", "Lobby"]],
  ["Infrastructure", ["Proxmox", "Backup Server", "DSM", "Router", "AdGuard Home", "Proxy Manager", "Authentik", "Portainer"]],
];
// the ones on the Overview's links
const PINNED = new Set(["Plex", "Jellyfin", "Seerr", "Sonarr", "Radarr", "qBittorrent", "Home Assistant", "Frigate", "Willow", "Galley",
  "Lobby", "Proxmox", "DSM", "Router", "AdGuard Home", "Proxy Manager", "Authentik"]);
// An app's own light: its own problems (a stuck episode is Sonarr's) plus anything machine-wide (offline, a full disk),
// not every problem on the machine it shares (so Seerr isn't amber because Sonarr has a stuck download).
function svcIssues(node, name) { return (node.issues || []).filter((i) => !i.service || i.service === name); }
function svcLed(node, name) {
  const own = svcIssues(node, name);
  if (node.state === "down" || own.some((i) => i.level === "bad")) return "off";
  if (own.length) return "warn";
  return node.led ? "on" : null;
}
function allServices(v) {
  const out = [{ name: "Router", url: v.map.router.url, icon: v.map.router.icon, where: "192.168.50.1", led: null, tip: "router" }];
  for (const h of v.map.hosts) {
    for (const [name, url, ic] of h.services || []) out.push({ name, url, icon: ic, where: where(h.name, url), led: svcLed(h, name), node: `h:${h.id}` });
    for (const g of h.guests || []) for (const [name, url, ic] of g.services || [])
      out.push({ name, url, icon: ic, where: where(g.name, url), led: svcLed(g, name), node: `g:${g.id}` });
  }
  return out;
}
function where(host, url) { // "plex.wiles.au" for a proxied name, else "servarr :8989"
  try { const u = new URL(url); return u.hostname.endsWith("wiles.au") ? u.hostname : `${host}${u.port ? ` :${u.port}` : ""}`; } catch { return host; }
}
function services(v) { // the Overview's links: the everyday apps as icons, grouped; the name and light are in the hover card
  const byName = new Map(allServices(v).map((s) => [s.name, s]));
  $("qlinks").innerHTML = CATS.map(([cat, names]) => {
    const list = names.filter((n) => PINNED.has(n)).map((n) => byName.get(n)).filter(Boolean);
    return list.length ? `<div class="qgroup" style="--n:${list.length}"><div class="svc-group-head">${esc(cat)}</div><div class="qrow">${list.map((s) =>
      `<a class="qlink" href="${esc(s.url)}" aria-label="${esc(s.name)}" ${s.node ? `data-node="${s.node}"` : `data-tip="${s.tip}"`} data-open="${esc(s.name)}" data-where="${esc(s.where)}">
         ${icon(s.icon, s.name)}<span class="ql-nm">${esc(s.name)}</span>${s.led && s.led !== "on" ? `<span class="led ${s.led}"></span>` : ""}</a>`).join("")}</div></div>` : "";
  }).join("");
}

// ---------- pve's readings (api/pve, every 60 s), for the Overview's gauges. CPU and memory light amber from 80% and red
// from 90%, the Disks lamp's rule
const PVE = { v: null };
const level = (p) => p >= 90 ? "bad" : p >= 80 ? "warn" : "";
async function pollPve() {
  if (document.hidden) return;
  try { const r = await fetch("api/pve", { cache: "no-store" }); if (r.ok) { PVE.v = await r.json(); cluster(); } }
  catch { /* keeps the last good one */ }
}
const peakW = (v) => Math.max(v.watts || 0, ...v.history.map((r) => r[3] || 0));
pollPve();
setInterval(pollPve, 60000);

// ---------- pve's gauges (Overview): CPU, power at the wall and memory, each its own speedometer in a glass card:
// green-lit markings, an orange needle. On the first open they do a key-on test: the needles sweep to full and back;
// then night panel: the markings dim and the needle and readout stay lit (80% and over lights amber, 90% red).
const CL = { drawn: false, swept: false, max: 0 };
const DIALS = { cpu: { label: "CPU", unit: "%" }, w: { label: "Power", unit: "W" }, mem: { label: "Memory", unit: "%" } };
for (const d of Object.values(DIALS)) Object.assign(d, { cx: 200, cy: 182, r: 150 });
const ang = (f) => -225 + 270 * Math.max(0, Math.min(1, f)); // 0 at bottom left, full at bottom right, as on a car's dial
const pt = (d, r, deg) => [d.cx + r * Math.cos(deg * Math.PI / 180), d.cy + r * Math.sin(deg * Math.PI / 180)];
const reduceMotion = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
function drawCluster() {
  const f = (n) => n.toFixed(1);
  for (const [k, d] of Object.entries(DIALS)) {
    let out = `<g class="cl-dial" id="cl-${k}">`;
    if (k !== "w") { const [x1, y1] = pt(d, d.r - 6, ang(0.8)), [x2, y2] = pt(d, d.r - 6, ang(1)); // the red line: 80% and over needs you
      out += `<path class="cl-red" d="M${f(x1)} ${f(y1)} A${d.r - 6} ${d.r - 6} 0 0 1 ${f(x2)} ${f(y2)}"/>`; }
    out += `<g class="cl-mark">`;
    for (let i = 0; i <= 50; i++) {
      const major = i % 5 === 0, deg = ang(i / 50), [x1, y1] = pt(d, d.r, deg), [x2, y2] = pt(d, d.r - (major ? 18 : 9), deg);
      out += `<line class="${major ? "cl-maj" : "cl-min"}" x1="${f(x1)}" y1="${f(y1)}" x2="${f(x2)}" y2="${f(y2)}"/>`;
      if (major) { const [tx, ty] = pt(d, d.r - 38, deg); out += `<text class="cl-num" data-i="${i / 5}" x="${f(tx)}" y="${f(ty + 6)}" text-anchor="middle"></text>`; }
    }
    out += `</g><text class="cl-label" x="${d.cx}" y="${d.cy + d.r * 0.62}" text-anchor="middle">${d.label}</text>
      <text class="cl-read" id="cl-${k}-v" x="${d.cx}" y="${d.cy + d.r * 0.42}" text-anchor="middle">–</text>
      <g class="cl-needle" id="cl-${k}-n" style="transform-origin:${d.cx}px ${d.cy}px;transform:rotate(${ang(0)}deg)">
        <path class="cl-glow" d="M${d.cx - 16} ${d.cy} L${d.cx + d.r - 14} ${d.cy}"/><path d="M${d.cx - 16} ${d.cy} L${d.cx + d.r - 14} ${d.cy}"/></g>
      <circle class="cl-hub" cx="${d.cx}" cy="${d.cy}" r="12"/></g>`;
    $(`g-${k}`).innerHTML = out;
  }
  CL.drawn = true;
}
function clusterNumbers(k, max) { // the dial's numbers: CPU and memory 0–100 (CPU in tens, like a rev counter), power 0 to its top
  document.querySelectorAll(`#cl-${k} .cl-num`).forEach((t) => {
    const i = +t.dataset.i;
    t.textContent = k === "cpu" ? i : k === "mem" ? (i % 2 ? "" : i * 10) : Math.round(max * i / 10);
  });
}
function cluster() {
  const v = PVE.v;
  if (!$("g-cpu")) return;
  if (!CL.drawn) { drawCluster(); clusterNumbers("cpu"); clusterNumbers("mem"); }
  if (!v) return;
  const peak = peakW(v), top = Math.max(60, Math.ceil(peak * 1.2 / 20) * 20);
  if (top !== CL.max) { CL.max = top; clusterNumbers("w", top); }
  const vals = { cpu: [v.online ? (v.cpu ?? 0) / 100 : 0, v.cpu, "%"], mem: [v.online ? (v.mem.pct ?? 0) / 100 : 0, v.mem.pct, "%"],
    w: [v.online && v.watts != null ? v.watts / top : 0, v.watts, " W"] };
  let settled = false;
  const set = () => {
    settled = true;
    for (const [k, [frac, raw, unit]] of Object.entries(vals)) {
      $(`cl-${k}-n`).style.transform = `rotate(${ang(frac)}deg)`;
      $(`cl-${k}-v`).textContent = raw == null || !v.online ? "–" : `${Math.round(raw)}${unit}`;
      const lv = k === "w" || !v.online ? "" : level(Math.round(raw ?? 0));
      $(`cl-${k}`).setAttribute("class", `cl-dial ${lv}`);
    }
  };
  if (CL.swept || reduceMotion() || document.body.dataset.view !== "overview") { CL.swept = true; set(); return; }
  // key-on test: the markings lit, the needles to full and back, then night panel and the cards slide in
  CL.swept = true;
  const svgs = document.querySelectorAll(".gauge-svg");
  svgs.forEach((g) => g.classList.add("keyon"));
  document.querySelector(".v-overview").classList.add("intro");
  // (a page in the background runs this frame late, after set(): then the needles stay where set() put them)
  requestAnimationFrame(() => { if (!settled) for (const k of Object.keys(DIALS)) $(`cl-${k}-n`).style.transform = `rotate(${ang(1)}deg)`; });
  setTimeout(set, 850);
  setTimeout(() => svgs.forEach((g) => g.classList.remove("keyon")), 1500);
}
cluster(); // the markings straight away; the needles and the key-on test when pve's numbers arrive
function openNeeds() { const d = $("needs-dlg"); if (d && !d.open) { hideTip(); d.showModal(); } }
// the top bar's "N things need you" opens the same list when you're on the board
document.getElementById("nxs-brief")?.addEventListener("click", (e) => { e.preventDefault(); location.hash = "#overview"; openNeeds(); });

// ---------- notifications (Overview): NEXUS's own pushes, every other ntfy topic, and Sonarr's and Radarr's history,
// the last day, newest first (/nexus/api/notices, every 60 s)
async function pollNotices() {
  if (document.hidden && $("notice-list").dataset.done) return;
  try {
    const r = await fetch("api/notices", { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    $("notice-list").dataset.done = "1";
    $("notice-list").innerHTML = d.items.length ? d.items.map((n) => `<div class="ntc ${n.level}">
        <div class="n-top"><span class="n-src">${esc(n.src)}</span><span class="n-at" title="${esc(new Date(n.at * 1000).toLocaleString("en-AU"))}">${ago(n.at)}</span></div>
        <div class="n-t">${n.level ? `<span class="n-dot ${n.level}"></span>` : ""}${esc(n.title || n.text)}</div>
        ${n.title && n.text ? `<div class="n-d">${esc(n.text)}</div>` : ""}</div>`).join("")
      : `<p class="empty">Nothing in the last day.</p>`;
    $("notice-meta").textContent = d.items.length ? `Last day` : "";
    const down = d.sources.filter((x) => !x.ok);
    $("notice-src").innerHTML = down.length ? `Not answering: ${down.map((x) => `<span title="${esc(x.error || "")}">${esc(x.name)}</span>`).join(", ")}.` : "";
  } catch (e) {
    $("notice-src").textContent = `Couldn't load notifications (${e.message}). Trying again shortly.`;
  }
}
pollNotices();
setInterval(pollNotices, 60000);

// ---------- the Overview's clock, weather and calendar (the weather comes from /static/weather.js's reading; the
// calendar is the next week of Google Calendar, /nexus/api/calendar, every 5 minutes)
function heroTick() {
  const d = new Date();
  $("hero-time").textContent = clockTime(d);
  $("hero-date").textContent = d.toLocaleDateString("en-AU", { weekday: "long", day: "numeric", month: "long" }).replace(/,/g, "");
}
heroTick();
setInterval(heroTick, 5000);
function heroWx() {
  const w = window.nxsWx, b = $("hero-wx");
  if (!w) return;
  b.innerHTML = `${w.icon}<span class="hw-now">${w.temp}°</span><span class="hw-txt">${esc(w.sky)}<small>${w.lo}–${w.hi}°${w.rain ? `, ${w.rain}% rain` : ""}</small></span>`;
  b.setAttribute("aria-label", `${w.temp} degrees, ${w.sky}. Today and the week`);
  b.hidden = false;
}
document.addEventListener("nxs-weather", heroWx);
$("hero-wx").addEventListener("click", () => window.nxsWx?.open());
heroWx();

const sameDay = (a, b) => a.toDateString() === b.toDateString();
function calDay(t) {
  const now = new Date(), tmr = new Date(now.getFullYear(), now.getMonth(), now.getDate() + 1);
  return sameDay(t, now) ? "Today" : sameDay(t, tmr) ? "Tomorrow" : t.toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" }).replace(/,/g, "");
}
const calTime = (t) => t.toLocaleTimeString("en-AU", { hour: "numeric", minute: "2-digit", hour12: true }).replace(/\s/g, " ").replace(":00", "").toLowerCase();
async function pollCal() {
  if (document.hidden && $("cal-list").dataset.done) return;
  try {
    const r = await fetch("api/calendar", { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const d = await r.json();
    $("hero-cal").hidden = !d.enabled;
    if (!d.enabled) return;
    $("cal-list").dataset.done = "1";
    let last = "";
    const rows = d.events.slice(0, 5).map((e) => {
      const s = new Date(e.start * 1000), end = new Date(e.end * 1000 - 1), now = new Date();
      // an all-day event that's already started (a trip) shows as today's, with when it ends
      const day = calDay(e.all_day && s < now ? now : s), show = day !== last ? day : "";
      last = day;
      const when = e.all_day ? "All day" : calTime(s);
      const sub = [e.all_day && !sameDay(s, end) ? `until ${calDay(end).replace(/^(Today|Tomorrow)$/, (x) => x.toLowerCase())}` : "", e.where].filter(Boolean).join(", ");
      return `<li><span class="c-day">${esc(show)}</span><span class="c-when">${esc(when)}</span>
        <span class="c-what">${esc(e.title)}${sub ? `<small>${esc(sub)}</small>` : ""}</span></li>`;
    });
    $("cal-list").innerHTML = rows.length ? rows.join("") : `<li class="c-none">Nothing on this week.</li>`;
    if (d.error && !rows.length) $("cal-list").innerHTML = `<li class="c-none">Google Calendar didn't answer. Trying again shortly.</li>`;
  } catch {
    if (!$("cal-list").dataset.done) { $("hero-cal").hidden = false; $("cal-list").innerHTML = `<li class="c-none">Couldn't load the calendar. Trying again shortly.</li>`; }
  }
}
pollCal();
setInterval(pollCal, 300000);

// ---------- the dock's app dialogs: Sonarr, Radarr, qBittorrent (everything downloading) and Seerr open their recent
// activity over the page, with a button to the full app. Other apps open straight away. Ctrl/⌘-click still opens the app.
const APP_DLG = { Sonarr: "sonarr", Radarr: "radarr", qBittorrent: "downloads", Seerr: "seerr" };
const appDlg = { kind: null, name: "", url: "", icon: "" };
document.addEventListener("click", (e) => {
  const a = e.target.closest(".qlink");
  const kind = a && APP_DLG[a.dataset.open];
  if (!kind || e.button || e.metaKey || e.ctrlKey || e.shiftKey) return;
  e.preventDefault();
  hideTip();
  Object.assign(appDlg, { kind, name: a.dataset.open, url: a.href, icon: a.querySelector(".ico")?.outerHTML || "" });
  drawAppDlg(null);
  $("app-dlg").showModal();
  if (kind !== "seerr") loadAppDlg();
});
async function loadAppDlg() {
  const kind = appDlg.kind;
  try {
    const r = await fetch(`api/app/${kind}`, { cache: "no-store" });
    const d = await r.json();
    if (appDlg.kind === kind) drawAppDlg(r.ok ? d : { errors: [d.error || `HTTP ${r.status}`], queue: [], history: [] });
  } catch (e) { if (appDlg.kind === kind) drawAppDlg({ errors: [e.message], queue: [], history: [] }); }
}
function drawAppDlg(d) {
  const k = appDlg.kind, head = `<header class="dlg-bar">${appDlg.icon}<h2>${esc(appDlg.name)}</h2><span class="spacer"></span>
      <a class="btn" href="${esc(appDlg.url)}" target="_blank" rel="noopener">Open ${esc(appDlg.name)}</a>
      <button type="button" class="icon-x" data-close aria-label="Close">×</button></header>`;
  let body;
  if (k === "seerr") {
    const all = (view?.requests || []).slice().sort((a, b) => (a.state === "pending" ? 0 : 1) - (b.state === "pending" ? 0 : 1) || (b.at || 0) - (a.at || 0));
    body = all.length ? `<div class="media-list">${all.slice(0, 30).map(reqRow).join("")}</div>` : `<p class="empty">No requests yet.</p>`;
  } else if (!d) body = `<p class="empty">Loading…</p>`;
  else {
    const q = d.queue.map((x) => `<div class="dl-row${x.problem ? " warn" : ""}"><div class="dl-t ellipsis">${k === "downloads" ? `<span class="n-src">${esc(x.src)}</span>` : ""}${esc(x.title)}</div>
        <div class="bar${x.problem ? " warn" : ""}"><i style="width:${Math.round(x.progress * 100)}%"></i></div>
        <div class="dl-m">${Math.round(x.progress * 100)}%${x.state ? `, ${esc(x.state)}` : ""}${x.left ? `, ${esc(x.left)} left` : ""}</div></div>`).join("");
    const h = d.history.map((x) => `<div class="ntc ${x.level}"><div class="n-top"><span class="n-src">${esc(x.text)}</span><span class="n-at">${ago(x.at)}</span></div>
        <div class="n-t">${x.level ? `<span class="n-dot ${x.level}"></span>` : ""}${esc(x.title)}</div></div>`).join("");
    body = `${d.errors.map((m) => `<p class="empty warn-line">${esc(m)}</p>`).join("")}
      <div class="sub-head">Downloading now</div>${q || `<p class="empty">Nothing downloading.</p>`}
      ${k !== "downloads" ? `<div class="sub-head">The last day</div>${h || `<p class="empty">Nothing in the last day.</p>`}` : ""}`;
  }
  $("app-dlg-body").innerHTML = head + `<div class="app-body">${body}</div>`;
}

// ---------- machines (Overview): a summary in Proxmox's terms, the machines themselves, the VMs and the containers:
// how many are on, and the names of any with a problem. The Lab (and Devices) have every one in full.
function machines(v) {
  const hosts = v.map.hosts, guests = hosts.flatMap((h) => (h.guests || []).filter((g) => !g.off));
  const down = (n) => n.state === "down" || n.led === "off", on = (n) => n.led === "on" || n.led === "warn";
  const groups = [["Machines", hosts, "/devices"], ["VMs", guests.filter((g) => g.kind === "VM"), "#network"], ["Containers", guests.filter((g) => g.kind !== "VM"), "#network"]];
  $("mach").innerHTML = groups.map(([label, list, href]) => {
    const bad = list.filter(down), warn = list.filter((n) => !down(n) && n.led === "warn"), idle = list.filter((n) => !on(n) && !down(n));
    const cls = bad.length ? "bad" : warn.length ? "warn" : "";
    const words = [...bad.map((n) => `${n.name} is down`), ...warn.map((n) => `${n.name} has a problem`)];
    const sub = words.length ? words.join(", ") : idle.length ? `${idle.map((n) => n.name).join(", ")} not reporting` : "All up";
    return `<a class="mstat ${cls}" href="${href}" target="_self"><span class="ms-l">${label}</span>
      <span class="ms-n">${list.filter(on).length}<span> of ${list.length} on</span></span><span class="ms-sub">${esc(sub)}</span></a>`;
  }).join("");
}

// ---------- watching
function watching(v) {
  const m = v.media, src = m.sources;
  const dot = (k, label) => `<span title="${label}: ${src[k] === "ok" ? "connected" : src[k] === "off" ? "not set up" : "not answering"}">
    <span class="led ${src[k] === "ok" ? "on" : src[k] === "off" ? "" : "off"}" style="width:6px;height:6px"></span> ${label}</span>`;
  $("watch-src").innerHTML = `${dot("plex", "PLEX")}${dot("jellyfin", "JELLYFIN")}`;
  count("watch-meta", m.now.length, m.now.length ? "live" : "");
  $("now").innerHTML = m.now.length ? m.now.map((s) =>
    `<div class="nowcard">${poster(s.img, s.title, true)}
       <div class="body">
         <div class="m mono" style="display:flex;gap:6px;align-items:center">${srcTag(s.src)}<span class="state">${esc(s.state || "")}</span></div>
         <div class="t ellipsis">${esc(s.title)}</div>
         <div class="s ellipsis" style="font-size:12px">${esc(s.sub)}</div>
         <div class="m" style="font:10.5px var(--font-mono);color:var(--muted)">${esc(s.user || "")} · ${esc(s.player || "")}${s.transcode ? ` · ${esc(s.transcode)}` : ""}</div>
         <div class="bar ${s.state === "playing" ? "" : "warn"}"><i style="width:${Math.min(100, s.pct || 0)}%"></i></div>
       </div></div>`).join("")
    : `<p class="empty"><span class="led"></span>Nothing playing right now.</p>`;
  const shown = m.recent;
  $("history").innerHTML = m.recent.length ? shown.map((h) =>
    `<div class="mrow">${poster(h.img, h.title)}<div class="body">
       <div class="t ellipsis">${esc(h.title)}</div><div class="s ellipsis">${esc(h.sub)}</div>
       <div class="m">${srcTag(h.src)}${esc(h.user || "")} · ${ago(h.at)}${h.pct && h.pct < 90 ? ` · ${h.pct}%` : ""}</div>
     </div></div>`).join("") : `<p class="empty">No history yet.</p>`;
}

// ---------- requests (Seerr)
const REQ = { pending: ["warn", "Waiting"], approved: ["", "Approved"], processing: ["", "Searching"], downloading: ["ok", "Downloading"],
              partial: ["", "Partly ready"], available: ["", "Ready"], declined: ["bad", "Declined"], failed: ["bad", "Failed"] };
function requests(v) {
  const all = v.requests || [];
  const pend = all.filter((r) => r.state === "pending").length, act = all.filter((r) => ["approved", "processing", "downloading", "partial"].includes(r.state)).length;
  count("req-meta", pend || act, pend ? "warn" : "");
  const list = all.filter((r) => reqFilter === "all" || (reqFilter === "available" ? ["available", "partial"].includes(r.state)
    : ["pending", "approved", "processing", "downloading"].includes(r.state)));
  const order = { pending: 0, downloading: 1, processing: 2, approved: 3, partial: 4 };
  list.sort((a, b) => (order[a.state] ?? 9) - (order[b.state] ?? 9) || (b.at || 0) - (a.at || 0));
  $("reqs").innerHTML = list.length ? list.map(reqRow).join("") : `<p class="empty">${reqFilter === "all" ? "No requests yet." : "Nothing here."}</p>`;
  if ($("app-dlg").open && appDlg.kind === "seerr") drawAppDlg(null); // the Seerr dialog follows the same list
}
function reqRow(r) {
    const [cls, label] = REQ[r.state] || ["", r.state];
    const kind = r.type === "tv" ? `TV${r.seasons?.length ? ` · S${r.seasons.join(", S")}` : ""}` : "MOVIE";
    return `<div class="mrow">${poster(r.poster, r.title)}<div class="body">
      <div class="t ellipsis">${esc(r.title)}${r.year ? ` <span class="muted" style="font-weight:400">(${esc(r.year)})</span>` : ""}</div>
      <div class="m"><span class="state ${cls}">${label}</span><span>${esc(kind)}</span></div>
      <div class="m">${esc(r.by || "")} · ${ago(r.at)}</div>
      ${r.state === "downloading" && r.pct != null ? `<div class="bar" style="margin-top:4px"><i style="width:${r.pct}%"></i></div>
        <div class="m">${r.pct}%${r.eta ? ` · ${until(r.eta)}` : ""}</div>` : ""}
      ${r.state === "pending" ? `<div class="row-actions">${btn(["seerr-approve", r.id, "Approve"])}${btn(["seerr-decline", r.id, "Decline"])}</div>` : ""}
    </div></div>`;
}
$("req-filter").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-f]");
  if (!b) return;
  reqFilter = b.dataset.f;
  for (const x of $("req-filter").children) { x.classList.toggle("on", x === b); x.setAttribute("aria-selected", x === b); }
  if (view) requests(view);
});

// ---------- the network map
const GLOBE = `<svg class="glyph" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.6" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3 12h18M12 3c2.5 2.6 3.8 5.6 3.8 9s-1.3 6.4-3.8 9c-2.5-2.6-3.8-5.6-3.8-9S9.5 5.6 12 3z"/></svg>`;
function rates(n, quiet, short) { // short: "29 Mb/s" for the small map nodes, "29 Mbit/s" everywhere else
  const f = (x) => short ? rate(x).replace("bit/s", "b/s").replace(" b/s", " b/s") : rate(x);
  return `<span class="rates${quiet ? " quiet" : ""}"><span class="dn">↓ ${f(n?.down)}</span><span class="up">↑ ${f(n?.up)}</span></span>`;
}
const NODES = new Map(); // "h:pve" / "g:114" -> the node from /api/overview, for hover cards and the dialog
const ledWord = (l) => ({ on: "UP", warn: "HAS A PROBLEM", off: "DOWN" })[l] || "NO MONITOR";
const ledChip = (l) => ({ on: "ok", warn: "warn", off: "bad" })[l] || "neutral";
const bare = (html) => html.replace(/^<span class="rates[^"]*">|<\/span>$/g, "");
// The internet door, under the public IP: what the internet can reach (only through the edge on LXC 104), and whether
// the last check from inside agreed. Red when an internal name answered on the public IP.
const doorState = (d) => !d?.check ? "" : d.check.probe[0] === "open" ? "bad" : Object.values(d.check.names).some((x) => x[0] !== "open") ? "warn" : "ok";
const DOOR_WORD = { open: "answers", refused: "refused", silent: "no answer" };
function doorTip(d) {
  if (!d) return "";
  const c = d.check, st = doorState(d);
  const li = (n, r, good) => `<li class="${r ? (good ? "" : r[0] === "open" ? "bad" : "warn") : ""}">${esc(n)}${r ? ` · ${DOOR_WORD[r[0]] || r[0]}${r[1] ? ` (${r[1]})` : ""}` : ""}</li>`;
  return `<div class="tip-sub">Open to the internet <span class="chip chip-sm ${st ? ledChip({ ok: "on", warn: "warn", bad: "off" }[st]) : "neutral"}">${
      { ok: "ONLY THESE", warn: "CHECK", bad: "LEAKING" }[st] || "NOT CHECKED"}</span></div>
    <div class="tip-why">Router forwards :${d.port} to the ${esc(d.to)}. It serves only:</div>
    <ul class="tip-list">${d.names.map((n) => li(n, c?.names[n], c?.names[n]?.[0] === "open")).join("")}${
      li(`${d.probe} (internal, must be refused)`, c?.probe, c?.probe?.[0] !== "open")}</ul>
    ${c ? `<div class="tip-read">Checked ${ago(c.at)} from inside, through the public IP</div>` : ""}`;
}
function doorLine(d) {
  if (!d) return "";
  const st = doorState(d), short = d.names.map((n) => n.split(".")[0]).join(" · ");
  return `<div class="door ${st}" title="Open to the internet">${st === "bad" ? "OPEN TO EVERY HOST" : `:${d.port} → EDGE → ${esc(short)}`}</div>`;
}
function map(v) {
  const m = v.map, up = m.uplink;
  NODES.clear();
  for (const h of m.hosts) {
    NODES.set(`h:${h.id}`, { ...h, key: `h:${h.id}` });
    for (const g of h.guests || []) NODES.set(`g:${g.id}`, { ...g, key: `g:${g.id}`, host: h.name });
  }
  const live = m.hosts.flatMap((h) => h.guests || []).filter((g) => !g.off);
  $("map-meta").innerHTML = `${live.filter((g) => g.state === "up").length}/${live.length} GUESTS UP`;
  $("tier-top").innerHTML =
    `<div class="node node-inet" data-wire="inet" data-tip="inet">${GLOBE}<div style="min-width:0"><div class="nm">Internet</div>
       ${m.wan ? `<div class="ip-pub">${esc(m.wan.ip)}</div><div class="ad">${esc([m.wan.isp, m.wan.city].filter(Boolean).join(" · "))}</div>`
               : `<div class="ad">Public IP unknown</div>`}${doorLine(m.door)}</div>
       ${m.wan?.ip ? `<button type="button" class="copy-ip" data-copy="${esc(m.wan.ip)}" aria-label="Copy public IP" title="Copy">
         <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="1"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/></svg></button>` : ""}</div>
     <a class="node" data-wire="router" data-tip="router" href="${esc(m.router.url)}">${icon(m.router.icon, "Router")}
       <div style="min-width:0"><div class="nm">Router</div><div class="ad">${esc(m.router.sub)}</div></div></a>
     <div class="node node-sw" data-wire="switch" data-tip="switch">${SWITCH_ICON}
       <div style="min-width:0"><div class="nm">Switch</div><div class="ad">${esc(v.network.switch.model)}</div>
         <div class="sw-mini" aria-hidden="true">${v.network.switch.ports.map((p) => `<i class="${p.state}${p.sfp ? " sfp" : ""}"></i>`).join("")}</div></div></div>`;
  const head = (h) => `<button type="button" class="hostcard-head" data-node="h:${esc(h.id)}" aria-label="${esc(h.name)}: details">${icon(h.icon, h.name)}
        <span class="txt"><span class="nm">${esc(h.name)}</span><span class="ad ellipsis">${esc(h.sub)}</span>${h.model ? `<span class="model ellipsis">${esc(h.model)}</span>` : ""}</span>
        <span data-rates="h:${esc(h.id)}">${h.net ? rates(h.net) : h.led && h.led !== "off" ? `<span class="rates quiet"><span class="dn">NOT MEASURED</span></span>` : ""}</span>
        <span class="led ${h.led || ""}"></span></button>`;
  const card = (h) => {
    if (h.guests?.length) {
      const inside = h.guests.filter((g) => !g.off).sort((a, b) => a.id - b.id), retired = h.guests.filter((g) => g.off);
      return `<div class="hostcard pve" data-wire="${esc(h.id)}">${head(h)}
        <div class="enclosure">
          <div class="enc-label" data-bridge><b>Inside pve</b> · vmbr0 bridge · ${inside.filter((g) => g.state === "up").length} of ${inside.length} running</div>
          <div class="guests">${inside.map(gnode).join("")}</div>
          ${retired.length ? `<div class="retired-line" title="Stopped, waiting to be deleted">RETIRED · ${retired.map((g) =>
            `<span class="${g.state === "up" ? "on-again" : ""}">${g.id} ${esc(g.name)}${g.state === "up" ? " (running!)" : ""}</span>`).join(" · ")}</div>` : ""}
        </div></div>`;
    }
    return `<div class="hostcard" data-wire="${esc(h.id)}">${head(h)}${h.ctrs?.length ? `<div class="host-ctrs">${ctrs(h)}</div>` : ""}<div class="svcs">${(h.services || []).map(([n, u, ic]) =>
      `<a class="chiplink" href="${esc(u)}" data-node="h:${esc(h.id)}" data-open="${esc(n)}">${icon(ic, n, true)}<span class="ellipsis">${esc(n)}</span></a>`).join("")}</div></div>`;
  };
  const main = m.hosts.filter((h) => h.guests?.length), side = m.hosts.filter((h) => !h.guests?.length);
  $("tier-hosts").innerHTML = main.map(card).join("") + `<div class="side-hosts">${side.map(card).join("")}</div>`;
  requestAnimationFrame(wires);
  if ($("dlg").open && $("dlg").dataset.key) openNode($("dlg").dataset.key, true);
}
// ---------- the Network tab: the switch's front panel and both AdGuards
const SWITCH_ICON = `<svg class="glyph" viewBox="0 0 24 24" width="22" height="22" fill="none" stroke="currentColor" stroke-width="1.6" stroke-linecap="round" aria-hidden="true"><rect x="2" y="7" width="20" height="10" rx="1.5"/><path d="M5.5 12h2M9.5 12h2M13.5 12h2M17.5 12h1"/></svg>`;
const PORT_WORD = { up: "UP", down: "DOWN", empty: "EMPTY", unknown: "NOT CHECKED" };
const PORT_LED = { up: "on", down: "off" };
// an RJ45 socket (the latch notch at the bottom, eight pins at the top), or the SFP cage
const SOCKET = `<svg class="sock" viewBox="0 0 32 28" aria-hidden="true"><path class="s-body" d="M3 3h26v17h-7v5H10v-5H3z"/><path class="s-pins" d="M8 5v4M10.5 5v4M13 5v4M15.5 5v4M18 5v4M20.5 5v4M23 5v4M25.5 5v4"/></svg>`;
const CAGE = `<svg class="sock" viewBox="0 0 32 28" aria-hidden="true"><path class="s-body" d="M2 7h28v14H2z"/><path class="s-pins" d="M6 14h20"/></svg>`;
function portLine(p) { // what's under a port: what answers there, and its traffic when something measures it
  if (p.state === "empty") return "";
  if (p.state === "unknown") return "Not checked";
  if (p.state === "down") return "No answer";
  return p.net ? rates(p.net, false, true) : ""; // up says it all; what answered, and how fast, is in the hover card
}
function network(v) {
  const sw = v.network.switch, used = sw.ports.filter((p) => p.state !== "empty"), up = used.filter((p) => p.state === "up").length;
  $("sw-meta").textContent = sw.checked ? `${up} of ${used.length} up` : "Not checked";
  $("sw-model").textContent = `${sw.model}, unmanaged`;
  $("switch").classList.toggle("has-bad", used.some((p) => p.state === "down"));
  const col = (p) => `<button type="button" class="swp-port ${p.state}${p.uplink ? " uplink" : ""}${p.sfp ? " sfp" : ""}" data-tip="port" data-n="${p.n}"
      aria-label="Port ${p.n}${p.name ? `, ${esc(p.name)}` : ""}: ${PORT_WORD[p.state].toLowerCase()}">
      <span class="swp-top"><span class="led ${PORT_LED[p.state] || ""}"></span><span class="swp-n">${p.sfp ? "SFP" : p.n}</span></span>
      ${p.sfp ? CAGE : SOCKET}
      <span class="swp-lbl"><b class="ellipsis">${esc(p.name || (p.sfp ? "No module" : "Empty"))}</b>${p.ip ? `<span class="ellipsis">.${esc(p.ip.split(".").pop())}</span>` : ""}
        <span class="swp-st ellipsis">${portLine(p)}</span></span></button>`;
  $("sw").innerHTML = `<div class="swp">
      <div class="swp-face">
        <div class="swp-grid">
          <span class="swp-poe" style="grid-column: 1 / ${sw.poe + 1}">PoE+ on 1 to ${sw.poe}</span>
          <span class="swp-up" style="grid-column: ${sw.uplink}">Uplink</span>
          ${sw.ports.map(col).join("")}
        </div>
      </div>
      <ul class="swp-list">${used.map((p) => `<li class="${p.state}" data-tip="port" data-n="${p.n}" role="button" tabindex="0"><span class="led ${PORT_LED[p.state] || ""}"></span><b>${p.n}</b>
        <span class="nm"><b class="ellipsis">${esc(p.name)}</b><i>${esc(p.ip)}</i></span><span class="swp-st">${portLine(p)}</span></li>`).join("")}</ul>
    </div>`;
  if ($("dlg").open && $("dlg").dataset.key?.startsWith("p:")) openPort(+$("dlg").dataset.key.slice(2), true);
  const dn = v.network.dns, answering = dn.filter((d) => d.led && d.led !== "off").length;
  $("dns-meta").textContent = dn.every((d) => d.led == null) ? "Not checked" : `${answering} of ${dn.length} answering`;
  $("dns").classList.toggle("has-bad", dn.some((d) => d.led === "off"));
  $("dns").classList.toggle("has-warn", !dn.some((d) => d.led === "off") && dn.some((d) => d.led === "warn"));
  const num = (n) => n == null ? "" : n.toLocaleString("en-AU");
  $("dns-list").innerHTML = dn.map((d, i) => {
    const st = d.stats, pct = st && st.queries ? (100 * st.blocked / st.queries) : null;
    return `<a class="dns-card" href="${esc(d.web)}" data-tip="dns" data-i="${i}">
      <span class="dns-head"><span class="led ${d.led || ""}"></span><b class="ellipsis">${esc(d.name)}</b>${d.ms != null ? `<span class="dns-ms">${d.ms} ms</span>` : ""}</span>
      <span class="dns-sub">${esc(d.ip)}, ${esc(d.note)}</span>
      ${st ? `<span class="dns-stats">
          <span><b>${num(st.queries)}</b><i>queries, last ${esc(st.period)}</i></span>
          <span><b>${pct == null ? "0" : pct.toFixed(1)}%</b><i>blocked (${num(st.blocked)})</i></span>
          <span><b>${st.avg_ms} ms</b><i>average to answer</i></span></span>`
        : `<span class="dns-why ${d.led === "off" ? "bad" : d.led === "warn" ? "warn" : ""}">${esc(d.why)}</span>`}
      ${st && !st.on ? `<span class="dns-why warn">Protection is off: nothing is being blocked</span>` : ""}</a>`;
  }).join("");
}
function portTip(p) {
  const led = PORT_LED[p.state] || "", chip = p.state === "down" ? "bad" : p.state === "up" ? "ok" : "neutral";
  const why = p.state === "empty" ? (p.sfp ? "No SFP module in the cage." : "Nothing plugged in.")
    : p.state === "unknown" ? "NEXUS couldn't run its checks, so this port's state isn't known."
    : p.state === "down" ? `Nothing answered on ${esc(p.what)} (:${p.tcp}) at ${esc(p.ip)}. Unplugged, off or crashed: an unmanaged switch can't say which.`
    : `${esc(p.what)} (:${p.tcp}) at ${esc(p.ip)} answered (${p.ms} ms to connect).`;
  return `<div class="tip-head"><span class="led ${led}"></span><b>Port ${p.sfp ? `${p.n} (SFP)` : p.n}${p.name ? `, ${esc(p.name)}` : ""}</b><span class="chip chip-sm ${chip}">${PORT_WORD[p.state]}</span></div>
    <div class="tip-why">${why}</div>
    ${p.uplink ? `<div class="tip-read">The uplink to the router</div>` : ""}${p.poe ? `<div class="tip-read">PoE+ port</div>` : ""}
    ${p.ip ? `<div class="tip-addr"><span>IP</span><b>${esc(p.ip)}</b><span>MAC</span><b>${esc(p.mac || "not known")}</b></div>` : ""}
    ${p.state === "up" ? `<div class="tip-read">${p.net ? rates(p.net) : "Traffic isn't measured on this port"}</div>` : ""}
    ${p.state === "empty" ? "" : `<div class="tip-foot">Click for details and links.</div>`}`;
}
function openPort(n, refresh) {
  const p = view.network.switch.ports[n - 1], dlg = $("dlg");
  if (!p || p.state === "empty") return;
  hideTip();
  dlg.dataset.key = `p:${n}`;
  const chip = p.state === "down" ? "bad" : p.state === "up" ? "ok" : "neutral";
  const copy = (v, what) => v ? `<b class="kv-copy">${esc(v)}<button type="button" class="copy-ip" data-copy="${esc(v)}" aria-label="Copy ${what}" title="Copy">
      <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><rect x="9" y="9" width="11" height="11" rx="1"/><path d="M5 15V5a1 1 0 0 1 1-1h10"/></svg></button></b>` : "<b>Not known</b>";
  const kind = [p.poe && "PoE+", p.uplink && "the uplink to the router", p.sfp && "SFP"].filter(Boolean).join(", ");
  const why = p.state === "unknown" ? "NEXUS couldn't run its checks, so this port's state isn't known."
    : p.state === "down" ? `Nothing answered on ${p.what} (:${p.tcp}). Unplugged, off or crashed: an unmanaged switch can't say which.`
    : `${p.what} (:${p.tcp}) answered, ${p.ms} ms to connect.`;
  $("dlg-body").innerHTML = `
    <header class="dlg-head"><span class="ico port-ico ${p.state}">${p.sfp ? CAGE : SOCKET}<b>${p.n}</b></span>
      <div class="txt"><div class="dlg-title">${esc(p.name)}</div><div class="ad">Port ${p.n} on the switch${kind ? `, ${esc(kind)}` : ""}</div>
        ${p.model ? `<div class="model">${esc(p.model)}</div>` : ""}</div>
      <span class="chip ${chip}"><span class="chip-dot"></span>${PORT_WORD[p.state]}</span>
      <button type="button" class="icon-x" data-close aria-label="Close">×</button></header>
    <p class="dlg-why"><span class="led ${PORT_LED[p.state] || ""}"></span>${esc(why)}</p>
    <ul class="kv-mini port-kv">
      <li><span>IP address</span>${copy(p.ip, "IP address")}</li>
      <li><span>MAC address</span>${copy(p.mac, "MAC address")}</li>
      <li><span>Checked on</span><b>${esc(p.what)}, TCP ${p.tcp}</b></li>
      <li><span>Traffic</span><b>${p.net ? rates(p.net) : "Not measured on this port"}</b></li>
    </ul>
    <p class="muted port-note">The switch has no link lights to read, so the light is NEXUS connecting to ${esc(p.ip)} every 20 s.</p>
    <footer class="dlg-foot">${(p.links || []).map(([t, u]) => `<a class="btn small secondary" href="${esc(u)}">${esc(t)}</a>`).join("")}
      ${p.host ? `<button type="button" class="btn small secondary" data-machine="h:${esc(p.host)}">${esc(p.name)} details</button>` : ""}
      <span class="spacer"></span><span class="muted mono" style="font-size:10.5px">ESC TO CLOSE</span></footer>`;
  if (!refresh && !dlg.open) dlg.showModal();
}
function switchTip() {
  const sw = view.network.switch;
  return `<div class="tip-head"><b>Switch</b><span class="chip chip-sm neutral">${esc(sw.model)}</span></div>
    <ul class="tip-list">${sw.ports.filter((p) => p.state !== "empty").map((p) =>
      `<li class="${p.state === "down" ? "bad" : ""}">Port ${p.n}: ${esc(p.name)}, ${PORT_WORD[p.state].toLowerCase()}</li>`).join("")}</ul>
    <div class="tip-foot">Every wired machine plugs in here. The Wi-Fi ones go straight to the router.</div>`;
}
function dnsTip(d) {
  const st = d.stats;
  return `<div class="tip-head"><span class="led ${d.led || ""}"></span><b>${esc(d.name)}</b><span class="chip chip-sm ${ledChip(d.led)}">${
      d.led === "off" ? "DOWN" : d.led === "warn" ? "CHECK" : d.led ? "ANSWERING" : "NOT CHECKED"}</span></div>
    <div class="tip-why">${esc(d.why)}</div>
    ${st ? `<div class="tip-read">AdGuard ${esc(st.version || "")}, protection ${st.on ? "on" : "off"}</div>` : ""}
    <div class="tip-foot">The light is a lookup of ${esc(view.network.probe)} on port 53, every 20 s. Click to open its admin page.</div>`;
}

// every guest tile looks the same at every size and every refresh: name, ↓/↑ rates, a small traffic graph. Its apps and
// open issues are in the hover card and the details dialog
function gnode(g) {
  const cls = g.state === "down" || g.led === "off" ? "down" : g.led === "warn" ? "warn" : "";
  return `<div class="gnode ${cls}" role="button" tabindex="0" data-g="${g.id}" data-node="g:${g.id}" aria-label="${esc(g.kind || "LXC")} ${g.id} ${esc(g.name)}: details">
    <span class="top"><span class="led ${g.led || ""}"></span><span class="id">${g.kind === "VM" ? "VM " : ""}${g.id}</span>
      <span class="nm ellipsis">${esc(g.name)}</span>${g.tag ? `<span class="gtag" title="${g.tag === "DOOR" ? "The internet comes in here (edge)" : "Reachable from the internet"}">${esc(g.tag)}</span>` : ""}</span>
    <span data-rates="${g.id}">${g.state === "up" ? rates(g.net, false, true) : `<span class="rates quiet"><span class="dn">${g.state === "down" ? "NOT RUNNING" : "—"}</span></span>`}</span>
    <svg class="spark" data-spark="${g.id}" viewBox="0 0 100 18" preserveAspectRatio="none"></svg>${ctrs(g)}</div>`;
}
// one square per Docker container the machine's client reports (what the old Map page showed): green running, amber
// not running or unhealthy, red crashed or the machine is offline, grey stopped on purpose (exited cleanly). Hover for its name and state.
const CTR_WORD = { ok: "running", warn: "needs a look", bad: "stopped", off: "stopped" };
function ctrs(n) {
  if (!n.ctrs?.length) return "";
  return `<span class="ctrs" aria-label="${n.ctrs.length} containers">${n.ctrs.map((c) =>
    `<i class="${esc(c.state)}" title="${esc(c.name)}: ${esc(c.status || CTR_WORD[c.state] || "")}${c.health ? ` (${esc(c.health)})` : ""}"></i>`).join("")}</span>`;
}
const BUSY = 20000; // bytes/s: below this a link is idle (grey, still); above it green with a pulse, faster when busier
function flowStyle(n) {
  const r = n ? n.down + n.up : 0;
  if (r < BUSY) return { idle: true };
  const lg = Math.log10(r / BUSY);
  return { dur: Math.max(0.8, 4.5 - 1.1 * lg).toFixed(2), op: Math.min(1, 0.6 + 0.12 * lg).toFixed(2), rev: n.up > n.down };
}
// an M x y + H/V path with its bends rounded off
function rounded(d, R = 8) {
  const p = [], t = d.match(/[MHV]|-?[\d.]+/g);
  for (let i = 0; i < t.length;) {
    const c = t[i++], last = p[p.length - 1];
    if (c === "M") p.push([+t[i++], +t[i++]]);
    else if (c === "H") p.push([+t[i++], last[1]]);
    else p.push([last[0], +t[i++]]);
  }
  let out = `M${p[0][0]} ${p[0][1]}`;
  for (let i = 1; i < p.length - 1; i++) {
    const [a, b, c] = [p[i - 1], p[i], p[i + 1]];
    const r = Math.min(R, Math.hypot(b[0] - a[0], b[1] - a[1]) / 2, Math.hypot(c[0] - b[0], c[1] - b[1]) / 2);
    const to = (q) => { const L = Math.hypot(q[0] - b[0], q[1] - b[1]) || 1; return [b[0] + ((q[0] - b[0]) / L) * r, b[1] + ((q[1] - b[1]) / L) * r]; };
    const [s, e] = [to(a), to(c)];
    out += ` L${s[0]} ${s[1]} Q${b[0]} ${b[1]} ${e[0]} ${e[1]}`;
  }
  const z = p[p.length - 1];
  return `${out} L${z[0]} ${z[1]}`;
}
const sum = (list) => list.reduce((a, n) => ({ down: a.down + (n?.down || 0), up: a.up + (n?.up || 0) }), { down: 0, up: 0 });
// Wide screens: the centre column never scrolls, so the map is scaled to the room Willow leaves it. It's laid out
// wider (1/scale) before scaling, which lets mac-deb and the NAS sit beside pve instead of under it.
// The height doesn't fall steadily as the layout widens (guests jump from 2 to 3 to 4 a row), so it tries scales from
// the top down and keeps the first that fits. Refits only when the room or the set of machines changes.
let mapScale = 1, mapFitKey = "";
function fitMap() {
  const fit = $("topo-fit"), topo = $("topo");
  const key = [innerWidth, fit.clientWidth, fit.clientHeight, topo.querySelectorAll(".gnode, .hostcard").length].join(",");
  if (key === mapFitKey && topo.offsetHeight * mapScale <= fit.clientHeight + 1) return; // same room, still fits
  mapFitKey = key;
  topo.style.width = topo.style.transform = "";
  mapScale = 1;
  if (innerWidth <= 1360) return;
  const W = fit.clientWidth, avail = fit.clientHeight;
  if (!W || !avail) return;
  // the largest scale that still fits, up to 1.5x: a roomy box gets a bigger map, not a small one with space around it
  let s = 1.5;
  for (; s > 0.5; s -= 0.02) { topo.style.width = `${W / s}px`; if (topo.offsetHeight * s <= avail) break; }
  s = Math.max(s, 0.5);
  topo.style.width = `${W / s}px`;
  mapScale = s;
  topo.style.transform = `scale(${s})`;
}
function wires() {
  const topo = $("topo"), svg = $("wires");
  if (!view || !topo) return;
  fitMap();
  const T = topo.getBoundingClientRect(), s = mapScale;
  if (!T.width) return;
  // positions in the map's own (unscaled) pixels: the svg is inside the scaled map
  const R = (el) => { const r = el.getBoundingClientRect(); return { l: (r.left - T.left) / s, t: (r.top - T.top) / s, r: (r.right - T.left) / s, b: (r.bottom - T.top) / s, cx: ((r.left + r.right) / 2 - T.left) / s, cy: ((r.top + r.bottom) / 2 - T.top) / s }; };
  svg.setAttribute("viewBox", `0 0 ${topo.offsetWidth} ${topo.offsetHeight}`);
  const base = [], hot = [], flow = [], dots = [];
  // colour means traffic: a busy link is green with a pulse paced by its traffic; an idle or unmeasured one is a thin
  // grey line, "unknown" (no monitor says either way) dotted grey, "down" dashed red. Busy lines draw last, so a
  // stretch shared with an idle machine stays green.
  const wire = (d, n, state = "") => {
    d = rounded(d);
    const f = state ? { idle: true } : flowStyle(n);
    if (!f.idle) {
      hot.push(`<path class="w-base up" d="${d}"/>`);
      flow.push(`<path class="w-flow${f.rev ? " rev" : ""}" d="${d}" style="--dur:${f.dur}s;opacity:${f.op}"/>`);
    } else base.push(`<path class="w-base${state === "down" || state === "unknown" ? ` ${state}` : ""}" d="${d}"/>`);
  };
  const q = (s) => topo.querySelector(s);
  const inet = q('[data-wire="inet"]'), router = q('[data-wire="router"]'), swEl = q('[data-wire="switch"]');
  if (inet && router && swEl) {
    const a = R(inet), rt = R(router), b = R(swEl);
    wire(`M${a.cx} ${a.b} V${rt.t}`, view.map.uplink); // the internet sits above the router, the switch under it
    const upl = view.network.switch.ports.find((p) => p.uplink);
    wire(`M${rt.cx} ${rt.b} V${b.t}`, null, upl?.state === "down" ? "down" : upl?.state === "up" ? "quiet" : "unknown");
    // lowest first, so where stacked hosts share the trunk, each stretch shows the state of the host it reaches first
    const all = [...topo.querySelectorAll(".hostcard")], wifi = (h) => view.map.hosts.find((x) => x.id === h.dataset.wire)?.wifi;
    for (const h of all.filter(wifi)) { // Wi-Fi: dashed, off the router's side and round the switch
      const r = R(h), x = Math.max(r.l + 24, Math.min(r.r - 24, r.cx));
      const cls = "w-base wifi";
      if (x > rt.r + 30) { // room beside the router: across, then down into its top
        base.push(`<path class="${cls}" d="${rounded(`M${rt.r} ${rt.cy} H${x} V${r.t}`)}"/>`);
        dots.push(`<text class="w-tag" x="${x - 6}" y="${rt.cy - 6}" text-anchor="end">WI-FI</text>`);
      } else { // narrow: out to the right edge, down, and into its side
        const lane = Math.min(topo.offsetWidth - 3, Math.max(rt.r, r.r) + 10), y = r.t + 24;
        base.push(`<path class="${cls}" d="${rounded(`M${rt.r} ${rt.cy} H${lane} V${y} H${r.r}`)}"/>`);
        dots.push(`<text class="w-tag" x="${lane - 6}" y="${y - 6}" text-anchor="end">WI-FI</text>`);
      }
    }
    const hosts = all.filter((h) => !wifi(h)).sort((x, y) => R(y).t - R(x).t);
    if (hosts.length) {
      const firstTop = Math.min(...hosts.map((h) => R(h).t)), busY = (b.b + firstTop) / 2; // b: the switch
      dots.push(`<text class="w-tag" x="${b.cx + 8}" y="${busY - 7}">LAN 192.168.50.0/24</text>`);
      for (const h of hosts) {
        const r = R(h), id = h.dataset.wire, info = view.map.hosts.find((x) => x.id === id);
        const lit = info?.led === "on" || info?.led === "warn";
        const state = info?.led === "off" ? "down" : info?.net ? "" : lit ? "quiet" : "unknown";
        if (id === "pve") { // into the lane on pve's left edge; it carries on down to the bridge (below)
          const x = r.l + 14;
          // one straight drop into the top of its lane: the row of other machines is set in from pve's edge so the
          // line runs down the gap on their left without crossing any of them
          wire(`M${b.cx} ${b.b} V${busY} H${x} V${r.t}`, info?.net, state);
        } else if (r.t - firstTop < 4) { // top row: straight down from the LAN bus
          const x = Math.max(r.l + 24, Math.min(r.r - 24, r.cx));
          wire(`M${b.cx} ${b.b} V${busY} H${x} V${r.t}`, info?.net, state);
        } else { // stacked under another host: off the same line pve's cable runs down (or a riser on its left), into its side
          const pveCard = topo.querySelector(".hostcard.pve");
          const x = pveCard && R(pveCard).l + 14 < r.l ? R(pveCard).l + 14 : Math.max(4, r.l - 12);
          wire(`M${b.cx} ${b.b} V${busY} H${x} V${r.t + 24} H${r.l}`, info?.net, state);
        }
      }
    }
  }
  // inside pve: the lane takes the uplink down to the vmbr0 bridge, the bridge feeds a bus over each row, each guest drops off its row
  const pve = q(".hostcard.pve"), label = pve && pve.querySelector("[data-bridge]");
  if (pve && label) {
    const card = R(pve), lab = R(label), x0 = card.l + 14;
    const guests = new Map(view.map.hosts.flatMap((h) => h.guests || []).map((g) => [String(g.id), g]));
    const nodes = [...pve.querySelectorAll(".gnode")].map((el) => ({ r: R(el), g: guests.get(el.dataset.g) }));
    const rows = new Map();
    for (const n of nodes) { const k = Math.round(n.r.t); rows.set(k, [...(rows.get(k) || []), n]); }
    const keys = [...rows.keys()].sort((a, b) => a - b);
    const bridgeY = lab.cy, total = sum(nodes.map((n) => n.g?.net)), pveNet = view.map.hosts.find((h) => h.id === "pve")?.net;
    wire(`M${x0} ${card.t} V${bridgeY}`, pveNet || total);
    const half = (parseFloat(getComputedStyle(pve.querySelector(".guests")).rowGap) || 32) / 2; // each row's bus runs mid-gap above it
    // the bends where the trunk turns into the last row and each row turns down into its last guest belong to one
    // path each, with a 16px stub before the bend (so rounded() can curve them), instead of two lines meeting
    const S = 16, lastY = keys.length ? keys[keys.length - 1] - half : 0;
    if (keys.length) wire(`M${x0} ${bridgeY} V${lastY - S}`, total);
    dots.push(`<rect class="w-bridge" x="${x0 - 5}" y="${bridgeY - 5}" width="10" height="10"/>`);
    for (const k of keys) {
      const row = rows.get(k).sort((a, b) => a.r.l - b.r.l), y = k - half;
      const end = row[row.length - 1].r.cx;
      wire(`${y === lastY ? `M${x0} ${y - S} V${y}` : `M${x0} ${y}`} H${end - S}`, sum(row.map((n) => n.g?.net)));
      for (const n of row) {
        const drop = n.r.cx === end ? `M${end - S} ${y} H${end} V${n.r.t}` : `M${n.r.cx} ${y} V${n.r.t}`;
        wire(drop, n.g?.net, n.g?.state === "down" ? "down" : n.g?.state === "up" ? "" : "unknown");
      }
    }
  }
  svg.innerHTML = base.join("") + hot.join("") + flow.join("") + dots.join("");
}
new ResizeObserver(() => requestAnimationFrame(wires)).observe(document.documentElement);

// live traffic: rates, sparklines and wire speed every 5 s, without redrawing the map
function remember(key, n) {
  const a = hist.get(key) || [];
  a.push({ d: n?.down || 0, u: n?.up || 0 });
  while (a.length > NET_HISTORY) a.shift();
  hist.set(key, a);
}
function spark(svg, a) {
  if (!a || a.length < 3) { svg.innerHTML = ""; return; }
  const max = Math.max(2000, ...a.map((s) => Math.max(s.d, s.u)));
  const y = (val) => (17 - Math.sqrt(val / max) * 15).toFixed(1);
  const pts = (k) => a.map((s, i) => `${((i / (a.length - 1)) * 100).toFixed(1)},${y(s[k])}`);
  const d = pts("d"), u = pts("u");
  svg.innerHTML = `<path d="M${d[0].split(",")[0]},18 L${d.join(" L")} L${d[d.length - 1].split(",")[0]},18 Z" fill="rgba(55,224,106,0.10)"/>
    <polyline points="${d.join(" ")}" fill="none" stroke="var(--green)" stroke-width="1.2" vector-effect="non-scaling-stroke"/>
    <polyline points="${u.join(" ")}" fill="none" stroke="var(--muted)" stroke-width="1" stroke-dasharray="2 2" vector-effect="non-scaling-stroke"/>`;
}
function applyNet(n) {
  if (!view || !n) return;
  view.map.uplink = n.uplink;
  for (const h of view.map.hosts) {
    const hn = h.id === "pve" ? n.uplink : (n.hosts || {})[h.id];
    if (hn !== undefined || h.id === "pve") {
      h.net = hn || null;
      remember(`h:${h.id}`, h.net);
      const el = document.querySelector(`[data-rates="h:${h.id}"]`);
      if (el && h.net) el.innerHTML = rates(h.net);
    }
    if (NODES.has(`h:${h.id}`)) NODES.get(`h:${h.id}`).net = h.net;
    for (const g of h.guests || []) {
      g.net = n.guests[String(g.id)] || null;
      if (NODES.has(`g:${g.id}`)) NODES.get(`g:${g.id}`).net = g.net;
      if (!g.off) remember(`g:${g.id}`, g.net);
      const el = document.querySelector(`[data-rates="${g.id}"]`);
      if (el && g.state === "up") el.innerHTML = rates(g.net, false, true);
      const sv = document.querySelector(`[data-spark="${g.id}"]`);
      if (sv) spark(sv, hist.get(`g:${g.id}`));
    }
  }
  if ($("dlg").open) dialogTraffic();
  wires();
}
async function pollNet() {
  if (document.hidden || !view) return;
  try { const r = await fetch("api/net", { cache: "no-store" }); if (r.ok) applyNet(await r.json()); } catch { /* the 30 s refresh says if it's down */ }
}

// ---------- hover cards: why a light is the colour it is
function tipHtml(el) {
  const nodeKey = el.dataset.node, tipKey = el.dataset.tip;
  if (tipKey === "inet") {
    const w = view.map.wan, u = view.map.uplink;
    return `<div class="tip-head"><span class="led on"></span><b>Internet</b></div>
      <div class="tip-why">${w ? `Public IP ${esc(w.ip)}${w.isp ? ` · ${esc(w.isp)}` : ""}` : "Public IP unknown"}</div>
      ${u ? `<div class="tip-read">${rates(u)}</div>` : ""}${doorTip(view.map.door)}<div class="tip-foot">Traffic on this link is pve's uplink, the only port measured.</div>`;
  }
  if (tipKey === "switch") return switchTip();
  if (tipKey === "port") return portTip(view.network.switch.ports[+el.dataset.n - 1]);
  if (tipKey === "dns") return dnsTip(view.network.dns[+el.dataset.i]);
  if (tipKey === "router") {
    return `<div class="tip-head"><b>Router</b><span class="chip chip-sm neutral">NO MONITOR</span></div>
      <div class="tip-why">ASUS RT-AX82U at 192.168.50.1 (rout.wiles.au). No monitoring client, so no light.</div><div class="tip-foot">Click to open its admin page.</div>`;
  }
  const n = NODES.get(nodeKey);
  if (!n) return "";
  const r = n.readings, opening = el.dataset.open;
  const label = nodeKey.startsWith("g:") ? `${n.kind || "LXC"} ${n.id} ${n.name}` : n.name;
  // hovering an app: its own light and problems first, then a line about the machine it runs on
  const issues = opening ? svcIssues(n, opening) : n.issues || [];
  const led = opening ? svcLed(n, opening) : n.led;
  const why = !opening ? n.why : issues.length ? plural(issues.length, "open problem")
    : n.state === "down" ? "Not running" : led ? "Up, nothing wrong" : "No monitor";
  const others = opening ? (n.issues || []).length - issues.length : 0;
  return `<div class="tip-head"><span class="led ${led || ""}"></span><b>${esc(opening || label)}</b><span class="chip chip-sm ${ledChip(led)}">${ledWord(led)}</span></div>
    <div class="tip-why">${esc(why || "")}</div>
    ${issues.length ? `<ul class="tip-list">${issues.slice(0, 4).map((i) => `<li class="${i.level}">${esc(i.title)}</li>`).join("")}${issues.length > 4 ? `<li>+${issues.length - 4} more</li>` : ""}</ul>` : ""}
    ${el.dataset.where ? `<div class="tip-read">${esc(el.dataset.where)}</div>` : ""}
    ${opening ? `<div class="tip-read">ON ${esc(label.toUpperCase())}${others ? ` · ${others} PROBLEM${others === 1 ? "" : "S"} FOR OTHER APPS THERE` : ""}</div>` : ""}
    ${r ? `<div class="tip-read">${[r.cpu != null ? `CPU ${Math.round(r.cpu)}%` : "", r.mem != null ? `MEM ${Math.round(r.mem)}%` : "",
      r.disk ? `DISK ${Math.round(r.disk.percent)}%` : "", r.containers ? `${r.containers[0]}/${r.containers[1]} CONTAINERS` : "", r.updates ? `${r.updates} UPDATES` : ""].filter(Boolean).join(" · ")}</div>` : ""}
    ${n.net ? `<div class="tip-read">${rates(n.net)}</div>` : ""}
    ${!opening && (n.ctrs || []).some((c) => c.state === "bad" || c.state === "warn") ? `<ul class="tip-list">${n.ctrs.filter((c) => c.state === "bad" || c.state === "warn").slice(0, 4).map((c) =>
      `<li class="${c.state === "bad" ? "bad" : "warn"}">${esc(c.name)}: ${esc(c.status || CTR_WORD[c.state])}</li>`).join("")}</ul>` : ""}
    <div class="tip-foot">${opening ? `Click to open ${esc(opening)}.` : n.device_id ? "Click to open its page in Devices." : "Click for details."}</div>`;
}
let tipTimer, tipFor = "";
function hideTip() { clearTimeout(tipTimer); $("tip").hidden = true; tipFor = ""; }
document.addEventListener("mouseover", (e) => {
  const el = e.target.closest("[data-node], [data-tip]");
  if (!el || !view) { if (!e.target.closest("#tip")) hideTip(); return; }
  const id = `${el.dataset.node || el.dataset.tip}|${el.dataset.open || ""}`;
  if (id === tipFor) return;
  hideTip();
  tipFor = id;
  tipTimer = setTimeout(() => {
    const tip = $("tip"), html = tipHtml(el);
    if (!html) return;
    tip.innerHTML = html;
    tip.hidden = false;
    const r = el.getBoundingClientRect(), w = tip.offsetWidth, h = tip.offsetHeight;
    const x = Math.min(Math.max(8, r.left), innerWidth - w - 8);
    let y = r.bottom + 8;
    if (y + h > innerHeight - 8) y = Math.max(8, r.top - h - 8);
    tip.style.left = `${x}px`; tip.style.top = `${y}px`;
  }, 150);
});
document.addEventListener("scroll", hideTip, true);

// ---------- the details dialog for a machine
function openNode(key, refresh) {
  const n = NODES.get(key), dlg = $("dlg");
  if (!n) return;
  hideTip();
  dlg.dataset.key = key;
  const r = n.readings, isGuest = key.startsWith("g:");
  const meter = (label, p, note) => p == null ? "" : `<div class="meter-row"><div class="top"><span>${label}${note ? ` · ${esc(note)}` : ""}</span><b>${Math.round(p)}%</b></div>
    <div class="bar ${p >= 90 ? "bad" : p >= 70 ? "warn" : ""}"><i style="width:${Math.min(100, p)}%"></i></div></div>`;
  const pveLink = isGuest ? `https://proxmox.wiles.au/#v1:0:=${n.kind === "VM" ? "qemu" : "lxc"}%2F${n.id}` : n.id === "pve" ? "https://proxmox.wiles.au" : null;
  $("dlg-body").innerHTML = `
    <header class="dlg-head">${n.icon ? icon(n.icon, n.name) : `<span class="ico"><span class="mono-ico">${esc(String(n.id))}</span></span>`}
      <div class="txt"><div class="dlg-title">${isGuest ? `${esc(n.kind || "LXC")} ${n.id} · ` : ""}${esc(n.name)}</div>
        <div class="ad">${esc(isGuest ? `192.168.50${n.sub} · inside pve` : n.sub)}</div>${n.model ? `<div class="model">${esc(n.model)}</div>` : ""}</div>
      <span class="chip ${ledChip(n.led)}"><span class="chip-dot"></span>${ledWord(n.led)}</span>
      <button type="button" class="icon-x" data-close aria-label="Close">×</button></header>
    <p class="dlg-why"><span class="led ${n.led || ""}"></span>${esc(n.why || "")}</p>
    ${n.issues?.length ? `<div class="sub-head">What's wrong</div>${n.issues.map((i) => `<div class="warn-row issue"><span class="led ${i.level === "bad" ? "off" : "warn"}"></span><div class="body">
        <div class="t">${esc(i.title)}</div>${i.detail ? `<div class="d">${esc(i.detail)}</div>` : ""}
        ${i.src || i.age ? `<div class="m">${esc([i.src, i.age].filter(Boolean).join(" · "))}</div>` : ""}
        ${i.actions?.length ? `<div class="row-actions">${i.actions.map(btn).join("")}</div>` : ""}</div></div>`).join("")}` : ""}
    <div class="dlg-cols">
      <div><div class="sub-head">Traffic</div><div id="dlg-traffic"></div></div>
      <div><div class="sub-head">Readings${r ? " · from its client" : ""}</div>${r ? `${meter("CPU", r.cpu)}${meter("Memory", r.mem)}${r.disk ? meter("Fullest disk", r.disk.percent, r.disk.mount) : ""}
        <ul class="kv-mini">${r.containers ? `<li><span>Containers</span><b>${r.containers[0]} of ${r.containers[1]} running</b></li>` : ""}
          ${r.updates != null ? `<li><span>Updates</span><b>${r.updates ? `${r.updates} waiting` : "none"}</b></li>` : ""}
          <li><span>Last report</span><b>${esc(r.last_seen || "?")}</b></li>${r.muted ? `<li><span>Alerts</span><b>muted</b></li>` : ""}</ul>`
        : `<p class="empty">No monitoring client on this machine, so no CPU, memory or disk readings.</p>`}</div>
    </div>
    ${n.services?.length ? `<div class="sub-head">Apps</div><div class="svc-grid">${n.services.map(([nm, u, ic]) =>
      `<a class="tile" href="${esc(u)}">${icon(ic, nm)}<span class="txt"><span class="nm ellipsis">${esc(nm)}</span><span class="ad ellipsis">${esc(where(n.name, u))}</span></span></a>`).join("")}</div>` : ""}
    <footer class="dlg-foot">${pveLink ? `<a class="btn small secondary" href="${pveLink}">Open in Proxmox ↗</a>` : ""}
      ${r || n.device_id ? `<a class="btn small secondary" href="${n.device_id ? `/devices/${n.device_id}` : "/devices"}" target="_self">Open in Devices</a>` : ""}<span class="spacer"></span><span class="muted mono" style="font-size:10.5px">ESC TO CLOSE</span></footer>`;
  dialogTraffic();
  if (!refresh && !dlg.open) dlg.showModal();
}
function dialogTraffic() {
  const key = $("dlg").dataset.key, n = NODES.get(key), box = $("dlg-traffic");
  if (!n || !box) return;
  const a = hist.get(key);
  box.innerHTML = n.net ? `<div class="big-rates"><div><span class="label">Down</span><b class="dn">${rate(n.net.down)}</b></div><div><span class="label">Up</span><b>${rate(n.net.up)}</b></div></div>
      <svg class="spark big" viewBox="0 0 100 18" preserveAspectRatio="none"></svg><div class="muted mono" style="font-size:10.5px">LAST ${Math.max(1, Math.round(((a?.length || 1) * 5) / 60))} MIN · ↓ SOLID, ↑ DASHED</div>`
    : `<p class="empty">${n.state === "down" ? "Not running." : "Nothing measures this machine's traffic yet."}</p>`;
  const sv = box.querySelector("svg");
  if (sv) spark(sv, a);
}
// A machine with a Devices page opens that page (one place for a machine's details and actions); the overlay is
// only for what has none (the router, a guest with no monitoring client).
function showMachine(key) {
  const n = NODES.get(key);
  if (n?.device_id) location.href = `/devices/${n.device_id}`;
  else openNode(key);
}
document.addEventListener("click", (e) => {
  const closing = e.target.closest("[data-close]")?.closest("dialog") || (e.target.tagName === "DIALOG" ? e.target : null);
  if (closing) { closing.close(); return; }
  const n = e.target.closest(".gnode[data-node], .hostcard-head[data-node], .mcard[data-node]");
  if (n) showMachine(n.dataset.node);
  const port = e.target.closest(".swp-port, .swp-list li");
  if (port) openPort(+port.dataset.n);
  const m = e.target.closest("[data-machine]");
  if (m) openNode(m.dataset.machine);
});
document.addEventListener("keydown", (e) => {
  const n = e.target.closest?.(".gnode[data-node]");
  if (n && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); showMachine(n.dataset.node); }
  const li = e.target.closest?.(".swp-list li");
  if (li && (e.key === "Enter" || e.key === " ")) { e.preventDefault(); openPort(+li.dataset.n); }
});

// ---------- Willow: the conversation, jobs and plan usage
function willow(v) {
  const w = v.willow;
  // drop a local turn once Willow's own log has it
  for (let i = localTurns.length - 1; i >= 0; i--) {
    const t = localTurns[i];
    if (t.done && w.turns.some((s) => s.heard === t.heard && s.at >= t.at - 10)) localTurns.splice(i, 1);
  }
  drawLog(w.turns);
  $("jobs").innerHTML = (w.running.length || w.recent.length) ? [
    ...w.running.map((t) => `<div class="wjob"><span class="led on pulse"></span><div><div class="t">${esc(t.title)}</div>
      <div class="m">RUNNING${t.steps ? ` · ${t.steps} STEPS` : ""} · ${ago(t.at).toUpperCase()}</div></div></div>`),
    ...w.recent.map((t) => `<div class="wjob"><span class="led ${t.state === "done" ? "" : "off"}"></span><div><div class="t">${esc(t.title)}</div>
      <div class="m">${t.state === "done" ? "DONE" : "FAILED"} · ${ago(t.at).toUpperCase()}</div></div></div>`)].join("")
    : `<p class="empty">No jobs running.</p>`;
  const u = v.usage;
  const meter = (label, x) => {
    if (!x || x.used_percent == null) return "";
    const p = Math.round(x.used_percent), cls = p >= 90 ? "bad" : p >= 70 ? "warn" : "";
    const reset = x.resets_at ? new Date(typeof x.resets_at === "number" ? x.resets_at * 1000 : x.resets_at) : null;
    return `<div class="meter-row"><div class="top"><span>${label}</span><b>${p}%</b></div><div class="bar ${cls}"><i style="width:${Math.min(p, 100)}%"></i></div>
      ${reset && !isNaN(reset) ? `<div class="top"><span>Resets ${esc(dayName(reset))} ${clockTime(reset)}</span></div>` : ""}</div>`;
  };
  $("usage").innerHTML = u ? meter("This week", u.seven_day) + meter("Last 5 hours", u.five_hour) : `<p class="empty">Not connected.</p>`;
  fitJobs(); // after the plan is drawn: Jobs gets what the plan leaves
}
// Jobs shows only the ones that fit above the Claude plan; "View N more" opens the whole list (the column then
// scrolls) until "Show fewer"
let jobsOpen = false;
function fitJobs() {
  const box = $("jobs"), items = [...box.querySelectorAll(".wjob")];
  box.querySelector(".jobs-more")?.remove();
  items.forEach((el) => { el.hidden = false; });
  $("willow").classList.toggle("jobs-open", jobsOpen);
  if (!items.length) return;
  const btn = document.createElement("button");
  btn.type = "button"; btn.className = "more jobs-more";
  box.append(btn);
  let hidden = 0;
  if (!jobsOpen) while (box.scrollHeight > box.clientHeight + 1 && hidden < items.length) items[items.length - 1 - hidden++].hidden = true;
  if (jobsOpen) btn.textContent = "Show fewer";
  else if (hidden === items.length) btn.textContent = `View ${hidden} job${hidden > 1 ? "s" : ""}`;
  else if (hidden) btn.textContent = `View ${hidden} more`;
  else btn.remove();
}
$("jobs").addEventListener("click", (e) => {
  if (!e.target.closest(".jobs-more")) return;
  jobsOpen = !jobsOpen;
  fitJobs();
});
new ResizeObserver(() => fitJobs()).observe($("jobs").parentElement);
function turnHtml(t, live) {
  const time = t.at ? clockTime(new Date(t.at * 1000)) : "";
  const you = t.heard ? `<div class="who you">YOU${t.device ? ` · ${esc(t.device)}` : ""} · ${time}</div><div class="msg you">${esc(t.heard)}</div>` : "";
  let her;
  if (live && !t.done) {
    her = `<div class="who">WILLOW</div>${t.steps?.length ? `<div class="steps">${t.steps.map((s) => `<span>${esc(s)}</span>`).join("")}</div>` : ""}
      <div class="msg her thinking">${t.say ? `${esc(t.say)} ` : ""}<span class="typing"><i></i><i></i><i></i></span></div>`;
  } else {
    her = `<div class="who">WILLOW${t.ms ? ` · ${(t.ms / 1000).toFixed(1)} s` : ""}${t.route ? ` <span class="route">${esc(t.route)}</span>` : ""}</div>
      ${t.steps?.length ? `<div class="steps">${t.steps.map((s) => `<span>${esc(s)}</span>`).join("")}</div>` : ""}
      <div class="msg her${t.err ? " err" : ""}">${esc(t.say || "…")}</div>
      ${t.show && t.show !== t.say ? `<button type="button" class="more" data-more>Show details</button><div class="show" hidden>${esc(t.show)}</div>` : ""}`;
  }
  return `<div class="turn">${you}${her}</div>`;
}
let lastServerTurns = [];
let speakUntil = 0;
function drawLog(turns) {
  if (turns) lastServerTurns = turns;
  const log = $("log"), nearBottom = log.scrollHeight - log.scrollTop - log.clientHeight < 80;
  const html = lastServerTurns.map((t) => turnHtml(t)).join("") + localTurns.map((t) => turnHtml(t, true)).join("");
  log.innerHTML = html || `<p class="empty">Ask Willow something. Answers from every device show here.</p>`;
  if (nearBottom || !log.dataset.scrolled) { log.scrollTop = log.scrollHeight; log.dataset.scrolled = "1"; }
  $("hist-count").textContent = lastServerTurns.length + localTurns.length || "";
  drawTalk();
}
// The talk view: Willow's tree, the last thing said, and the ask box. The strands sway when idle, shimmer while
// Willow thinks, and move like a voice while a fresh answer is "being said".
function drawTalk() {
  const live = localTurns.find((t) => !t.done);
  const last = live || localTurns[localTurns.length - 1] || lastServerTurns[lastServerTurns.length - 1];
  const state = live ? "thinking" : Date.now() < speakUntil ? "speaking" : "idle";
  $("w-tree").dataset.state = state;
  $("w-state").innerHTML = state === "thinking" ? `<span class="typing"><i></i><i></i><i></i></span> THINKING${live.steps?.length ? ` · ${esc(live.steps[live.steps.length - 1])}` : ""}`
    : state === "speaking" ? "ANSWERING" : last?.at ? `READY · LAST SPOKE ${ago(last.at).toUpperCase()}${last.device && last.device !== "nexus" ? ` ON ${esc(last.device).toUpperCase()}` : ""}` : "READY";
  if (!last) { $("w-heard").textContent = ""; $("w-say").textContent = "Ask me anything about the lab, your day or the web."; return; }
  $("w-heard").textContent = last.heard ? `“${last.heard}”` : "";
  // the whole answer, scrolling inside the talk pane if it's long; the phone details are in History
  $("w-say").textContent = live ? (live.say || "") : last.say || "…";
  $("w-say").classList.toggle("err", !!last.err);
}
setInterval(() => { if ($("w-tree").dataset.state === "speaking" && Date.now() >= speakUntil) drawTalk(); }, 500);
$("w-tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-tab]");
  if (!b) return;
  for (const x of $("w-tabs").children) { x.classList.toggle("active", x === b); x.setAttribute("aria-selected", x === b); }
  $("pane-talk").hidden = b.dataset.tab !== "talk";
  $("pane-history").hidden = b.dataset.tab !== "history";
  if (b.dataset.tab === "history") { const log = $("log"); log.scrollTop = log.scrollHeight; }
});
$("log").addEventListener("click", (e) => {
  const b = e.target.closest("[data-more]");
  if (!b) return;
  const box = b.nextElementSibling;
  box.hidden = !box.hidden;
  b.textContent = box.hidden ? "Show details" : "Hide details";
});
async function ask(text) {
  text = text.trim();
  if (!text) return;
  const t = { heard: text, at: Date.now() / 1000, device: "nexus", steps: [], done: false };
  localTurns.push(t);
  drawLog();
  $("ask").value = "";
  $("send").disabled = true;
  try {
    let r = await post("api/chat", { text });
    t.say = r.say || "";
    t.route = r.route;
    if (r.pending) {
      drawLog();
      let after = 0;
      for (let i = 0; i < 40; i++) {           // up to ~25 s per wait, so about 15 minutes in all
        const p = await (await fetch(`api/pending/${encodeURIComponent(r.pending)}?after=${after}`, { cache: "no-store" })).json();
        if (p.error) throw new Error(p.error);
        t.steps.push(...(p.steps || []));
        if (p.done) { t.say = p.superseded ? "(answered elsewhere)" : p.say; t.show = p.show; t.route = p.route; break; }
        after = p.next ?? after;
        drawLog();
      }
    } else {
      t.show = r.show;
    }
  } catch (err) {
    t.say = `That didn't reach Willow: ${err.message}`;
    t.err = true;
  }
  t.done = true;
  t.ms = Math.round((Date.now() / 1000 - t.at) * 1000);
  $("send").disabled = false;
  if (t.err) speakUntil = 0; else speak(t.say);
  drawLog();
}
$("composer").addEventListener("submit", (e) => { e.preventDefault(); ask($("ask").value); });
$("quick").addEventListener("click", (e) => { const b = e.target.closest(".qchip"); if (b) ask(b.textContent); });

// ---------- right rail
function btn([what, id, label]) {
  const cls = what === "approve" || what === "retry" || what === "seerr-approve" ? "btn small" : what.includes("decline") ? "btn small danger" : "btn small secondary";
  return `<button class="${cls}" type="button" data-do="${esc(what)}" data-id="${esc(JSON.stringify(id))}">${esc(label)}</button>`;
}

function needs(v) {
  const n = v.needs;
  const bad = v.warnings.some((x) => x.level === "bad");
  count("needs-meta", n.length + v.warnings.length, bad ? "bad" : n.length + v.warnings.length ? "warn" : "");
  $("needs-list").innerHTML = n.length ? n.map((x) =>
    `<article class="item ${x.src === "WILLOW" ? "urgent" : ""}">
      <div class="meta">${srcTag(x.src)}<span>${esc(x.label)}</span>
        ${x.with_willow ? `<span class="with-willow">${srcTag("WILLOW")} on it</span>` : ""}
        <span style="margin-left:auto">${esc(x.age || ago(x.at))}</span></div>
      ${x.img !== undefined ? `<div class="with-img">${poster(x.img, x.title)}<div style="min-width:0"><div class="t">${esc(x.title)}</div>${x.detail ? `<div class="d">${esc(x.detail)}</div>` : ""}</div></div>`
        : `<div class="t">${esc(x.title)}</div>${x.detail ? `<div class="d">${esc(x.detail)}</div>` : ""}`}
      ${x.actions?.length ? `<div class="row-actions">${x.actions.map(btn).join("")}</div>` : ""}
    </article>`).join("") : v.warnings.length ? "" : `<p class="empty"><span class="led on"></span>Nothing needs you, and nothing's wrong.</p>`;
}
function warnings(v) {
  const w = v.warnings, bad = w.filter((x) => x.level === "bad").length;
  $("warn-head").hidden = !w.length;
  $("warn-list").innerHTML = w.length ? w.map((x) =>
    `<div class="warn-row"><span class="led ${LED[x.level]}"></span><div class="body">
      <div class="t">${esc(x.title)}</div>${x.detail ? `<div class="d">${esc(x.detail)}</div>` : ""}
      ${x.src || x.age || x.with_willow ? `<div class="m">${esc([x.src, x.age, x.with_willow && "Willow's on it"].filter(Boolean).join(" · "))}</div>` : ""}
      ${x.actions?.length ? `<div class="row-actions">${x.actions.map(btn).join("")}</div>` : ""}
    </div></div>`).join("") : "";
}
const KIND = { decision: ["warn", "Decision"], claude: ["neutral", "Claude brief"], todo: ["neutral", "To do"] };
// ---------- the to-do panel: Current (open) and All (open, then every closed item Willow keeps, searchable).
// A tick shows at once and stays: the board's data is rebuilt every 20 s, so what you just did (pend) wins over the
// server's list until the list agrees, or for two minutes if it never does (the demo).
const pend = new Map(); // id -> {done, at, item}
let todoTab = store.get("nexus-todo-tab") === "all" ? "all" : "current", todoQ = "";
const LINGER = 1100;    // a ticked row stays in Current this long, struck through, then slides out
function todoItems() {
  const v = view || {}, now = Date.now();
  const rows = new Map([...(v.todo || []).map((x) => [x.id, { ...x, done: false }]), ...(v.todo_done || []).map((x) => [x.id, { ...x, done: true }])]);
  for (const [id, p] of pend) {
    const x = rows.get(id);
    if (now - p.at > 120000 || (x && x.done === p.done && now - p.at > LINGER)) { pend.delete(id); continue; }
    rows.set(id, { ...(x || p.item), done: p.done, done_at: p.done ? (x?.done_at || now / 1000) : null, fresh: now - p.at < LINGER });
  }
  return [...rows.values()];
}
function todoRow(x) {
  const due = x.done ? null : dueInfo(x.due), [kc, kl] = KIND[x.kind] || KIND.todo, copy = x.actions?.find((a) => a[0] === "copy");
  const title = x.title.replace(/^Claude:\s*(.)/, (_, c) => c.toUpperCase());
  const leaving = todoTab === "current" && x.done;
  return `<div class="todo-row${x.done ? " done" : ""}${leaving ? " leaving" : ""}${x.fresh ? " fresh" : ""}" data-row="${esc(x.id)}">
      <button class="check${x.done ? " done" : ""}" type="button" data-todo="${esc(x.id)}" aria-pressed="${x.done}"
        aria-label="${x.done ? `Reopen “${esc(title)}”` : `Mark “${esc(title)}” done`}" title="${x.done ? "Reopen" : "Done"}">
        <svg viewBox="0 0 24 24" width="13" height="13" fill="none" stroke="currentColor" stroke-width="3" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12.5l4.5 4.5L19 7.5"/></svg></button>
      <div class="body"><div class="t">${esc(title)}</div>
        <div class="m"><span class="state ${x.done ? "neutral" : kc}">${kl}</span>${due ? `<span class="${due.cls}">${esc(due.text)}</span>` : ""}<span>${x.done ? `closed ${ago(x.done_at)}` : ago(x.at)}</span></div>
        ${x.detail ? `<div class="d">${esc(x.detail)}</div>` : ""}
        ${copy && !x.done ? `<div class="row-actions">${btn(copy)}</div>` : ""}
      </div></div>`;
}
function renderTodo() {
  if (!view) return;
  const items = todoItems(), open = items.filter((x) => !x.done);
  count("todo-meta", open.length);
  $("todo-search").hidden = todoTab !== "all";
  let rows;
  if (todoTab === "current") rows = items.filter((x) => !x.done || x.fresh); // a row you just ticked stays where it was
  else {
    const q = todoQ.trim().toLowerCase();
    rows = [...open, ...items.filter((x) => x.done).sort((a, b) => b.done_at - a.done_at)]
      .filter((x) => !q || `${x.title} ${x.detail || ""}`.toLowerCase().includes(q));
  }
  $("todo-list").innerHTML = rows.length ? rows.map(todoRow).join("")
    : !view.todo_ok ? `<p class="empty"><span class="led off"></span>Couldn't reach Willow's list.</p>`
    : todoTab === "all" && todoQ.trim() ? `<p class="empty">Nothing matches “${esc(todoQ.trim())}”.</p>`
    : `<p class="empty"><span class="led on"></span>The list is empty.</p>`;
}
function todo() { renderTodo(); }
function todoById(id) { return todoItems().find((x) => x.id === id); }
$("todo-tabs").addEventListener("click", (e) => {
  const b = e.target.closest("button[data-t]");
  if (!b || b.dataset.t === todoTab) return;
  todoTab = b.dataset.t;
  store.set("nexus-todo-tab", todoTab);
  for (const x of $("todo-tabs").children) { x.classList.toggle("active", x === b); x.setAttribute("aria-selected", x === b); }
  renderTodo();
  const list = $("todo-list"); // the new list slides in from the side it's on
  list.classList.remove("from-left", "from-right"); void list.offsetWidth;
  list.classList.add(todoTab === "all" ? "from-right" : "from-left");
});
$("todo-q").addEventListener("input", (e) => { todoQ = e.target.value; renderTodo(); });
document.addEventListener("click", async (e) => {
  const b = e.target.closest("button[data-todo]");
  if (!b) return;
  const id = b.dataset.todo, x = todoById(id);
  if (!x) return;
  const done = !x.done;
  pend.set(id, { done, at: Date.now(), item: x });
  renderTodo();
  if (todoTab === "current" && done) setTimeout(renderTodo, LINGER + 50);
  try {
    await post("api/act", { do: done ? "done" : "undo", id });
    toast(done ? "Ticked off your list." : "Back on your list.");
  } catch (err) {
    pend.delete(id);
    renderTodo();
    toast(`That didn't work: ${err.message}`, "bad");
  }
});
function foot(v) {
  const names = { wan: "Public IP", status: "Health", devices: "Devices", ctrs: "Containers", willow: "Willow", log: "Log", list: "List", usage: "Claude", net: "Glances", plex: "Tautulli", jellyfin: "Jellyfin", seerr: "Seerr" };
  const s = Object.entries(v.sources);
  $("foot").innerHTML = `<div class="srcs">${s.map(([k, ok]) => `<span><span class="led ${ok ? "on" : "off"}"></span>${esc(names[k] || k)}</span>`).join("")}</div>
    <div>${s.filter(([, ok]) => ok).length}/${s.length} SOURCES · UPDATED ${new Date(v.at * 1000).toLocaleTimeString("en-AU", { hour12: false })}</div>
    <div>/ JUMP · A ASK WILLOW · R REFRESH</div>`;
}

// ---------- adding to the list (Willow's list: the same one Willow reads out)
$("todo-add").addEventListener("submit", async (e) => {
  e.preventDefault();
  const input = $("todo-new"), text = input.value.trim();
  if (!text) return;
  input.disabled = true;
  try {
    const d = await post("api/act", { do: "add", id: text });
    input.value = "";
    if (d.item) { pend.set(d.item.id, { done: false, at: Date.now(), item: d.item }); renderTodo(); } // shown now, not at the next rebuild
    toast(d.say || "Added to your list.");
  } catch (err) {
    toast(`That didn't work: ${err.message}`, "bad");
  } finally {
    input.disabled = false;
    input.focus();
  }
});

// ---------- buttons
async function post(url, body) {
  const r = await fetch(url, { method: "POST", headers: { "Content-Type": "application/json", "X-Nexus": "1" }, body: JSON.stringify(body) });
  const d = await r.json().catch(() => ({}));
  if (!r.ok || d.ok === false) throw new Error(d.error || `HTTP ${r.status}`);
  return d;
}
function toast(text, level = "ok") {
  const el = $("toast");
  el.innerHTML = `<span class="led ${LED[level]}"></span><span>${esc(text)}</span>`;
  el.hidden = false;
  clearTimeout(toast.t);
  toast.t = setTimeout(() => (el.hidden = true), 6000);
}
document.addEventListener("click", async (e) => {
  const c = e.target.closest("button[data-copy]");
  if (c) {
    try { await navigator.clipboard.writeText(c.dataset.copy); toast(`Copied ${c.dataset.copy}.`); }
    catch { toast("Couldn't copy here: open NEXUS on nexus.wiles.au.", "warn"); }
    return;
  }
  const b = e.target.closest("button[data-do]");
  if (!b) return;
  const what = b.dataset.do, id = JSON.parse(b.dataset.id);
  if (what === "copy") {
    try { await navigator.clipboard.writeText(id); toast("Brief copied. Paste it into Claude Code."); }
    catch { toast("Couldn't copy here: open NEXUS on nexus.wiles.au.", "warn"); }
    return;
  }
  const card = b.closest(".item, .warn-row, .mrow");
  card?.querySelectorAll("button").forEach((x) => (x.disabled = true));
  try {
    const d = await post("api/act", { do: what, id });
    if (what === "pass") b.textContent = "With Willow"; // the item stays: it isn't fixed yet
    else card?.classList.add("gone");
    toast(d.say || "Done.");
    setTimeout(load, 1200);
  } catch (err) {
    card?.querySelectorAll("button").forEach((x) => (x.disabled = false));
    toast(`That didn't work: ${err.message}`, "bad");
  }
});

// ---------- the ask box (static/shell.js): asking Willow from the board answers here; from another page the question
// comes over in sessionStorage (never the address, so another site can't make Willow ask something)
document.addEventListener("nexus:ask", (e) => { e.preventDefault(); location.hash = "#willow"; ask(e.detail); });
try {
  const carried = sessionStorage.getItem("nexus-ask");
  if (carried) { sessionStorage.removeItem("nexus-ask"); setTimeout(() => ask(carried), 0); }
} catch { /* private mode */ }
document.addEventListener("keydown", (e) => {
  const typing = ["INPUT", "TEXTAREA"].includes(document.activeElement?.tagName);
  if (typing || e.ctrlKey || e.metaKey || e.altKey || $("dlg").open) return;
  if (e.key === "a") { e.preventDefault(); location.hash = "#willow"; setTimeout(() => $("ask").focus(), 0); }
  if (e.key === "r") load();
});

// ---------- tabs in the side panels: what matters first, the rest one click away
function count(id, n, cls = "") { // Night Panel header-tab counts: plain, or .attention (amber) / .attention.bad (red)
  const el = $(id); el.textContent = n || ""; el.className = cls === "warn" ? "count attention" : cls === "bad" ? "count attention bad" : "count"; }
let rightPicked = false; // once you pick a tab on the right, refreshes leave it alone
function selectTab(group, pane, byHand) {
  const sec = document.querySelector(`[data-tabs="${group}"]`);
  if (!sec || !document.getElementById(pane)) return;
  for (const b of sec.querySelectorAll(".ptabs button")) { const on = b.dataset.pane === pane; b.classList.toggle("active", on); b.setAttribute("aria-selected", on); }
  for (const p of sec.querySelectorAll(".tpane")) p.hidden = p.id !== pane;
  if (byHand) { store.set(`nexus-tab-${group}`, pane); if (group === "right") rightPicked = true; }
}
document.querySelectorAll(".tabbed .ptabs").forEach((t) => t.addEventListener("click", (e) => {
  const b = e.target.closest("button[data-pane]");
  if (b) selectTab(b.closest("[data-tabs]").dataset.tabs, b.dataset.pane, true);
}));
document.addEventListener("click", (e) => { // a lamp or link to #needs, #warnings… opens that tab
  const a = e.target.closest('a[href^="#"]');
  const el = a && document.getElementById(a.getAttribute("href").slice(1));
  const pane = el?.classList.contains("tpane") ? el : el?.closest(".tpane");
  if (!pane) return;
  e.preventDefault();
  selectTab(pane.closest("[data-tabs]").dataset.tabs, pane.id, true);
  el.scrollIntoView({ block: "nearest", behavior: "smooth" });
});
function pickTabs(v) {
  if (!rightPicked) selectTab("right", v.needs.length || v.warnings.length ? "needs" : store.get("nexus-tab-right") || "todo");
}
selectTab("left", store.get("nexus-tab-left") || "watching");

// ---------- load
let loads = 0; // a slow load that started before a newer one is thrown away, so it can't redraw older data over newer
async function load() {
  const mine = ++loads;
  try {
    const r = await fetch("api/overview", { cache: "no-store" });
    if (!r.ok) throw new Error(`HTTP ${r.status}`);
    const v = await r.json();
    if (mine !== loads) return;
    view = v;
    lastOk = Date.now();
    for (const h of view.map.hosts) for (const g of h.guests || []) if (!g.off && !hist.has(String(g.id))) remember(String(g.id), g.net);
    for (const [name, fn] of [["hud", hud], ["services", services], ["watching", watching], ["requests", requests], ["map", map], ["network", network], ["machines", machines],
                              ["willow", willow], ["needs", needs], ["warnings", warnings], ["todo", todo], ["foot", foot], ["tabs", pickTabs]]) {
      try { fn(view); } catch (err) { console.error(name, err); }
    }
    document.querySelectorAll("img[data-slug]").forEach((i) => i.complete && i.naturalWidth && checkDark(i));
    applyNet({ uplink: view.map.uplink, guests: Object.fromEntries(view.map.hosts.flatMap((h) => h.guests || []).filter((g) => g.net).map((g) => [String(g.id), g.net])) });
  } catch (e) {
    const line = document.getElementById("nxs-brief-t");
    if (line) line.textContent = `Couldn't load the board (${e.message}). Trying again shortly.`;
  }
}
["needs-list", "warn-list", "todo-list", "sw", "dns-list", "now", "history", "reqs"].forEach((id) => ($(id).innerHTML = '<div class="skeleton"></div>'));
load();
setInterval(() => { if (!document.hidden) load(); }, 30000);
setInterval(pollNet, 5000);
document.addEventListener("visibilitychange", () => { if (!document.hidden && Date.now() - lastOk > 25000) load(); });

// ---------- Willow's voice: answers read aloud (the browser's own speech), and a mic to ask by voice where the
// browser can listen (Chrome/Edge; they send the audio to Google/Microsoft to turn it into text).
const synth = window.speechSynthesis;
const Recognition = window.SpeechRecognition || window.webkitSpeechRecognition;
function voiceOn() { return !!synth && store.get("nexus.voice") !== "off"; }
function speak(text) { // the tree "talks" for as long as the voice does (or about as long as it'd take, when muted)
  speakUntil = Date.now() + Math.min(9000, 1800 + (text || "").length * 45);
  if (!voiceOn() || !text) return;
  synth.cancel();
  const u = new SpeechSynthesisUtterance(text);
  u.lang = "en-AU";
  u.onend = u.onerror = () => { speakUntil = 0; drawTalk(); };
  speakUntil = Date.now() + 120000; // ponytail: cap in case the browser never says it finished
  synth.speak(u);
}
if (synth) {
  const b = $("voice");
  const show = () => { const on = voiceOn(); b.setAttribute("aria-pressed", on); b.title = on ? "Reading answers aloud: click to mute" : "Muted: click to read answers aloud"; };
  b.hidden = false;
  show();
  b.addEventListener("click", () => { store.set("nexus.voice", voiceOn() ? "off" : "on"); if (!voiceOn()) { synth.cancel(); speakUntil = 0; drawTalk(); } show(); });
}
if (Recognition) {
  const mic = $("mic");
  let rec = null;
  const listening = (on) => { mic.classList.toggle("active", on); mic.setAttribute("aria-pressed", on); mic.title = on ? "Listening: click to stop" : "Speak to Willow (sends when you stop)"; };
  mic.hidden = false;
  listening(false);
  mic.addEventListener("click", () => {
    if (rec) return rec.stop();
    synth?.cancel();
    let heard = "";
    rec = new Recognition();
    rec.lang = "en-AU";
    rec.interimResults = true;
    rec.onresult = (e) => { heard = [...e.results].map((r) => r[0].transcript).join(""); $("ask").value = heard; };
    rec.onerror = (e) => { if (e.error !== "no-speech" && e.error !== "aborted") toast(e.error === "not-allowed" ? "The browser blocked the microphone" : `Mic: ${e.error}`, "warn"); };
    rec.onend = () => { rec = null; listening(false); if (heard.trim()) ask(heard); };
    rec.start();
    listening(true);
  });
}
