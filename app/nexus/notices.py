"""The Overview's notifications, and the dock's app dialogs.

notices(): one feed, newest first, of the last day of everything that buzzes Oliver's phone or happens in the media
apps: NEXUS's own pushes (its NotificationLog, so they outlast ntfy.sh's 12 hours), every other ntfy topic listed in
NTFY_FEEDS ("Willow=https://ntfy.sh/…,Muso=…", read back from the server), and Sonarr's and Radarr's history
(grabbed, imported, failed) through the API keys NEXUS's arr checks already have. A source that doesn't answer is
listed with why; the rest still shows.

app(kind): what the dock's Sonarr, Radarr and qBittorrent dialogs show: the download queue (with progress) and the
last day's history. qBittorrent is "everything downloading", from Sonarr's and Radarr's queues, so NEXUS needs no
qBittorrent login.
"""
import json
import threading
import time
from datetime import datetime, timedelta, timezone

import httpx
from sqlmodel import Session, select

from ..arr import normalize_url
from ..config import settings
from ..database import engine
from ..models import NotificationLog, ServiceCheck

WINDOW_S = 24 * 3600
ARRS = {"sonarr": "Sonarr", "radarr": "Radarr"}
ARR_EVENTS = {"grabbed": ("Grabbed", ""), "downloadFolderImported": ("Imported", ""), "downloadFailed": ("Failed", "bad"),
              "importFailed": ("Import failed", "bad")}
# Sonarr's and Radarr's download states, in words
STATE_WORDS = {"downloading": "downloading", "queued": "queued", "paused": "paused", "delay": "delayed", "importpending": "waiting to import",
               "importing": "importing", "importblocked": "can't import", "importfailed": "import failed", "failedpending": "failed",
               "failed": "failed", "completed": "done", "warning": "needs a look"}
_cache: dict = {}
_lock = threading.Lock()


def _cached(key: str, max_age: float, build):
    with _lock:
        hit = _cache.get(key)
        if hit and time.time() - hit[0] < max_age:
            return hit[1]
    v = build()
    with _lock:
        _cache[key] = (time.time(), v)
    return v


def feeds(raw: str) -> list[tuple[str, str]]:
    """NTFY_FEEDS "Willow=https://ntfy.sh/a, Muso=https://ntfy.sh/b" -> [("Willow", url), …]; an entry with no name is
    called after its host."""
    out = []
    for part in (raw or "").split(","):
        part = part.strip()
        if not part:
            continue
        name, _, url = part.partition("=") if "=" in part.split("://")[0] else ("", "", part)
        url = url.strip()
        out.append((name.strip() or url.split("//")[-1].split("/")[0], url))
    return out


def _epoch(iso: str) -> int:
    return int(datetime.fromisoformat(iso.replace("Z", "+00:00")).timestamp())


def parse_ntfy(src: str, body: str, since: int) -> list[dict]:
    """ntfy's /json?poll=1 answer (one JSON object a line) -> the messages since `since`."""
    out = []
    for line in body.splitlines():
        try:
            e = json.loads(line)
        except ValueError:
            continue
        if e.get("event") != "message" or e.get("time", 0) < since:
            continue
        p = int(e.get("priority") or 3)
        out.append({"at": int(e["time"]), "src": src, "title": e.get("title") or "", "text": e.get("message") or "",
                    "level": "bad" if p >= 5 else "warn" if p == 4 else ""})
    return out


def arr_title(kind: str, r: dict) -> str:
    if kind == "sonarr":
        s, ep = r.get("series") or {}, r.get("episode") or {}
        code = f" S{ep['seasonNumber']:02d}E{ep['episodeNumber']:02d}" if "seasonNumber" in ep and "episodeNumber" in ep else ""
        return f"{s.get('title') or r.get('sourceTitle') or '?'}{code}"
    m = r.get("movie") or {}
    return f"{m['title']} ({m['year']})" if m.get("title") and m.get("year") else m.get("title") or r.get("sourceTitle") or "?"


def parse_history(kind: str, records: list[dict], since: int) -> list[dict]:
    """Sonarr's or Radarr's /history records -> the grabbed, imported and failed ones since `since`."""
    out = []
    for r in records:
        ev = ARR_EVENTS.get(r.get("eventType"))
        if not ev or not r.get("date"):
            continue
        at = _epoch(r["date"])
        if at < since:
            continue
        out.append({"at": at, "src": ARRS[kind], "title": arr_title(kind, r), "text": ev[0], "level": ev[1]})
    return out


