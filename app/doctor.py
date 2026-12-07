"""The download doctor: anything wanted should be downloading by the next day.

Every monitor sweep (about a minute) it acts on what the queue checks found: a
fake release or a stalled one (no seeders, a magnet nobody shares) is
blocklisted and searched again, up to MAX_RETRIES a day per show or film, then
one push saying it gave up for the day. Every hour
(settings.download_sweep_seconds), in the background so the monitor loop
isn't held up, it also:

1. Checks the pipeline, so nothing is blamed on a film when it's the client's
   fault: qBittorrent with 0 DHT nodes, or unreachable (its port is published
   by the VPN container), gets one restart of qbittorrent or the VPN container
   (at most every RESTART_EVERY each), a re-read 3 minutes later, and a push
   saying how it went. While qBittorrent is broken, nothing is blocklisted or
   searched. A Prowlarr indexer failing for over a day is pushed once.
2. Goes through every wanted film and season (Sonarr, Radarr) that isn't in the
   queue: searches new ones (added or aired in the last day) every hour, older
   ones once a day, OLD_PER_HOUR an hour so indexers aren't hammered (429s are
   what got one switched off). When a search didn't get it, an interactive
   lookup (once a day per item) says why: no releases, none with seeders, or
   all rejected. Each new reason is a finding on the Health page and goes out
   once; when a rejected release is worth having, the push has a Get it button.
3. Lidarr is reported only (Muso and Soularr already retry albums): one finding
   while albums have been wanted for over a day.

State is in data/download_sweep.json, changed in short locked steps (edit())
because the hourly part runs beside the per-sweep part and the ntfy buttons.
Findings become problems through problems.check_problems, keyed
"check:<id>:why:<item>" (or ":wanted" for Lidarr).
"""
import asyncio
import json
import logging
import threading
import time

from sqlmodel import Session, select

from . import arr, notifier, torrent
from .config import settings
from .database import engine
from .models import Device, ServiceCheck

logger = logging.getLogger("devicemanager.doctor")

MAX_RETRIES = 3           # automatic remove & search again per item per day
NEW_FOR = 86400           # an item added this recently is searched every hour
SEARCH_OLD_EVERY = 86400
LOOKUP_EVERY = 86400      # lookups ask every indexer: once a day per item
LOOKUP_AFTER = 45 * 60    # give the app's own search this long to grab first
OLD_PER_HOUR = 10         # old items searched per app per hour
LOOKUPS_PER_HOUR = 4      # per app per hour
BUTTON_PUSHES = 3         # pushes with a Get it button per hour; the rest wait an hour
RESTART_EVERY = 6 * 3600  # per container
RECHECK_AFTER = 180
LIDARR_WANTED_AFTER = 86400
_lock = threading.Lock()
_hourly_task: asyncio.Task | None = None


def _path():
    return settings.data_dir() / "download_sweep.json"


def load() -> dict:
    try:
        st = json.loads(_path().read_text(encoding="utf-8"))
    except (OSError, ValueError):
        st = {}
    for k in ("apps", "items", "restarts", "pushed", "findings"):
        st.setdefault(k, {})
    st.setdefault("hourly", 0)
    return st


def edit(fn):
    """Load, change (fn(state)), save, under the lock. Returns fn's result."""
    with _lock:
        st = load()
        out = fn(st)
        _path().write_text(json.dumps(st), encoding="utf-8")
    return out


def snapshot() -> dict:
    with _lock:
        return load()


# --- pure rules (tested in __main__) ---

def retries_left(item: dict, now: float) -> int:
    return MAX_RETRIES - sum(1 for t in item.get("retries", []) if now - t < 86400)


def due_search(item: dict, added: float, now: float) -> bool:
    """New items every hour (a little under, so a late sweep doesn't skip one); older ones once a day."""
    return now - item.get("searched", 0) >= (3000 if now - added < NEW_FOR else SEARCH_OLD_EVERY)


