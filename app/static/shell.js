/* NEXUS's menu and top bar, on every page (templates/_shell.html, static/shell.css): the clock, the line saying
   what needs you, the menu's badges, and the ask box. The ask box finds apps, pages, devices, stacks and containers
   as you type; Enter opens the top match, or asks Willow when nothing matches well; there's always a row to search
   Google instead. Asking Willow from the board answers there (the board listens for "nexus:ask"); from any other
   page it carries the question to the board's Willow tab. The weather is static/weather.js. */
(function () {
  const $ = (id) => document.getElementById(id);
  if (!$("nxs-top")) return;
  const esc = (s) => String(s ?? "").replace(/[&<>"']/g, (c) => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;", "'": "&#39;" })[c]);
  const CDN = "https://cdn.jsdelivr.net/gh/homarr-labs/dashboard-icons";
  let lastOk = Date.now();

  // ---------- the clock, what needs you, the badges
  function tick() {
    const d = new Date();
    $("nxs-time").textContent = d.toLocaleTimeString("en-AU", { hour: "2-digit", minute: "2-digit", hour12: false });
    $("nxs-date").textContent = d.toLocaleDateString("en-AU", { weekday: "short", day: "numeric", month: "short" }).replace(/,/g, "");
    $("nxs-live").classList.toggle("stale", Date.now() - lastOk > 150000);
  }
  async function brief() {
    try {
      const r = await fetch("/nexus/api/brief", { cache: "no-store", credentials: "same-origin" });
      if (!r.ok) return;
      const n = (await r.json()).issues || 0;
      lastOk = Date.now();
      $("nxs-brief-t").textContent = n ? `${n} thing${n === 1 ? "" : "s"} need${n === 1 ? "s" : ""} you` : "Nothing needs you";
      $("nxs-brief").classList.toggle("has", n > 0);
    } catch { /* the dot goes amber when it's stale */ }
  }
  function badge(id, n) { const b = $(id); if (b) { b.textContent = n; b.hidden = !n; } }
  async function badges() {
    try {
      const r = await fetch("/nexus/api/nav", { cache: "no-store", credentials: "same-origin" });
      if (!r.ok) return;
      const c = await r.json();
      badge("nxs-b-updates", c.updates);
      badge("nxs-b-problems", c.problems);
    } catch { /* keeps the last counts */ }
  }
  window.nxsBadges = badges; // pages that change a count (an update finishing) refresh it straight away
  // A change of page or tab, crossfaded where the browser can (static/shell.css keeps the backdrop, menu and top bar
  // still). A transition waits for a drawn frame; if none comes (a hidden or throttled tab) it's skipped after 1.2 s,
  // which still makes the change, so a click is never lost. Returns a promise of the change being made.
  window.nxsTransition = (change) => new Promise((resolve, reject) => {
    let done = false;
    const once = () => { // the change happens exactly once, whichever gets there first
      if (done) return;
      done = true;
      try { resolve(change()); } catch (e) { reject(e); }
    };
    if (!document.startViewTransition || matchMedia("(prefers-reduced-motion: reduce)").matches) { once(); return; }
    const t = document.startViewTransition(once);
    t.finished.catch(() => {});
    setTimeout(() => { once(); t.skipTransition(); }, 1200); // a no-op when it already finished
  });

  // ---------- the ask box
  const PAGES = [["NEXUS", "/nexus/", "Your overview"], ["Lab", "/nexus/#lab", "The network map, pve's graphs and every service"],
    ["Media", "/nexus/#media", "What's playing, and requests"], ["Willow", "/nexus/#willow", "The whole conversation"],
    ["Devices", "/devices", "Every machine with a client"], ["Health", "/health", "Problems and checks"],
    ["Timeline", "/health/timeline", "What went wrong, and when"], ["Sent alerts", "/health/sent", "Every alert NEXUS sent"],
    ["Containers", "/containers", "Every container on every machine"], ["Stacks", "/stacks", "Compose stacks"], ["Users", "/users", "Who can sign in"]];
  const KIND = { app: "Open", page: "Page", device: "Device", container: "Container", stack: "Stack", willow: "Ask", google: "Google" };
  const q = $("nxs-q"), list = $("nxs-results");
  const st = { items: [], sel: 0, best: 9, index: null, at: 0 };

  async function loadIndex() {
    if (st.index && Date.now() - st.at < 60000) return;
    try {
      const r = await fetch("/nexus/api/search", { cache: "no-store", credentials: "same-origin" });
      if (r.ok) { st.index = await r.json(); st.at = Date.now(); if (!list.hidden) refresh(); }
    } catch { /* pages and the Willow and Google rows still work */ }
  }
  const host = (url) => { try { return new URL(url).host; } catch { return ""; } };
  function results(text) {
    const t = text.trim().toLowerCase();
    if (!t) return [];
    const ix = st.index || { apps: [], devices: [], containers: [], stacks: [] };
    const all = [
      ...(ix.apps || []).map((a) => ({ kind: "app", name: a.name, sub: host(a.url), icon: a.icon, url: a.url })),
      ...PAGES.map(([name, href, sub]) => ({ kind: "page", name, sub, href })),
      ...ix.devices.map((d) => ({ kind: "device", name: d.name, sub: d.online ? "Online" : "Offline", dot: d.online ? "on" : "off", href: `/devices/${d.id}` })),
      ...ix.stacks.map((s) => ({ kind: "stack", name: s.name, sub: `On ${s.device}, ${s.running} of ${s.total} running`, dot: s.running === s.total ? "on" : "warn",
        href: `/stacks#${encodeURIComponent(`stack-${s.device_id}-${s.name}`)}` })),
      ...ix.containers.map((c) => ({ kind: "container", name: c.name, sub: `On ${c.device}${c.stack ? ` in ${c.stack}` : ""}`, dot: c.up ? "on" : "off",
        href: `/devices/${c.device_id}#containers` })),
    ];
    const score = (it) => { const n = it.name.toLowerCase();
      return n === t ? 0 : n.startsWith(t) ? 1 : n.split(/[\s-]+/).some((w) => w.startsWith(t)) ? 2 : n.includes(t) ? 3 : 9; };
    const hits = all.map((it) => [score(it), it]).filter(([s]) => s < 9).sort((a, b) => a[0] - b[0]).slice(0, 7);
    st.best = hits.length ? hits[0][0] : 9;
    return [...hits.map(([, it]) => it), { kind: "willow", name: `Ask Willow “${text.trim()}”`, sub: "Willow answers on the NEXUS page" },
      { kind: "google", name: `Search Google for “${text.trim()}”`, sub: "Opens in a new tab" }];
  }
  function iconHtml(it) {
    if (it.kind === "app" && it.icon) {
      const src = it.icon.includes("/") ? `/nexus/${it.icon}` : `${CDN}/svg/${it.icon}.svg`;
      return `<span class="ri"><img src="${esc(src)}" alt="" loading="lazy" data-l="${esc(it.name[0])}"></span>`;
    }
    const letter = { willow: "W", google: "G" }[it.kind] || it.name[0].toUpperCase();
    return `<span class="ri">${esc(letter)}</span>`;
  }
  function draw() {
    if (!st.items.length) { close(); return; }
    st.sel = Math.max(0, Math.min(st.sel, st.items.length - 1));
    list.innerHTML = st.items.map((it, i) => `${it.kind === "willow" && i ? '<li class="nxs-sep" role="presentation"></li>' : ""}
      <li class="nxs-res${i === st.sel ? " on" : ""}" id="nxs-r${i}" data-i="${i}" role="option" aria-selected="${i === st.sel}">
        ${iconHtml(it)}<span class="rt"><span class="rn">${esc(it.name)}</span><span class="rs">${esc(it.sub || "")}</span></span>
        ${it.dot ? `<span class="nxs-dot ${it.dot}"></span>` : ""}<span class="rk">${KIND[it.kind]}</span></li>`).join("");
    list.querySelectorAll(".ri img").forEach((img) => { img.onerror = () => img.replaceWith(document.createTextNode(img.dataset.l)); });
    list.hidden = false;
    q.setAttribute("aria-expanded", "true");
    q.setAttribute("aria-activedescendant", `nxs-r${st.sel}`);
  }
  // fresh results for what's typed: the top match when it's a good one (the name starts with it), otherwise Willow
  function refresh() {
    if (!st.index) loadIndex(); // typing without the box having had focus (it loads on focus)
    st.items = results(q.value);
    st.sel = st.best <= 2 ? 0 : st.items.findIndex((it) => it.kind === "willow");
    draw();
  }
  function close() { list.hidden = true; q.setAttribute("aria-expanded", "false"); q.removeAttribute("aria-activedescendant"); }
  function go(href) {
    if (href.startsWith("/nexus/#") && location.pathname.startsWith("/nexus")) { location.hash = href.slice(7); return; }
    if (typeof navTo === "function" && !href.startsWith("/nexus")) navTo(href); else location.href = href;
  }
  function askWillow(text) {
    // the board answers in place; anywhere else, carry the question over to the board's Willow tab
    if (!document.dispatchEvent(new CustomEvent("nexus:ask", { detail: text, cancelable: true }))) return;
    try { sessionStorage.setItem("nexus-ask", text); } catch { /* private mode: the board opens without it */ }
    location.href = "/nexus/#willow";
  }
  function choose(it) {
    const text = q.value.trim();
    if (!it || !text) return;
    close();
    q.value = "";
    q.blur();
    if (it.kind === "app") window.open(it.url, "_blank", "noopener");
    else if (it.kind === "google") window.open(`https://www.google.com/search?q=${encodeURIComponent(text)}`, "_blank", "noopener");
    else if (it.kind === "willow") askWillow(text);
    else go(it.href);
  }
  // ---------- clicking the box lifts it to the middle of the screen, focused, the page blurred behind; Esc, a click
  // outside or choosing something slides it home. It moves out of the top bar while it's up (the bar's blur and fade
  // would hold it and clip its results); a placeholder keeps its place.
  const box = $("nxs-ask"), ph = document.createElement("div"), scrim = document.createElement("div");
  ph.className = "nxs-ask-ph";
  scrim.className = "nxs-scrim";
  scrim.hidden = true;
  document.body.append(scrim);
  const still = () => matchMedia("(prefers-reduced-motion: reduce)").matches;
  let lifted = false, moving = false;
  function lift() {
    if (lifted) return;
    lifted = true;
    const from = box.getBoundingClientRect();
    ph.style.width = `${from.width}px`;
    ph.style.height = `${from.height}px`;
    moving = true;
    box.replaceWith(ph);
    document.body.append(box);
    box.classList.add("lifted");
    q.focus();
    moving = false;
    scrim.hidden = false;
    if (still()) return;
    const to = box.getBoundingClientRect();
    box.animate([{ transform: `translate(${from.left - to.left}px, ${from.top - to.top}px) scale(${from.width / to.width}, ${from.height / to.height})` },
      { transform: "none" }], { duration: 300, easing: "cubic-bezier(0.2, 0.8, 0.2, 1)" });
    scrim.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 240, easing: "ease-out" });
  }
  async function drop() {
    if (!lifted) return;
    lifted = false;
    close();
    if (!still()) {
      const from = box.getBoundingClientRect(), to = ph.getBoundingClientRect();
      const a = box.animate([{ transform: "none" }, { transform: `translate(${to.left - from.left}px, ${to.top - from.top}px) scale(${to.width / from.width}, ${to.height / from.height})` }],
        { duration: 220, easing: "cubic-bezier(0.4, 0, 0.6, 1)" });
      scrim.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 200, easing: "ease-in" });
      await Promise.race([a.finished.catch(() => {}), new Promise((r) => setTimeout(r, 260))]); // a background tab pauses animations
    }
    if (lifted) return; // lifted again meanwhile
    box.classList.remove("lifted");
    ph.replaceWith(box);
    scrim.hidden = true;
  }
  scrim.addEventListener("mousedown", (e) => { e.preventDefault(); q.blur(); });

  q.addEventListener("focus", () => { loadIndex(); lift(); });
  q.addEventListener("input", refresh);
  q.addEventListener("keydown", (e) => {
    const n = st.items.length;
    if (e.key === "Escape") { e.preventDefault(); if (!list.hidden && q.value) close(); else { q.value = ""; q.blur(); } }
    else if (e.key === "ArrowDown" && n) { e.preventDefault(); st.sel = (st.sel + 1) % n; draw(); }
    else if (e.key === "ArrowUp" && n) { e.preventDefault(); st.sel = (st.sel - 1 + n) % n; draw(); }
    else if (e.key === "Enter") { e.preventDefault(); choose(st.items[st.sel]); }
  });
  q.addEventListener("blur", () => setTimeout(() => { if (!moving && document.activeElement !== q) drop(); }, 120));
  list.addEventListener("mousedown", (e) => e.preventDefault()); // keep the box focused while choosing
  list.addEventListener("mousemove", (e) => { const li = e.target.closest(".nxs-res"); if (li && +li.dataset.i !== st.sel) { st.sel = +li.dataset.i; draw(); } });
  list.addEventListener("click", (e) => { const li = e.target.closest(".nxs-res"); if (li) choose(st.items[+li.dataset.i]); });
  // "/" puts you in the ask box from anywhere
  document.addEventListener("keydown", (e) => {
    if (e.key !== "/" || e.metaKey || e.ctrlKey || e.altKey) return;
    const t = e.target;
    if (t && (t.isContentEditable || /^(INPUT|TEXTAREA|SELECT)$/.test(t.tagName))) return;
    e.preventDefault();
    q.focus();
  });
  // older links to /nexus/?jump=1 still land in the box
  if (new URLSearchParams(location.search).has("jump")) {
    history.replaceState(null, "", location.pathname + location.hash);
    setTimeout(() => q.focus(), 0);
  }
  // the mic, where the browser can turn speech into text (Chrome and Edge send the audio to Google or Microsoft)
  const SR = window.SpeechRecognition || window.webkitSpeechRecognition;
  if (SR) {
    const mic = $("nxs-mic");
    mic.hidden = false;
    mic.addEventListener("click", () => {
      const rec = new SR();
      rec.lang = "en-AU";
      rec.interimResults = true;
      mic.classList.add("on");
      rec.onresult = (e) => { q.value = [...e.results].map((x) => x[0].transcript).join(""); q.focus(); refresh(); };
      rec.onend = () => mic.classList.remove("on");
      rec.start();
    });
  }

  // ---------- the backdrop on every page is a photo (static/shell.css): the first page of a visit opens on it
  try { if (!sessionStorage.getItem("nxs-wp")) { $("wallpaper")?.classList.add("wp-anim"); sessionStorage.setItem("nxs-wp", "1"); } } catch { /* private mode: no opening */ }

  tick(); brief(); badges();
  setInterval(tick, 1000);
  setInterval(brief, 60 * 1000);
  setInterval(badges, 60 * 1000);
})();
