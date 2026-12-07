"""qBittorrent: can it reach anyone at all?

The 'qbittorrent' check logs in to qBittorrent's Web API (the check's secret is
"user:password") and reads the transfer state. It's there because a broken
client looks exactly like dead torrents: from 1 to 3 Dec 2026 qBittorrent sent
its tracker and DHT traffic out the container's eth0, which Gluetun's firewall
drops, so every grab sat on "downloading metadata" for days while its ping
healthcheck stayed green. Two findings:

- peers: 0 DHT nodes. With DHT on, a client that can reach the internet has
  dozens within a minute. The doctor (doctor.py) restarts it and reads again.
- iface: not bound to the VPN interface (settings.qbit_interface, "tun0").
  Bound, it can't send anything outside the tunnel. A button binds it.
"""
import httpx


class TorrentError(Exception):
    """qBittorrent couldn't be read; the message says why."""


def _login(c: httpx.Client | httpx.AsyncClient, url: str, secret: str):
    user, _, password = secret.partition(":")
    return c.post(f"{url}/api/v2/auth/login", data={"username": user, "password": password},
                  headers={"Referer": url})


def assess(info: dict, prefs: dict, iface: str) -> tuple[str, list[dict]]:
    """transfer/info + app/preferences -> (summary, issues). Pure, for testing."""
    dht, status = info.get("dht_nodes") or 0, info.get("connection_status") or "?"
    issues = []
    if prefs.get("dht", True) and dht == 0:
        issues.append({"key": "peers", "severity": "high", "title": "qBittorrent can't reach any peers",
                       "detail": f"0 DHT nodes (connection {status}). Nothing can start downloading. "
                                 "The doctor restarts it once and checks again.", "auto": True})
    bound = prefs.get("current_network_interface") or ""
    if iface and bound != iface:
        issues.append({"key": "iface", "severity": "warning", "title": f"qBittorrent isn't bound to the VPN ({iface})",
                       "detail": f"Network interface is {bound or 'any'}. Unbound, its traffic can leave by the "
                                 f"wrong interface and be dropped. Bind to {iface} fixes it."})
    summary = f"{dht} DHT nodes, {status}" + (f", bound to {bound}" if bound else ", not bound to an interface")
    return summary, issues


async def check(url: str, secret: str, iface: str) -> tuple[bool, str, str | None, list[dict]]:
    """-> (read ok, summary, error, issues). Raises TorrentError."""
    try:
        async with httpx.AsyncClient(timeout=15) as c:
            r = await _login(c, url, secret)
            if r.status_code >= 400 or r.text.strip() == "Fails.":
                raise TorrentError(f"qBittorrent refused the login ({r.status_code} {r.text.strip()[:40]}). "
                                   "The check's secret is user:password.")
            info = (await c.get(f"{url}/api/v2/transfer/info")).json()
            prefs = (await c.get(f"{url}/api/v2/app/preferences")).json()
    except (httpx.HTTPError, ValueError) as exc:
        raise TorrentError(f"Couldn't reach qBittorrent at {url}: {exc or type(exc).__name__}") from exc
    summary, issues = assess(info, prefs, iface)
    return True, summary, None, issues


def read(url: str, secret: str) -> dict:
    """transfer/info, blocking (the doctor's re-read after a restart)."""
    with httpx.Client(timeout=15) as c:
        _login(c, url, secret)
        return c.get(f"{url}/api/v2/transfer/info").json()


def bind(url: str, secret: str, iface: str) -> str:
    """Set qBittorrent's network interface. Takes effect at once, no restart."""
    with httpx.Client(timeout=15) as c:
        _login(c, url, secret)
        r = c.post(f"{url}/api/v2/app/setPreferences",
                   data={"json": '{"current_network_interface": "%s", "current_interface_address": ""}' % iface})
        got = c.get(f"{url}/api/v2/app/preferences").json().get("current_network_interface")
    return f"qBittorrent bound to {iface}" if r.status_code < 400 and got == iface else f"couldn't bind qBittorrent ({r.status_code})"


if __name__ == "__main__":  # ponytail: self-check
    ok = {"dht_nodes": 40, "connection_status": "firewalled"}
    bound = {"dht": True, "current_network_interface": "tun0"}
    assert assess(ok, bound, "tun0") == ("40 DHT nodes, firewalled, bound to tun0", [])
    summary, issues = assess({"dht_nodes": 0, "connection_status": "firewalled"}, {"dht": True, "current_network_interface": ""}, "tun0")
    assert [i["key"] for i in issues] == ["peers", "iface"] and issues[0]["severity"] == "high", issues
    assert summary == "0 DHT nodes, firewalled, not bound to an interface"
    assert assess({"dht_nodes": 0}, {"dht": False, "current_network_interface": "eth0"}, "") == (
        "0 DHT nodes, ?, bound to eth0", [])  # DHT off, no interface wanted: nothing to say
    print("ok")