def due_lookup(item: dict, now: float) -> bool:
    """Searched, still missing after the app had time to grab, not looked up today."""
    s = item.get("searched", 0)
    return bool(s) and now - s >= LOOKUP_AFTER and now - item.get("looked", 0) >= LOOKUP_EVERY


def plan_searches(items: list[dict], state: dict, now: float, prefix: str) -> list[dict]:
    """The items to search this hour: every due new one, then the due old ones
    longest-waiting first, OLD_PER_HOUR of them."""
    was = lambda i: state.get(prefix + i["id"], {})  # noqa: E731
    due = [i for i in items if i["search"] and due_search(was(i), i["added"], now)]
    new = [i for i in due if now - i["added"] < NEW_FOR]
    old = sorted((i for i in due if now - i["added"] >= NEW_FOR), key=lambda i: was(i).get("searched", 0))
    return new + old[:OLD_PER_HOUR]


def qbit_verdict(issues: list[dict] | None, status: str, error: str | None = "") -> str | None:
    """What a qBittorrent check's state needs restarting: 'qbittorrent' (no
    peers), 'vpn' (unreachable: the VPN container publishes its port), None.
    A refused login isn't fixed by a restart: that's the check's password."""
    if status == "down":
        return None if "refused" in (error or "") else "vpn"
    if any(i["key"] == "peers" for i in issues or []):
        return "qbittorrent"
    return None


def reason_push(entries: list[dict]) -> tuple[str, str]:
    """Phone-sized push for items without a button: [{name, reason}].
    One:  "Paddington 2 (2017): not downloading" / "No releases on any indexer"
    Many: "3 downloads not found" / a "Name · reason" line each."""
    cap = lambda s: s[:1].upper() + s[1:]  # noqa: E731
    if len(entries) == 1:
        return f"{entries[0]['name']}: not downloading", cap(entries[0]["reason"])
    lines = [f"{e['name']} · {e['reason']}" for e in entries[:15]]
    more = f"\n+{len(entries) - 15} more on the Health page" if len(entries) > 15 else ""
    return f"{len(entries)} downloads not found", "\n".join(lines) + more


# --- doing it ---

def _checks(s: Session, kind: str) -> list[ServiceCheck]:
    return s.exec(select(ServiceCheck).where(ServiceCheck.kind == kind, ServiceCheck.enabled == True)).all()  # noqa: E712


def _forget(st: dict, prefix: str) -> None:
    for k in [k for k in st["pushed"] if k.startswith(prefix)]:
        st["pushed"].pop(k)


def _once(key: str, value=True) -> bool:
    """True the first time key is pushed with this value (and records it)."""
    def mark(st):
        if st["pushed"].get(key) == value:
            return False
        st["pushed"][key] = value
        return True
    return edit(mark)


def pipeline_ok(s: Session) -> bool:
    """False while a qBittorrent check says the client can't download."""
    return not any(qbit_verdict(json.loads(c.issues) if c.issues else [], c.last_status, c.last_error) for c in _checks(s, "qbittorrent"))


def fix_queue(now: float | None = None) -> list[str]:
    """Every sweep: blocklist and search again for fake and stalled downloads.
    Returns what it did. Blocking."""
    now = now or time.time()
    done = []
    apps = snapshot()["apps"]
    with Session(engine) as s:
        if not pipeline_ok(s):
            return done
        for c in _checks(s, "arr"):
            if apps.get(str(c.id)) in ("Lidarr", "Prowlarr") or c.last_status == "down":
                continue
            d = s.get(Device, c.device_id)
            for i in json.loads(c.issues) if c.issues else []:
                kind, gid = i["key"].split(":", 1)
                if kind not in ("blocked", "stalled") or gid.startswith("a"):
                    continue
                key = f"{c.id}:{gid}"
                if retries_left(snapshot()["items"].get(key, {}), now) <= 0:
                    if d and not d.alerts_muted() and _once(f"gaveup:{key}", time.strftime("%Y-%m-%d")):
                        notifier.send(" · ".join(x for x in (i.get("eps"), f"{i.get('reason')}. Gave up for today after "
                                                             f"{MAX_RETRIES} bad releases; trying again tomorrow.") if x),
                                      title=f"{i.get('name') or i['title']}: not downloading", device_id=d.id,
                                      key=f"check:{c.id}:{i['key']}", tags="no_entry_sign", click="/health")
                    continue
                try:
                    arr.remove(c.target, c.secret, i.get("ids", []))
                except Exception as exc:  # noqa: BLE001 — next sweep tries again
                    logger.warning("doctor: couldn't remove %s on %s: %s", i["title"], c.name, exc)
                    continue

                def count(st, key=key):
                    item = st["items"].setdefault(key, {})
                    item["retries"] = [t for t in item.get("retries", []) if now - t < 86400] + [now]
                edit(count)
                c.last_checked_at = None  # read the queue again next sweep
                s.add(c)
                done.append(f"{c.name}: {i['title']}: blocklisted, searching again")
                logger.info("doctor: %s", done[-1])
        s.commit()
    return done


