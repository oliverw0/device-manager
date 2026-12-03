from typing import List, Optional

from pydantic import BaseModel


class DiskInfo(BaseModel):
    mount: str                   # "C:\\" or "/mnt/data"
    label: Optional[str] = None  # Windows volume label
    fstype: Optional[str] = None
    percent: float
    used_bytes: Optional[int] = None
    total_bytes: Optional[int] = None


class SystemInfo(BaseModel):
    hostname: str
    cpu_percent: float
    cpu_cores: Optional[int] = None
    mem_percent: float
    mem_used_bytes: Optional[int] = None
    mem_total_bytes: Optional[int] = None
    disk_percent: float
    disk_used_bytes: Optional[int] = None
    disk_total_bytes: Optional[int] = None
    kernel: Optional[str] = None          # Linux kernel release, e.g. "6.17.9+deb13-asahi"
    hardware_model: Optional[str] = None  # e.g. "Apple MacBook Air (M1, 2020)"
    disks: list[DiskInfo] = []   # every drive; disk_* above stays the system drive (alerts, history)
    uptime_seconds: float
    local_ip: Optional[str] = None
    os: Optional[str] = None  # "linux" | "windows"; absent from older clients (= linux)
    os_version: Optional[str] = None  # e.g. "Ubuntu 24.04.1 LTS", "Windows Server 2022 Standard (21H2)"


class TailscaleInfo(BaseModel):
    connected: bool = False
    backend_state: Optional[str] = None
    ips: List[str] = []
    dns_name: Optional[str] = None  # MagicDNS name, e.g. plex-server.tailnet-name.ts.net
    tailnet: Optional[str] = None
    exit_node: Optional[str] = None


class SshAuthInfo(BaseModel):
    recent_accepted_count: int = 0
    recent_failed_count: int = 0
    last_accepted_user: Optional[str] = None
    last_accepted_ip: Optional[str] = None
    last_accepted_at: Optional[str] = None
    last_failed_ip: Optional[str] = None
    last_failed_at: Optional[str] = None


class DockerContainerInfo(BaseModel):
    name: str
    image: str
    status: str
    started_at: Optional[str] = None
    stack: Optional[str] = None  # docker compose project name
    cpu_percent: Optional[float] = None
    mem_percent: Optional[float] = None
    health: Optional[str] = None         # Docker healthcheck: healthy | unhealthy | starting; None = no healthcheck
    restart_count: Optional[int] = None  # restarts by the restart policy since created (loops show here)
    ports: List[int] = []                # published host ports
    exit_code: Optional[int] = None      # when not running: 0/130/137/143 = stopped on purpose, else crashed
    oom_killed: Optional[bool] = None


class AptInfo(BaseModel):
    # OS package status. Windows clients report Windows Update in this same shape.
    available: bool = False
    last_update_age_seconds: Optional[float] = None  # since `apt update` last ran
    upgradable: Optional[int] = None  # pending upgrades from the local cache
    source: Optional[str] = None  # None/"apt" | "windows_update"
    reboot_required: Optional[bool] = None


class WindowsInfo(BaseModel):
    shell: Optional[str] = None  # "pwsh" | "powershell" - what the terminal opens
    admin_user: Optional[str] = None  # account the host runs updates as (no root on Windows)


class PowerInfo(BaseModel):
    # from the pve-power exporter (client/power/pve_power.py) when power tracking is on
    wall_w: float
    energy_kwh: Optional[float] = None
    dc_load_w: Optional[float] = None
    psu_efficiency: Optional[float] = None
    psu: Optional[str] = None             # Windows: which PSU curve the estimate uses
    cpu_measured: Optional[bool] = None   # Windows: False when the CPU sensor isn't readable
    components: dict = {}
    guests: List[dict] = []  # Proxmox guests' share: {name, type, vmid, cpu_w}


class ClientReport(BaseModel):
    system: SystemInfo
    tailscale: Optional[TailscaleInfo] = None
    ssh_auth: Optional[SshAuthInfo] = None
    docker_containers: List[DockerContainerInfo] = []
    ssh_users: List[str] = []
    apt: Optional[AptInfo] = None
    windows: Optional[WindowsInfo] = None
    power: Optional[PowerInfo] = None
    agent_version: str = "1.0.0"


class DeviceCreate(BaseModel):
    name: str
    notes: str = ""
    report_interval_seconds: int = 60
    offline_after_seconds: int = 150
