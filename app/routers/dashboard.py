import json
from datetime import datetime, timedelta, timezone
from typing import Optional
from zoneinfo import ZoneInfo

AEST = ZoneInfo("Australia/Sydney")  # handles AEST/AEDT automatically

from fastapi import APIRouter, Depends, Form, Request
from fastapi.responses import HTMLResponse, JSONResponse, RedirectResponse
from fastapi.templating import Jinja2Templates
from sqlmodel import Session, delete, select

from .. import gaming, problems, remote, topology
from ..config import settings
from ..database import get_session
from ..models import AlertEvent, ContainerHistory, Device, HourlyHistory, ReportHistory, ServiceCheck, generate_api_key

from ..assets import STATIC_VERSION

router = APIRouter()

# "Mute always" is just a mute window that never ends; alerts_muted() needs no special case.
MUTED_FOREVER = datetime(9999, 1, 1)
templates = Jinja2Templates(directory="app/templates")
templates.env.globals["static_version"] = STATIC_VERSION


def apt_count() -> int:
    """The menu's Devices badge (templates/_shell.html): machines with package updates waiting."""
    from ..database import engine
    with Session(engine) as s:
        return len(s.exec(select(Device.id).where(Device.apt_needs_update == True)).all())  # noqa: E712


templates.env.globals["apt_count"] = apt_count
templates.env.globals["stopped_cleanly"] = problems.stopped_cleanly


def _fmt_uptime(seconds) -> str:
    try:
        total = int(float(seconds))
    except (TypeError, ValueError):
        return "—"
    days, rem = divmod(total, 86400)
    hours, rem = divmod(rem, 3600)
    minutes, _ = divmod(rem, 60)
    parts = []
    if days:
        parts.append(f"{days}d")
    if hours:
        parts.append(f"{hours}h")
    parts.append(f"{minutes}m")
    return " ".join(parts)


def _to_datetime(value):
    if isinstance(value, datetime):
        return value
    if isinstance(value, str):
        try:
            return datetime.fromisoformat(value)
        except ValueError:
            return None
    return None


def _fmt_dt(value) -> str:
    dt = _to_datetime(value)
    if dt is None:
        return "never" if value in (None, "") else str(value)
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)  # stored timestamps are UTC
    return dt.astimezone(AEST).strftime("%Y-%m-%d %H:%M %Z")


def _fmt_reltime(value) -> str:
    """Accepts either an ISO/datetime timestamp or a raw seconds-ago float."""
    if isinstance(value, (int, float)):
        seconds = value
    else:
        dt = _to_datetime(value)
        if dt is None:
            return "never"
        seconds = (datetime.utcnow() - dt).total_seconds()
    seconds = max(0, int(seconds))
    if seconds < 60:
        return f"{seconds}s ago"
    minutes, sec = divmod(seconds, 60)
    if minutes < 60:
        return f"{minutes}m ago"
    hours, minutes = divmod(minutes, 60)
    if hours < 24:
        return f"{hours}h {minutes}m ago"
    days, hours = divmod(hours, 24)
    return f"{days}d {hours}h ago"


templates.env.filters["uptime"] = _fmt_uptime
templates.env.filters["dt"] = _fmt_dt
templates.env.filters["reltime"] = _fmt_reltime
templates.env.globals["psu_presets"] = remote.PSU_PRESETS
templates.env.globals["pbs_late_hours"] = settings.pbs_backup_max_age_hours
templates.env.globals["sustained_minutes"] = settings.alert_sustained_minutes
templates.env.filters["fromjson"] = json.loads


# Distros with their own icon; anything else Linux gets Tux (see .os-* in style.css).
_DISTROS = ("ubuntu", "debian", "raspbian", "fedora", "arch")