async def _restart(device_id: int, container: str) -> tuple[bool, str]:
    from .routers.terminal import container_action  # the Containers page's Restart, over SSH
    body = json.loads((await container_action(device_id, container, "restart")).body)
    return bool(body.get("ok")), body.get("output", "")


async def heal_pipeline(now: float | None = None) -> list[str]:
    """Restart a qBittorrent that can't download (or its VPN), read it again,
    push how it went. Also pushes Prowlarr indexers failing for over a day.
    Returns the pushes' titles."""
    now = now or time.time()
    out = []
    with Session(engine) as s:
        qbits = [(c.id, c.target, c.secret, c.device_id, qbit_verdict(json.loads(c.issues) if c.issues else [], c.last_status, c.last_error),
                  json.loads(c.issues) if c.issues else []) for c in _checks(s, "qbittorrent")]
        arrs = [(c.id, c.device_id, json.loads(c.issues) if c.issues else []) for c in _checks(s, "arr")]
        muted = {d.id for d in s.exec(select(Device)).all() if d.alerts_muted()}
    for cid, url, secret, device_id, what, issues in qbits:
        iface = next((i for i in issues if i["key"] == "iface"), None)
        if iface and device_id not in muted and _once(f"iface:{cid}"):  # a settings change: Oliver's tap
            notifier.send(iface["detail"], title=iface["title"], device_id=device_id, tags="warning", click="/health",
                          actions=[(f"Bind to {settings.qbit_interface}", "bind", f"check:{cid}"),
                                   ("Acknowledge", "ack", f"check:{cid}:iface"), ("Mute 1h", "mute", None)])
        elif not iface:
            edit(lambda st, cid=cid: st["pushed"].pop(f"iface:{cid}", None))
        if not what:
            edit(lambda st, cid=cid: _forget(st, f"pipe:{cid}:"))
            continue
        if what == "qbittorrent":  # the check can be 5 min old (or read just after a restart): look again first
            try:
                if (await asyncio.to_thread(torrent.read, url, secret)).get("dht_nodes"):
                    continue
            except Exception:  # noqa: BLE001 — unreadable now: go on and restart it
                pass
        container = "qbittorrent" if what == "qbittorrent" else settings.vpn_container
        why = "couldn't reach any peers (0 DHT nodes)" if what == "qbittorrent" else "wasn't answering"
        if not edit(lambda st, c=container: now - st["restarts"].get(c, 0) >= RESTART_EVERY and not st["restarts"].update({c: now})):
            continue  # restarted lately and still broken: the "still broken" push already went
        ok, output = await _restart(device_id, container)
        if not ok:
            title, msg, loud = f"Couldn't restart {container}", f"qBittorrent {why}. Restarting {container} failed: {output[:150]}", True
        else:
            await asyncio.sleep(RECHECK_AFTER)
            try:
                dht = (await asyncio.to_thread(torrent.read, url, secret)).get("dht_nodes") or 0
            except Exception as exc:  # noqa: BLE001
                dht = 0
                logger.info("doctor: qBittorrent unreadable after the restart: %s", exc)
            if dht:
                title, msg, loud = "qBittorrent fixed", f"qBittorrent {why}. Restarted {container}: working again ({dht} DHT nodes).", False
            else:
                title, loud = "qBittorrent still broken", True
                msg = (f"qBittorrent {why}. Restarted {container}, still not working 3 minutes later. "
                       f"No more automatic restarts for {RESTART_EVERY // 3600} hours: it needs a look.")
        if device_id not in muted:
            notifier.send(msg, title=title, priority="high" if loud else None, tags="warning" if loud else "wrench",
                          click="/health", device_id=device_id if loud else None, key=f"check:{cid}")
        out.append(title)
        with Session(engine) as s:
            c = s.get(ServiceCheck, cid)
            if c:
                c.last_checked_at = None  # read it again next sweep
                if title == "qBittorrent fixed":  # chase_wanted runs next and reads this: don't hold it back
                    c.issues = json.dumps([i for i in issues if i["key"] != "peers"])
                    c.last_status = "up"
                s.add(c)
                s.commit()
    for cid, device_id, issues in arrs:  # Prowlarr: an indexer failing for over a day, once
        for i in issues:
            if i.get("push") and i["key"].startswith("indexer:") and device_id not in muted and _once(f"idx:{cid}:{i['key']}"):
                notifier.send(i["detail"], title=i["title"], device_id=device_id, key=f"check:{cid}:{i['key']}",
                              tags="mag", click="/health")
                out.append(i["title"])
    return out


