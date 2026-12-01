"""Self-check for the Overview's calendar (app/nexus/calendar.py). Run from host/:  python test_nexus_calendar.py

Covers: CALENDAR_ICS parsing; timed, all-day and weekly events; the window; soonest first, all-day before timed."""
from datetime import datetime, timedelta

from app.nexus.calendar import TZ, addresses, parse

assert addresses("") == []
assert addresses("https://a/x.ics, https://b/y.ics\nnot-a-url") == ["https://a/x.ics", "https://b/y.ics"]

ICS = b"""BEGIN:VCALENDAR
VERSION:2.0
PRODID:test
BEGIN:VEVENT
UID:1
SUMMARY:Dentist
LOCATION:Brighton
DTSTART;TZID=Australia/Melbourne:20271201T173000
DTEND;TZID=Australia/Melbourne:20271201T181500
END:VEVENT
BEGIN:VEVENT
UID:2
SUMMARY:Sydney
DTSTART;VALUE=DATE:20271202
DTEND;VALUE=DATE:20271204
END:VEVENT
BEGIN:VEVENT
UID:3
SUMMARY:Footy
DTSTART:20271125T080000Z
DTEND:20271125T100000Z
RRULE:FREQ=WEEKLY
END:VEVENT
BEGIN:VEVENT
UID:4
SUMMARY:Way later
DTSTART;VALUE=DATE:20280101
END:VEVENT
END:VCALENDAR
"""
start = datetime(2027, 12, 1, tzinfo=TZ)
got = parse([ICS], start, start + timedelta(days=8))
assert [g["title"] for g in got] == ["Dentist", "Sydney", "Footy"], got
assert got[0]["where"] == "Brighton" and not got[0]["all_day"]
assert datetime.fromtimestamp(got[0]["start"], TZ).hour == 17
assert got[1]["all_day"] and datetime.fromtimestamp(got[1]["start"], TZ).hour == 0
assert datetime.fromtimestamp(got[2]["start"], TZ).date().isoformat() == "2027-12-02"   # the weekly repeat, 7 pm Melbourne
print("nexus calendar self-checks passed")