def os_key(system: Optional[dict]) -> Optional[str]:
    if not system:
        return None
    os_name = system.get("os") or "linux"  # clients from before OS reporting are all Linux (see remote.device_os)
    if os_name != "linux":
        return {"windows": "windows", "darwin": "macos"}.get(os_name)
    version = (system.get("os_version") or "").lower()
    if "raspberry" in version or "raspbian" in version:
        return "raspbian"
    # Asahi before fedora/debian/arch: "Fedora Linux Asahi Remix 40", or any distro
    # on Apple Silicon ("Debian 13" with kernel 6.17.9+deb13-asahi). The kernel is
    # the reliable tell for Docker clients, which can't read the hardware model.
    kernel = (system.get("kernel") or "").lower()
    model = (system.get("hardware_model") or "").lower()
    if "asahi" in version or "asahi" in kernel or model.startswith("apple"):
        return "asahi"
    if version.startswith("dsm") or "synology" in version or model.startswith("synology"):
        return "synology"
    return next((d for d in _DISTROS if d in version), "linux")


def serialize_device(device: Device) -> dict:
    report = json.loads(device.last_report_json) if device.last_report_json else None
    system = (report or {}).get("system") or {}
    if system.get("disks"):
        # Older Docker clients list the single files Docker bind-mounts into the
        # container (/etc/resolv.conf, /etc/hostname, /etc/hosts) as drives.
        system["disks"] = [dk for dk in system["disks"] if not (dk.get("mount") or "").startswith("/etc/")]
    seconds_since_seen: Optional[float] = None
    if device.last_seen_at:
        seconds_since_seen = (datetime.utcnow() - device.last_seen_at).total_seconds()

    return {
        "id": device.id,
        "name": device.name,
        "notes": device.notes,
        "is_online": device.is_online,
        "last_seen_at": device.last_seen_at.isoformat() if device.last_seen_at else None,
        "seconds_since_seen": seconds_since_seen,
        "report_interval_seconds": device.report_interval_seconds,
        "offline_after_seconds": device.offline_after_seconds,
        "ssh_enabled": device.ssh_enabled,
        "last_report_ip": device.last_report_ip,
        "os": remote.device_os(device),
        "apt_needs_update": bool(device.apt_needs_update),
        "alerts_muted": device.alerts_muted(),
        "alerts_muted_until": device.alerts_muted_until.isoformat() if device.alerts_muted_until else None,
        "alerts_muted_forever": device.alerts_muted_until == MUTED_FOREVER,
        "os_key": os_key(report and report.get("system")),
        "agent_version": report.get("agent_version") if report else None,
        "report": report,
    }


@router.get("/")
def home():
    """NEXUS is the home page: the action board (what's wrong, and what needs Oliver)."""
    return RedirectResponse(url="/nexus/", status_code=302)


@router.get("/devices", response_class=HTMLResponse)
def index(request: Request, session: Session = Depends(get_session)):
    return _render_index(request, session)


def _fleet(session: Session) -> list[dict]:
    """Devices for the front page cards: serialized plus a short CPU sparkline."""
    out = []
    for d in sorted(session.exec(select(Device)).all(), key=lambda d: d.name.lower()):
        s = serialize_device(d)
        rows = session.exec(
            select(ReportHistory.timestamp, ReportHistory.cpu_percent).where(ReportHistory.device_id == d.id)
            .order_by(ReportHistory.timestamp.desc()).limit(30)
        ).all()
        # timestamped, so the sparkline shows a gap where the device stopped reporting
        s["cpu_spark"] = [{"t": t.isoformat(), "v": v} for t, v in reversed(rows)]
        out.append(s)
    return out


def _render_index(request: Request, session: Session, add_error: str = "", add_name: str = ""):
    from .updates import latest_client_version  # updates imports this module

    serialized = _fleet(session)
    apt_alert_count = sum(1 for d in serialized if d["apt_needs_update"])
    latest = latest_client_version([d["agent_version"] for d in serialized if d["report"]])
    return templates.TemplateResponse(
        "index.html",
        {"request": request, "devices": serialized, "apt_alert_count": apt_alert_count,
         "add_error": add_error, "add_name": add_name, "latest_client": latest},
        status_code=400 if add_error else 200,
    )


@router.get("/devices.json")
def devices_json(session: Session = Depends(get_session)):
    return _fleet(session)