def chase_wanted(now: float | None = None) -> list[tuple[str, str]]:
    """Search what's wanted, find out why what's still missing is missing, push
    each new reason once. Returns the (title, message) pushes. Blocking: lookups
    take a minute or two each."""
    now = now or time.time()
    with Session(engine) as s:
        checks = [(c.id, c.name, c.target, c.secret, c.device_id) for c in _checks(s, "arr") if c.last_status != "down"]
        muted = {d.id for d in s.exec(select(Device)).all() if d.alerts_muted()}
        healthy = pipeline_ok(s)
    singles, batched = [], {}
    for cid, cname, url, secret, device_id in checks:
        try:
            app, base, items = arr.wanted(url, secret)
        except Exception as exc:  # noqa: BLE001 — the app's own check says it's down
            logger.info("doctor: couldn't read %s's wanted list: %s", cname, exc)
            continue
        prefix = f"{cid}:"
        edit(lambda st: st["apps"].update({str(cid): app}))
        if app == "Prowlarr":
            continue
        if app == "Lidarr":
            late = sorted((i for i in items if now - i["added"] >= LIDARR_WANTED_AFTER), key=lambda i: i["added"])
            found = {"wanted": {"title": f"{len(late)} album{'s' if len(late) != 1 else ''} wanted for over a day", "severity": "warning",
                                "detail": "Muso and Soularr retry these; NEXUS only reports them. Oldest: "
                                          + ", ".join(i["name"] for i in late[:3])}} if late else {}
            edit(lambda st: st["findings"].update({str(cid): found}))
            continue

        def prune(st):  # downloaded, unmonitored or deleted since: forget it
            ids = {i["id"] for i in items}
            for k in [k for k in st["items"] if k.startswith(prefix) and k[len(prefix):] not in ids]:
                st["items"].pop(k)
                _forget(st, f"why:{k}")
        edit(prune)
        if healthy:
            for i in plan_searches(items, snapshot()["items"], now, prefix):
                if arr.search(url, secret, base, i["search"]):
                    edit(lambda st, i=i: st["items"].setdefault(prefix + i["id"], {}).update(searched=now))
        state = snapshot()["items"]
        looked = 0
        for i in sorted(items, key=lambda i: state.get(prefix + i["id"], {}).get("looked", 0)):
            if not (healthy and looked < LOOKUPS_PER_HOUR and due_lookup(state.get(prefix + i["id"], {}), now)):
                continue
            looked += 1
            try:
                verdict = arr.why(arr.lookup(secret, base, i["lookup"]))
            except Exception as exc:  # noqa: BLE001
                logger.info("doctor: lookup for %s failed: %s", i["name"], exc)
                continue
            finding = None
            if verdict["approved"]:  # the app would take it but didn't (a delay, a race): take it
                r = verdict["approved"]
                ok, _ = arr.grab(secret, base, r["guid"], r["indexerId"])
                logger.info("doctor: grabbed %s for %s: %s", r.get("title"), i["name"], ok)
            else:
                best = verdict["best"]
                finding = {"reason": verdict["reason"], "name": i["name"], "lookup": i["lookup"], "search": i["search"],
                           "best": {k: best.get(k) for k in ("guid", "indexerId", "title", "indexer", "size", "seeders", "protocol")}
                           if best else None}

            def note(st, i=i, finding=finding):
                item = st["items"].setdefault(prefix + i["id"], {})
                item["looked"] = now
                item.pop("finding", None) if finding is None else item.update(finding=finding)
            edit(note)
        # this check's findings, and the pushes for new reasons
        state, found = snapshot(), {}
        for i in items:
            f = state["items"].get(prefix + i["id"], {}).get("finding")
            if not f:
                continue
            found[f"why:{i['id']}"] = {
                "title": f"{i['name']} isn't downloading: {f['reason']}", "severity": "warning",
                "detail": (f"Best rejected release: {arr.describe(f['best'])}. Get it downloads it anyway."
                           if f.get("best") else f"{app} searches again once a day.")}
            pkey = f"why:{prefix}{i['id']}"
            if state["pushed"].get(pkey) != f["reason"] and device_id not in muted:
                entry = {"cid": cid, "device_id": device_id, "id": i["id"], "name": i["name"], "pkey": pkey, **f}
                singles.append(entry) if f.get("best") else batched.setdefault(device_id, []).append(entry)
        edit(lambda st: st["findings"].update({str(cid): found}))
    sent = []
    for e in singles[:BUTTON_PUSHES]:
        key = f"check:{e['cid']}:why:{e['id']}"
        title, msg = reason_push([e])
        msg += f"\nBest: {arr.describe(e['best'])}"
        notifier.send(msg, title=title, device_id=e["device_id"], tags="clapper", click="/health",
                      actions=[("Get it", "grab", key), ("Acknowledge", "ack", key), ("Mute 1h", "mute", None)])
        sent.append((title, msg))
        edit(lambda st, e=e: st["pushed"].update({e["pkey"]: e["reason"]}))
    for device_id, es in batched.items():
        title, msg = reason_push(es)
        notifier.send(msg, title=title, device_id=device_id, tags="clapper", click="/health",
                      actions=[("Acknowledge", "ack", [f"check:{e['cid']}:why:{e['id']}" for e in es][:8]), ("Mute 1h", "mute", None)])
        sent.append((title, msg))
        edit(lambda st, es=es: st["pushed"].update({e["pkey"]: e["reason"] for e in es}))
    return sent


