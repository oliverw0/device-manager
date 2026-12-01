"""Self-check for the Overview's notifications and the dock's app dialogs (app/nexus/notices.py).
Run from host/:  python test_nexus_notices.py

Covers: NTFY_FEEDS names and bare URLs; ntfy's poll answer (only messages, only the last day, priority to colour);
Sonarr's and Radarr's history (only grabbed/imported/failed, titles with the episode code or the year, the window);
the download queue's progress and problem flag.
"""
import json

from app.nexus.notices import feeds, parse_history, parse_ntfy, parse_queue

assert feeds("") == []
assert feeds("Willow=https://ntfy.sh/aaa, Muso=https://ntfy.sh/bbb") == [("Willow", "https://ntfy.sh/aaa"), ("Muso", "https://ntfy.sh/bbb")]
assert feeds("https://ntfy.sh/ccc") == [("ntfy.sh", "https://ntfy.sh/ccc")]

NOW = 1_800_000_000
body = "\n".join(json.dumps(e) for e in [
    {"event": "open", "time": NOW},
    {"event": "message", "time": NOW - 60, "title": "Job done", "message": "Garry's Mod is up", "priority": 3},
    {"event": "message", "time": NOW - 120, "message": "Disk nearly full", "priority": 4},
    {"event": "message", "time": NOW - 180, "message": "pve is down", "priority": 5},
    {"event": "message", "time": NOW - 90000, "message": "too old"},
]) + "\nnot json"
got = parse_ntfy("Willow", body, NOW - 86400)
assert [g["text"] for g in got] == ["Garry's Mod is up", "Disk nearly full", "pve is down"], got
assert [g["level"] for g in got] == ["", "warn", "bad"]
assert got[0] == {"at": NOW - 60, "src": "Willow", "title": "Job done", "text": "Garry's Mod is up", "level": ""}

son = [
    {"eventType": "grabbed", "date": "2027-01-15T08:00:00Z", "series": {"title": "Lanterns"}, "episode": {"seasonNumber": 1, "episodeNumber": 5}},
    {"eventType": "downloadFolderImported", "date": "2027-01-15T09:00:00Z", "series": {"title": "Lanterns"}, "episode": {"seasonNumber": 1, "episodeNumber": 5}},
    {"eventType": "episodeFileDeleted", "date": "2027-01-15T09:30:00Z", "series": {"title": "Lanterns"}},
    {"eventType": "downloadFailed", "date": "2027-01-15T10:00:00Z", "sourceTitle": "Some.Show.S02E01"},
    {"eventType": "grabbed", "date": "2020-01-01T00:00:00Z", "series": {"title": "Old"}},
]
since = 1_800_000_000 - 86400
h = parse_history("sonarr", son, since)
assert [(x["title"], x["text"], x["level"]) for x in h] == [("Lanterns S01E05", "Grabbed", ""), ("Lanterns S01E05", "Imported", ""),
                                                              ("Some.Show.S02E01", "Failed", "bad")], h
assert all(x["src"] == "Sonarr" for x in h)
rad = parse_history("radarr", [{"eventType": "grabbed", "date": "2027-01-15T08:00:00Z", "movie": {"title": "Sinners", "year": 2025}}], since)
assert rad[0]["title"] == "Sinners (2025)" and rad[0]["src"] == "Radarr"

q = parse_queue("radarr", [{"movie": {"title": "Sinners", "year": 2025}, "size": 1000, "sizeleft": 250, "trackedDownloadState": "downloading",
                            "timeleft": "00:12:00"},
                           {"movie": {"title": "Fake", "year": 2024}, "size": 0, "sizeleft": 0, "status": "Queued", "trackedDownloadStatus": "warning"},
                           {"movie": {"title": "Stuck", "year": 2023}, "size": 10, "sizeleft": 0, "trackedDownloadState": "importPending"}])
assert q[0]["progress"] == 0.75 and q[0]["state"] == "downloading" and q[0]["left"] == "00:12:00" and not q[0]["problem"]
assert q[1]["progress"] == 0 and q[1]["state"] == "queued" and q[1]["problem"]
assert q[2]["state"] == "waiting to import" and q[2]["progress"] == 1

print("nexus notices self-checks passed")