def _apt_count(session: Session) -> int:
    return len(session.exec(select(Device).where(Device.apt_needs_update == True)).all())  # noqa: E712


def _all_containers(session: Session) -> list[dict]:
    """Flatten every device's last-reported containers, tagged with the device."""
    rows = []
    for d in session.exec(select(Device).order_by(Device.name)).all():
        report = json.loads(d.last_report_json) if d.last_report_json else {}
        for c in (report or {}).get("docker_containers", []):
            rows.append({
                "device_id": d.id, "device_name": d.name,
                "device_online": d.is_online, "device_ssh_enabled": d.ssh_enabled, **c,
            })
    return rows


@router.get("/containers", response_class=HTMLResponse)
def containers_page(request: Request, session: Session = Depends(get_session)):
    rows = _all_containers(session)
    running = sum(1 for c in rows if "running" in (c.get("status") or "").lower())
    return templates.TemplateResponse(
        "containers.html",
        {"request": request, "containers": rows, "running": running, "apt_alert_count": _apt_count(session)},
    )


@router.get("/stacks", response_class=HTMLResponse)
def stacks_page(request: Request, session: Session = Depends(get_session)):
    grouped: dict = {}
    for c in _all_containers(session):
        if not c.get("stack"):
            continue
        g = grouped.setdefault(
            (c["device_id"], c["stack"]),
            {
                "device_id": c["device_id"], "device_name": c["device_name"],
                "device_ssh_enabled": c["device_ssh_enabled"], "stack": c["stack"], "members": [],
            },
        )
        g["members"].append(c)
    stacks = sorted(grouped.values(), key=lambda s: (s["device_name"], s["stack"]))
    for s in stacks:
        s["total"] = len(s["members"])
        s["running"] = sum(1 for m in s["members"] if "running" in (m.get("status") or "").lower())
    return templates.TemplateResponse(
        "stacks.html", {"request": request, "stacks": stacks, "apt_alert_count": _apt_count(session)}
    )


@router.get("/alerts", response_class=HTMLResponse)
def alerts_page(request: Request, session: Session = Depends(get_session)):
    alerts = session.exec(select(AlertEvent).order_by(AlertEvent.created_at.desc()).limit(200)).all()
    return templates.TemplateResponse(
        "alerts.html", {"request": request, "alerts": alerts, "apt_alert_count": _apt_count(session)}
    )


@router.post("/devices")
def create_device(
    request: Request,
    name: str = Form(...),
    notes: str = Form(""),
    platform: str = Form("docker"),
    report_interval_seconds: int = Form(60),
    offline_after_seconds: int = Form(150),
    ssh_enabled: bool = Form(False),
    ssh_host: str = Form(""),
    ssh_port: int = Form(22),
    session: Session = Depends(get_session),
):
    name = name.strip()
    error = ""
    if not name:
        error = "Name is required."
    elif session.exec(select(Device).where(Device.name == name)).first():
        error = f"A device named '{name}' already exists."
    elif report_interval_seconds < 5 or offline_after_seconds <= report_interval_seconds:
        error = "Offline after must be longer than the report interval (min 5s)."
    if error:
        return _render_index(request, session, add_error=error, add_name=name)
    device = Device(
        name=name,
        notes=notes.strip(),
        report_interval_seconds=report_interval_seconds,
        offline_after_seconds=offline_after_seconds,
        ssh_enabled=ssh_enabled,
        ssh_host=ssh_host.strip() or None,
        ssh_port=ssh_port or 22,
    )
    session.add(device)
    session.commit()
    session.refresh(device)
    if platform not in ("docker", "native", "windows"):
        platform = "docker"
    return RedirectResponse(url=f"/devices/{device.id}?platform={platform}#settings", status_code=303)