def findings(check_id: int) -> dict:
    """{key: {title, detail, severity}} for one arr check: problems.check_problems."""
    return snapshot()["findings"].get(str(check_id), {})


def app_of(check_id: int) -> str | None:
    return snapshot()["apps"].get(str(check_id))


def grab_finding(key: str) -> str:
    """The Get it button: "check:<id>:why:<item>". Grabs the best rejected
    release; if it fell out of the app's cache, looks it up again and grabs the
    same one, or searches again if it's gone. -> a short answer."""
    try:
        _, cid, _, item_id = key.split(":", 3)
    except ValueError:
        return "not a download finding"
    with Session(engine) as s:
        c = s.get(ServiceCheck, int(cid))
        if not c:
            return "that check is gone"
        url, secret = c.target, c.secret
    f = snapshot()["items"].get(f"{cid}:{item_id}", {}).get("finding") or {}
    best, name = f.get("best"), f.get("name") or item_id
    if not best:
        return f"{name}: nothing to get any more"
    app, base = arr.api_base(url, secret)
    ok, why = arr.grab(secret, base, best["guid"], best["indexerId"])
    if not ok:  # out of the app's cache: look it up again, take the same release
        if not any(r.get("guid") == best["guid"] for r in arr.lookup(secret, base, f["lookup"])):
            arr.search(url, secret, base, f["search"])
            return f"{name}: that release is gone, searched again"
        ok, why = arr.grab(secret, base, best["guid"], best["indexerId"])
    if not ok:
        return f"{name}: {app} wouldn't take it ({why[:80]})"

    def clear(st):
        st["items"].get(f"{cid}:{item_id}", {}).pop("finding", None)
        st["findings"].get(cid, {}).pop(f"why:{item_id}", None)
    edit(clear)
    return f"{name}: downloading {best['title'][:60]}"


