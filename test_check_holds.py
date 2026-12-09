"""Self-check: a failing check pushes "Service down" only when its machines are fine. Run: python test_check_holds.py

First failure looks again before pushing; while any machine is offline (or quiet for two reports) the push is held
and goes out once they're all back; "recovered" is pushed only after a pushed "down".
"""
import asyncio
import warnings
import os
import tempfile
from datetime import datetime, timedelta

warnings.simplefilter("ignore", DeprecationWarning)

os.environ.update(ADMIN_USERNAME="admin", ADMIN_PASSWORD="hunter2", SESSION_HTTPS_ONLY="false",
                  DATABASE_URL=f"sqlite:///{tempfile.mkdtemp()}/t.db", NTFY_URL="http://127.0.0.1:9/topic")
os.chdir(tempfile.mkdtemp())
os.symlink(os.path.join(os.path.dirname(os.path.abspath(__file__)), "app"), "app")
os.makedirs("data", exist_ok=True)

from sqlmodel import Session, SQLModel, select  # noqa: E402

from app import monitor, notifier  # noqa: E402
from app.database import engine  # noqa: E402
from app.models import Device, ServiceCheck  # noqa: E402

SQLModel.metadata.create_all(engine)
SENT = []
notifier.send = lambda message, **kw: SENT.append(kw.get("title")) or True
STATUS = {"now": "up"}


async def fake_run(kind, target, secret="", expect=""):
    return STATUS["now"], 1.0, None if STATUS["now"] == "up" else "HTTP 503", None, None


monitor._run_check = fake_run
now = datetime.utcnow()
with Session(engine) as s:
    host = Device(name="pve", api_key="k1", last_seen_at=now, is_online=True)
    nas = Device(name="nas", api_key="k2", last_seen_at=now, is_online=True)
    pc = Device(name="pc", api_key="k3", last_seen_at=now - timedelta(days=1), is_online=False, offline_ok=True)
    s.add_all([host, nas, pc])
    s.commit()
    chk = ServiceCheck(device_id=host.id, name="Rakazo bot: muso", kind="http", target="http://x/health/muso",
                       interval_seconds=300, last_status="up")
    s.add(chk)
    s.commit()
    cid, nas_id = chk.id, nas.id


def run(status, nas_online=True):
    STATUS["now"] = status
    with Session(engine) as s:
        c, n = s.get(ServiceCheck, cid), s.get(Device, nas_id)
        c.last_checked_at = None                                   # due now
        n.is_online, n.last_seen_at = nas_online, datetime.utcnow() if nas_online else datetime.utcnow() - timedelta(hours=1)
        for d in (s.get(Device, 1),):
            d.last_seen_at = datetime.utcnow()
        s.add_all([c, n])
        s.commit()
    asyncio.run(monitor.check_services())


# a service fails on its own: no push on the first failure (looks again in 150 s), push on the second
run("down")
assert SENT == [], SENT
with Session(engine) as s:
    c = s.get(ServiceCheck, cid)
    assert (datetime.utcnow() - c.last_checked_at).total_seconds() > 300 - 150 - 5   # due again in ~150 s
run("down")
assert SENT == ["Service down"], SENT
run("down")
assert SENT == ["Service down"], SENT                                # not again while it stays down
run("up")
assert SENT == ["Service down", "Service recovered"], SENT

# the NAS goes off: the check fails behind it. No service push while it's off, one when it's back and still down
SENT.clear()
run("down", nas_online=False)
run("down", nas_online=False)
run("down", nas_online=False)
assert SENT == [], SENT
run("down")                                                         # NAS back, service still down: now push
assert SENT == ["Service down"], SENT

# machine off, service comes back with it: nothing at all (the machine's own pushes cover it)
run("up")
assert SENT == ["Service down", "Service recovered"], SENT
SENT.clear()
run("down", nas_online=False)
run("down", nas_online=False)
run("up")
assert SENT == [], SENT

# two checks on one address going down together: one push
with Session(engine) as s:
    s.add(ServiceCheck(device_id=1, name="Rakazo bot: lab", kind="http", target="http://x/health/lab",
                       interval_seconds=300, last_status="up"))
    s.commit()
SENT.clear()
for _ in range(2):
    STATUS["now"] = "down"
    with Session(engine) as s:
        for c in s.exec(select(ServiceCheck)).all():
            c.last_checked_at = None
            s.add(c)
        s.get(Device, nas_id).last_seen_at = datetime.utcnow()
        s.get(Device, 1).last_seen_at = datetime.utcnow()
        s.commit()
    asyncio.run(monitor.check_services())
assert SENT == ["Service down"], SENT

# a machine quiet for two reports counts as down before NEXUS marks it offline
with Session(engine) as s:
    n = s.get(Device, nas_id)
    n.is_online, n.last_seen_at = True, datetime.utcnow() - timedelta(seconds=130)
    s.add(n)
    s.commit()
    assert monitor.machines_down(s) == ["nas"], monitor.machines_down(s)   # the switched-off PC doesn't count
print("check holds ok")