@router.get("/devices/{device_id}", response_class=HTMLResponse)
def device_detail(request: Request, device_id: int, session: Session = Depends(get_session)):
    device = session.get(Device, device_id)
    alerts = session.exec(
        select(AlertEvent).where(AlertEvent.device_id == device_id).order_by(AlertEvent.created_at.desc()).limit(20)
    ).all()
    apt_alert_count = len(session.exec(select(Device).where(Device.apt_needs_update == True)).all())  # noqa: E712
    checks = session.exec(
        select(ServiceCheck).where(ServiceCheck.device_id == device_id).order_by(ServiceCheck.name)
    ).all()
    from .updates import is_outdated, latest_client_version  # updates imports this module

    serialized = serialize_device(device)
    latest = latest_client_version([serialized["agent_version"]])
    guest_links, power_share = _power_links(session, device)
    # gaming PCs only: on a server the same high-draw plateaus are builds or backups
    gaming_week = gaming.week_summary(session, device.id, settings.history_retention_days) if remote.is_windows(device) else None
    everyone = sorted(session.exec(select(Device)).all(), key=lambda d: d.name.lower())
    inferred = topology.inferred_parent(everyone, device)
    groups = sorted({c.group for c in session.exec(select(ServiceCheck)).all() if c.group})
    return templates.TemplateResponse(
        "device_detail.html",
        {
            "request": request,
            "device": serialized,
            "guest_links": guest_links,
            "power_share": power_share,
            "gaming": gaming_week,
            "latest_client": latest,
            "client_outdated": bool(device.last_report_json) and is_outdated(serialized["agent_version"], latest),
            "api_key": device.api_key,
            "alerts": alerts,
            "apt_alert_count": apt_alert_count,
            "checks": checks,
            "others": [d for d in everyone if d.id != device.id],
            "parent_id": device.parent_id,
            "inferred_parent": next((d for d in everyone if d.id == inferred), None),
            "thresholds": {k: getattr(device, f"alert_{k}_percent") for k in ("cpu", "mem", "disk")},
            "offline_ok": device.offline_ok,
            "defaults": {k: getattr(settings, f"alert_{k}_percent") for k in ("cpu", "mem", "disk")},
            "check_groups": groups,
            "prefill": {"name": request.query_params.get("check_name", ""), "target": request.query_params.get("check_target", "")},
        },
    )


def _power_links(session: Session, device: Device):
    """Tie Proxmox guests in power reports to devices, by name.
    Returns ({guest name lowercased: device id} for linking a host's guest list,
    and this device's own share {host_id, host_name, cpu_w} if it's a guest)."""
    devices = session.exec(select(Device)).all()
    names: dict[str, int] = {}
    reports = {}
    for d in devices:
        rep = json.loads(d.last_report_json) if d.last_report_json else {}
        reports[d.id] = rep or {}
        names[d.name.lower()] = d.id
        host = ((rep or {}).get("system") or {}).get("hostname")
        if host:
            names.setdefault(host.lower(), d.id)
    mine = {n for n, i in names.items() if i == device.id}
    share = None
    for d in devices:
        if d.id == device.id:
            continue
        for g in ((reports[d.id].get("power") or {}).get("guests") or []):
            if (g.get("name") or "").lower() in mine and g.get("cpu_w") is not None:
                share = {"host_id": d.id, "host_name": d.name, "cpu_w": g["cpu_w"]}
    return names, share


@router.post("/devices/{device_id}/rename")
def rename_device(device_id: int, name: str = Form(...), notes: Optional[str] = Form(None),
                  session: Session = Depends(get_session)):
    """Name (and notes) from the device page. Names are unique; the client
    doesn't care, it reports by API key."""
    device = session.get(Device, device_id)
    if device is None:
        return JSONResponse({"detail": "Unknown device"}, status_code=404)
    name = name.strip()[:64]
    if not name:
        return JSONResponse({"detail": "The name can't be empty."}, status_code=400)
    taken = session.exec(select(Device).where(Device.name == name, Device.id != device_id)).first()
    if taken:
        return JSONResponse({"detail": f"Another device is already called {name}."}, status_code=400)
    device.name = name
    if notes is not None:
        device.notes = notes.strip()[:200]
    session.add(device)
    session.commit()
    return {"ok": True, "name": device.name, "notes": device.notes}