def bind(check_id: int) -> str:
    """The Bind to tun0 button on a qBittorrent check's problem."""
    with Session(engine) as s:
        c = s.get(ServiceCheck, check_id)
        if not c or c.kind != "qbittorrent":
            return "not a qBittorrent check"
        c.last_checked_at = None
        s.add(c)
        s.commit()
        return torrent.bind(c.target, c.secret, settings.qbit_interface)


async def _hourly(now: float) -> None:
    try:
        await heal_pipeline(now)
        await asyncio.to_thread(chase_wanted, now)
    except Exception:  # noqa: BLE001 — never take the monitor down
        logger.exception("doctor: hourly sweep failed")


async def run(now: float | None = None) -> None:
    """From the monitor loop, every sweep: the queue now, the rest hourly in the background."""
    global _hourly_task
    now = now or time.time()
    await asyncio.to_thread(fix_queue, now)
    if _hourly_task and not _hourly_task.done():
        return
    if not edit(lambda st: now - st["hourly"] >= settings.download_sweep_seconds and not st.update(hourly=now)):
        return
    _hourly_task = asyncio.create_task(_hourly(now))


if __name__ == "__main__":  # ponytail: self-check (pure rules only)
    now = 1_800_000_000
    assert retries_left({}, now) == 3 and retries_left({"retries": [now - 10, now - 100, now - 90000]}, now) == 1
    assert due_search({}, now - 60, now) and not due_search({"searched": now - 600}, now - 60, now)
    assert due_search({"searched": now - 3600}, now - 60, now)              # new: hourly
    assert not due_search({"searched": now - 3600}, now - 9 * 86400, now)  # old: daily
    assert due_search({"searched": now - 86400}, now - 9 * 86400, now)
    assert not due_lookup({}, now) and not due_lookup({"searched": now - 60}, now)
    assert due_lookup({"searched": now - 3600}, now) and not due_lookup({"searched": now - 3600, "looked": now - 60}, now)
    olds = [{"id": f"m{n}", "added": now - 9 * 86400, "search": {"name": "MoviesSearch"}} for n in range(15)]
    news = [{"id": "m99", "added": now - 60, "search": {"name": "MoviesSearch"}}, {"id": "a1", "added": now - 60, "search": None}]
    picked = plan_searches(olds + news, {"1:m3": {"searched": now - 2 * 86400}, "1:m4": {"searched": now - 600}}, now, "1:")
    ids = [p["id"] for p in picked]
    assert ids[0] == "m99" and len(ids) == 1 + OLD_PER_HOUR and "m4" not in ids and "a1" not in ids, ids
    assert "m3" not in ids  # never-searched old items go first
    assert qbit_verdict([{"key": "peers"}], "up") == "qbittorrent" and qbit_verdict([], "down") == "vpn"
    assert qbit_verdict([{"key": "iface"}], "up") is None
    assert qbit_verdict([], "down", "qBittorrent refused the login (403)") is None
    assert reason_push([{"name": "Paddington 2 (2017)", "reason": "no releases on any indexer"}]) == (
        "Paddington 2 (2017): not downloading", "No releases on any indexer")
    t, m = reason_push([{"name": f"Film {n}", "reason": "none with seeders"} for n in range(17)])
    assert t == "17 downloads not found" and m.endswith("+2 more on the Health page") and m.count("\n") == 15, m
    print("ok")
