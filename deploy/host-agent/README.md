# Maple Host Agent

One-line installers and a production-hardened OpenTelemetry Collector Contrib config for standalone Linux, macOS, and Windows hosts (VMs, bare metal, and workstations).

## What it collects

- **CPU & load**: `system.cpu.utilization`, `system.cpu.time`, `system.cpu.load_average.{1m,5m,15m}`
- **Memory & swap/paging**: `system.memory.utilization`, `system.memory.usage`, `system.paging.*`
- **Disk & filesystems**: `system.disk.*`, `system.filesystem.utilization`, `system.filesystem.usage` (excluding `tmpfs`, `overlay`, `squashfs`, `/proc`, `/sys`, `/dev`, `/run`, container runtime dirs)
- **Network**: `system.network.*` (excluding loopback and container virtual interfaces `veth*`, `docker*`, `br-*`)
- **Processes**: `system.processes.count`, `system.processes.created`
- **Host & cloud metadata**: `resourcedetection` (`env`, `ec2`, `gcp`, `azure`, `system`) populates `host.name`, `os.type`, `host.arch`, `cloud.provider`, `cloud.region`, and `host.id`

All configs include `memory_limiter` (`256 MiB` limit / `64 MiB` spike), `batch`, and `otlphttp/maple` with `retry_on_failure` and `sending_queue`.

## Install

### Linux (`systemd`)

```bash
curl -fsSL https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/host-agent/install.sh \
  | sudo MAPLE_INGEST_KEY=YOUR_MAPLE_INGEST_KEY sh
```

- Installs `otelcol-contrib` to `/usr/local/bin/otelcol-contrib` (SHA-256 verified against upstream `checksums.txt`)
- Writes `/etc/maple-agent/config.yaml` and a `chmod 600` `/etc/maple-agent/agent.env`
- Validates the config and starts `maple-agent.service` (`MemoryMax=512M`)

### macOS (`launchd`)

```bash
curl -fsSL https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/host-agent/install.sh \
  | MAPLE_INGEST_KEY=YOUR_MAPLE_INGEST_KEY sh
```

- Installs `otelcol-contrib` to `~/.local/bin/otelcol-contrib`
- Writes `~/.config/maple-agent/config.yaml` and a `chmod 600` `~/.config/maple-agent/agent.env`
- Registers and starts the `dev.maple.agent` user LaunchAgent

### Windows (PowerShell as Administrator)

```powershell
$env:MAPLE_INGEST_KEY = "YOUR_MAPLE_INGEST_KEY"
irm https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/host-agent/install.ps1 | iex
```

- Installs `otelcol-contrib.exe` to `C:\Program Files\MapleAgent\`
- Writes `C:\ProgramData\MapleAgent\config.yaml` (ACL restricted to `SYSTEM` and `Administrators`)
- Registers and starts the `maple-agent` Windows Service with service-scoped environment variables

### Self-hosted endpoint or custom environment

Set `MAPLE_ENDPOINT` (defaults to `https://ingest.maple.dev`) and/or `MAPLE_ENVIRONMENT` (defaults to `production`) alongside `MAPLE_INGEST_KEY`.

### Manual / Raw YAML

If you already manage `otelcol-contrib` via Ansible, Packer, or Nix, use [`collector-config.yaml`](./collector-config.yaml) directly:

```bash
MAPLE_INGEST_KEY=YOUR_MAPLE_INGEST_KEY otelcol-contrib --config deploy/host-agent/collector-config.yaml
```

## Uninstall

```bash
# Linux
curl -fsSL https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/host-agent/install.sh \
  | sudo sh -s -- --uninstall

# macOS
curl -fsSL https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/host-agent/install.sh \
  | sh -s -- --uninstall
```

```powershell
# Windows (PowerShell as Administrator)
$env:MAPLE_UNINSTALL = "1"
irm https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/host-agent/install.ps1 | iex
```