@router.post("/devices/{device_id}/alerting")
def update_alerting(device_id: int, parent: str = Form(""), cpu: str = Form(""), mem: str = Form(""),
                    disk: str = Form(""), offline_ok: bool = Form(False), session: Session = Depends(get_session)):
    """Runs on (parent: "" = from the power report, "0" = nothing), this
    device's alert thresholds (blank = the global default, 0 = off), and
    whether being offline is normal for it (a PC that's switched off)."""
    device = session.get(Device, device_id)
    if device:
        device.offline_ok = offline_ok
        device.parent_id = int(parent) if parent.strip().lstrip("-").isdigit() and int(parent) != device_id else None
        for key, value in (("cpu", cpu), ("mem", mem), ("disk", disk)):
            v = value.strip()
            setattr(device, f"alert_{key}_percent", max(0, min(100, int(v))) if v.isdigit() else None)
        session.add(device)
        session.commit()
    return RedirectResponse(url=f"/devices/{device_id}#settings", status_code=303)


@router.post("/devices/{device_id}/mute")
def mute_device(device_id: int, minutes: int = Form(...), session: Session = Depends(get_session)):
    """minutes > 0 mutes for that long, -1 mutes until unmuted, 0 unmutes."""
    device = session.get(Device, device_id)
    if device:
        if minutes < 0:
            device.alerts_muted_until = MUTED_FOREVER
        else:
            device.alerts_muted_until = datetime.utcnow() + timedelta(minutes=minutes) if minutes > 0 else None
        session.add(device)
        session.commit()
    return RedirectResponse(url=f"/devices/{device_id}", status_code=303)


# range -> (days, bucket hours) for the long charts, read from HourlyHistory
RANGES = {"7d": (7, 1), "30d": (30, 2), "90d": (90, 6), "1y": (365, 24)}


def long_history(session: Session, device_id: int, days: int, bucket_hours: int, now: datetime | None = None) -> list[dict]:
    """Hourly averages over `days`, merged into buckets of bucket_hours
    (averages weighted by samples; disk is the highest)."""
    now = now or datetime.utcnow()
    rows = session.exec(select(HourlyHistory).where(HourlyHistory.device_id == device_id,
                                                    HourlyHistory.hour >= now - timedelta(days=days))
                        .order_by(HourlyHistory.hour)).all()
    out: dict[datetime, list] = {}
    for r in rows:
        h = r.hour - timedelta(hours=r.hour.hour % bucket_hours) if bucket_hours > 1 else r.hour
        out.setdefault(h, []).append(r)
    result = []
    for start, rs in out.items():
        n = sum(r.samples for r in rs) or len(rs)
        w = lambda attr: sum(getattr(r, attr) * (r.samples or 1) for r in rs) / n  # noqa: E731
        pw = [(r.power_w, r.samples or 1) for r in rs if r.power_w is not None]
        result.append({
            "timestamp": start.isoformat(),
            "cpu_percent": round(w("cpu_percent"), 1),
            "mem_percent": round(w("mem_percent"), 1),
            "disk_percent": max(r.disk_percent for r in rs),
            "power_w": round(sum(p * k for p, k in pw) / sum(k for _, k in pw), 1) if pw else None,
        })
    return result


@router.get("/devices/{device_id}/history.json")
def device_history(device_id: int, range: str = "", session: Session = Depends(get_session)):
    """No range: the newest 500 reports. range=7d|30d|90d|1y: hourly averages."""
    if range in RANGES:
        return long_history(session, device_id, *RANGES[range])
    rows = session.exec(
        select(ReportHistory)
        .where(ReportHistory.device_id == device_id)
        .order_by(ReportHistory.timestamp.desc())
        .limit(500)
    ).all()
    rows = list(reversed(rows))  # newest 500, back in chronological order
    return [
        {
            "timestamp": r.timestamp.isoformat(),
            "cpu_percent": r.cpu_percent,
            "mem_percent": r.mem_percent,
            "disk_percent": r.disk_percent,
            "power_w": r.power_w,
        }
        for r in rows
    ]


