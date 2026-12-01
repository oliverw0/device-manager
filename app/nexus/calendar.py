"""The Overview's calendar, under the big clock: the next week of Oliver's Google Calendar, read-only.

CALENDAR_ICS is Google Calendar's private iCal address ("Settings > Integrate calendar > Secret address in iCal
format"), one or more, comma or newline separated: the same address Willow reads (LXC 106,
secrets/calendar-ics). It's a secret: never logged, never sent anywhere but Google. Cached for 10 minutes; a
calendar that doesn't answer is skipped so the rest still show.
"""
import threading
import time
from datetime import date, datetime, timedelta
from zoneinfo import ZoneInfo

import httpx

from ..config import settings

TZ = ZoneInfo("Australia/Melbourne")
CACHE_S = 600
_cache: dict = {}
_lock = threading.Lock()


def addresses(raw: str) -> list[str]:
    return [a.strip() for a in (raw or "").replace("\n", ",").split(",") if a.strip().startswith("https://")]


def parse(bodies: list[bytes], start: datetime, end: datetime) -> list[dict]:
    """iCal files -> the events overlapping [start, end), soonest first, as {title, start, end, all_day, where}
    with epoch seconds (an all-day event's day starts at local midnight). Repeating events are expanded."""
    import recurring_ical_events
    from icalendar import Calendar
    out = []
    for body in bodies:
        for ev in recurring_ical_events.of(Calendar.from_ical(body)).between(start, end):
            s, e = ev.get("DTSTART").dt, (ev.get("DTEND") or ev.get("DTSTART")).dt
            all_day = not isinstance(s, datetime)
            s = datetime(s.year, s.month, s.day, tzinfo=TZ) if all_day else (s.astimezone(TZ) if s.tzinfo else s.replace(tzinfo=TZ))
            if isinstance(e, datetime):
                e = e.astimezone(TZ) if e.tzinfo else e.replace(tzinfo=TZ)
            else:
                e = datetime(e.year, e.month, e.day, tzinfo=TZ)
            out.append({"title": str(ev.get("SUMMARY", "")).strip() or "Busy", "start": int(s.timestamp()), "end": int(e.timestamp()),
                        "all_day": all_day, "where": str(ev.get("LOCATION", "")).strip()[:80]})
    return sorted(out, key=lambda x: (x["start"], not x["all_day"]))


def upcoming(now: datetime | None = None) -> dict:
    """{"enabled", "events": the rest of today and the next 7 days, not yet over, "error"}."""
    urls = addresses(settings.calendar_ics)
    if not urls:
        return {"enabled": False, "events": []}
    with _lock:
        hit = _cache.get("cal")
        if hit and time.time() - hit[0] < CACHE_S:
            return hit[1]
    now = now or datetime.now(TZ)
    bodies, failed = [], 0
    for u in urls:
        try:
            r = httpx.get(u, timeout=10, follow_redirects=True)
            r.raise_for_status()
            bodies.append(r.content)
        except Exception:  # noqa: BLE001  one calendar failing shouldn't hide the others (and never log the address)
            failed += 1
    day0 = datetime.combine(now.date(), datetime.min.time(), TZ)
    try:
        evs = [e for e in parse(bodies, day0, day0 + timedelta(days=8)) if e["end"] > now.timestamp()][:30]
    except Exception:  # noqa: BLE001  a calendar Google sent that icalendar can't read
        evs, failed = [], len(urls)
    v = {"enabled": True, "events": evs, "error": f"{failed} of {len(urls)} calendars didn't answer" if failed else ""}
    with _lock:
        _cache["cal"] = (time.time(), v)
    return v


def demo(now: datetime | None = None) -> dict:
    """Made-up events for the demo (NEXUS_DEMO): one today, one tomorrow, an all-day trip."""
    now = now or datetime.now(TZ)
    at = lambda d, h, m=0: int(datetime.combine(now.date() + timedelta(days=d), datetime.min.time(), TZ).replace(hour=h, minute=m).timestamp())  # noqa: E731
    day = lambda d: int(datetime.combine(now.date() + timedelta(days=d), datetime.min.time(), TZ).timestamp())  # noqa: E731
    return {"enabled": True, "error": "", "events": [
        {"title": "Dentist", "start": at(0, 17, 30), "end": at(0, 18, 15), "all_day": False, "where": "Brighton"},
        {"title": "Dinner at Mum's", "start": at(1, 18), "end": at(1, 21), "all_day": False, "where": ""},
        {"title": "Sydney", "start": day(3), "end": day(5), "all_day": True, "where": "Manly"},
        {"title": "Flight home QF432", "start": at(5, 19, 15), "end": at(5, 20, 50), "all_day": False, "where": "SYD"},
    ]}