def parse_queue(kind: str, records: list[dict]) -> list[dict]:
    """/queue records -> what's downloading: title, progress 0–1, state and time left."""
    out = []
    for r in records:
        size, left = r.get("size") or 0, r.get("sizeleft") or 0
        out.append({"src": ARRS[kind], "title": arr_title(kind, r), "progress": round(1 - left / size, 3) if size else 0,
                    "state": STATE_WORDS.get(st := (r.get("trackedDownloadState") or r.get("status") or "").lower(), st),
                    "left": r.get("timeleft") or "", "problem": r.get("trackedDownloadStatus") in ("warning", "error")})
    return out


def _checks() -> dict[str, ServiceCheck]:
    with Session(engine) as s:
        rows = s.exec(select(ServiceCheck).where(ServiceCheck.kind == "arr", ServiceCheck.enabled == True)).all()  # noqa: E712
    return {r.name.lower(): r for r in rows if r.name.lower() in ARRS}


def _arr_get(check: ServiceCheck, path: str, params: dict) -> list[dict]:
    r = httpx.get(f"{normalize_url(check.target)}/api/v3/{path}", params=params, headers={"X-Api-Key": check.secret}, timeout=8)
    r.raise_for_status()
    d = r.json()
    return d.get("records", []) if isinstance(d, dict) else d


def _extra(kind: str) -> dict:
    return {"includeSeries": "true", "includeEpisode": "true"} if kind == "sonarr" else {"includeMovie": "true"}


def notices() -> dict:
    return _cached("notices", 60, _build_notices)


def _build_notices() -> dict:
    since = int(time.time()) - WINDOW_S
    items, sources = [], []
    # NEXUS's own pushes: its log keeps them, so they outlast ntfy.sh's 12 hours. Only the ones ntfy accepted.
    with Session(engine) as s:
        cutoff = datetime.utcnow() - timedelta(seconds=WINDOW_S)
        for n in s.exec(select(NotificationLog).where(NotificationLog.created_at >= cutoff, NotificationLog.ok == True)).all():  # noqa: E712
            p = (n.priority or "").lower()
            items.append({"at": int(n.created_at.replace(tzinfo=timezone.utc).timestamp()), "src": "NEXUS", "title": n.title,
                          "text": n.message, "level": "bad" if p in ("urgent", "max", "5") else "warn" if p in ("high", "4") else ""})
    sources.append({"name": "NEXUS", "ok": True})
    for name, url in feeds(settings.ntfy_feeds):
        try:
            r = httpx.get(f"{url.rstrip('/')}/json", params={"poll": "1", "since": "24h"}, timeout=8)
            r.raise_for_status()
            items += parse_ntfy(name, r.text, since)
            sources.append({"name": name, "ok": True})
        except Exception as e:  # noqa: BLE001  one quiet source mustn't hide the rest
            sources.append({"name": name, "ok": False, "error": str(e)[:120]})
    for kind, check in _checks().items():
        try:
            recs = _arr_get(check, "history", {"pageSize": 50, "sortKey": "date", "sortDirection": "descending", **_extra(kind)})
            items += parse_history(kind, recs, since)
            sources.append({"name": ARRS[kind], "ok": True})
        except Exception as e:  # noqa: BLE001
            sources.append({"name": ARRS[kind], "ok": False, "error": str(e)[:120]})
    items.sort(key=lambda x: x["at"], reverse=True)
    return {"items": items[:80], "sources": sources}


def app(kind: str) -> dict:
    """The dock's dialog for one app: kind is sonarr, radarr or downloads (qBittorrent: both apps' queues)."""
    return _cached(f"app:{kind}", 20, lambda: _build_app(kind))


def _build_app(kind: str) -> dict:
    since = int(time.time()) - WINDOW_S
    checks = _checks()
    kinds = list(ARRS) if kind == "downloads" else [kind]
    queue, history, errors = [], [], []
    for k in kinds:
        c = checks.get(k)
        if not c:
            errors.append(f"NEXUS has no {ARRS[k]} check, so no key to read it with")
            continue
        try:
            queue += parse_queue(k, _arr_get(c, "queue", {"pageSize": 50, **_extra(k)}))
            if kind != "downloads":
                history += parse_history(k, _arr_get(c, "history", {"pageSize": 40, "sortKey": "date", "sortDirection": "descending",
                                                                       **_extra(k)}), since)
        except Exception as e:  # noqa: BLE001
            errors.append(f"{ARRS[k]} didn't answer: {str(e)[:100]}")
    queue.sort(key=lambda q: q["progress"], reverse=True)
    return {"queue": queue, "history": sorted(history, key=lambda x: x["at"], reverse=True)[:25], "errors": errors}