@router.get("/devices/{device_id}/containers/history.json")
def container_history(device_id: int, session: Session = Depends(get_session)):
    # Most-recent rows first, grouped per container, capped to keep the
    # background sparklines light. We over-fetch then trim per container.
    points_per_container = 60
    rows = session.exec(
        select(ContainerHistory)
        .where(ContainerHistory.device_id == device_id)
        .order_by(ContainerHistory.timestamp.desc())
        .limit(2000)
    ).all()

    grouped: dict[str, list] = {}
    for r in rows:
        series = grouped.setdefault(r.container_name, [])
        if len(series) >= points_per_container:
            continue
        series.append(
            {
                "timestamp": r.timestamp.isoformat(),
                "cpu_percent": r.cpu_percent,
                "mem_percent": r.mem_percent,
            }
        )

    # rows came newest-first; reverse each series to chronological order
    return {name: list(reversed(series)) for name, series in grouped.items()}


def ssh_candidates(device: Device) -> list[str]:
    """Ordered SSH targets to try: Tailscale first, then local addresses.
    The terminal attempts each until one connects (and is the right machine,
    see remote.connect).
      1. explicit override (if set) — used alone
      2. Tailscale IPs (100.x…), then the MagicDNS name
      3. the address its last report came from — what the host actually sees
      4. the device's self-reported LAN IP (older Docker clients report their
         container's bridge IP here, which can belong to another machine)
    """
    if device.ssh_host:
        return [device.ssh_host]

    out: list[str] = []
    report = json.loads(device.last_report_json) if device.last_report_json else {}
    report = report or {}
    ts = report.get("tailscale") or {}
    out.extend(ts.get("ips") or [])
    if ts.get("dns_name"):
        out.append(ts["dns_name"])
    if device.last_report_ip:
        out.append(device.last_report_ip)
    system = report.get("system") or {}
    if system.get("local_ip"):
        out.append(system["local_ip"])

    seen = set()
    ordered = []
    for addr in out:
        if addr and addr not in seen:
            seen.add(addr)
            ordered.append(addr)
    return ordered


def derive_ssh_host(device: Device) -> Optional[str]:
    candidates = ssh_candidates(device)
    return candidates[0] if candidates else None


@router.get("/devices/{device_id}/ssh-users.json")
def ssh_users(device_id: int, session: Session = Depends(get_session)):
    device = session.get(Device, device_id)
    if device is None:
        return {"ssh_enabled": False, "users": [], "host": None}
    report = json.loads(device.last_report_json) if device.last_report_json else {}
    return {
        "ssh_enabled": device.ssh_enabled,
        "users": (report or {}).get("ssh_users", []),
        "host": derive_ssh_host(device),
        "port": device.ssh_port,
    }


@router.post("/devices/{device_id}/ssh")
def update_ssh(
    device_id: int,
    ssh_enabled: bool = Form(False),
    ssh_host: str = Form(""),
    ssh_port: int = Form(22),
    session: Session = Depends(get_session),
):
    device = session.get(Device, device_id)
    if device:
        device.ssh_enabled = ssh_enabled
        device.ssh_host = ssh_host.strip() or None
        device.ssh_port = ssh_port or 22
        session.add(device)
        session.commit()
    return RedirectResponse(url=f"/devices/{device_id}", status_code=303)


@router.post("/devices/{device_id}/rotate-key")
def rotate_key(device_id: int, session: Session = Depends(get_session)):
    device = session.get(Device, device_id)
    device.api_key = generate_api_key()
    session.add(device)
    session.commit()
    return RedirectResponse(url=f"/devices/{device_id}", status_code=303)


@router.post("/devices/{device_id}/delete")
def delete_device(device_id: int, session: Session = Depends(get_session)):
    session.exec(delete(ReportHistory).where(ReportHistory.device_id == device_id))
    session.exec(delete(AlertEvent).where(AlertEvent.device_id == device_id))
    device = session.get(Device, device_id)
    if device:
        session.delete(device)
    session.commit()
    return RedirectResponse(url="/devices", status_code=303)
