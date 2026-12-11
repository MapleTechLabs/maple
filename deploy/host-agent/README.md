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

## Telemetry from apps on the host

The agent also accepts OTLP from apps on the same host and forwards their traces, metrics and logs to Maple, so an app needs no ingest key of its own:

```bash
export OTEL_EXPORTER_OTLP_ENDPOINT="http://127.0.0.1:4318"
export OTEL_EXPORTER_OTLP_PROTOCOL="http/protobuf"
```

gRPC is on `127.0.0.1:4317`. OTLP has no authentication, so both ports listen on loopback only. To accept OTLP from other machines, set `MAPLE_OTLP_BIND` to the address to listen on (`0.0.0.0` for every interface), and only behind a firewall: anyone who can reach the port can send data as your organization.

The agent adds its own `host.name` to app telemetry that carries none. It does not set an environment on app telemetry: `MAPLE_ENVIRONMENT` applies to the host's own metrics and logs, and each app names its environment itself (`OTEL_RESOURCE_ATTRIBUTES=deployment.environment.name=...`).

If another process already listens on `4317` or `4318`, the Collector cannot start. The installer checks both ports first and, when one is in use, installs without the OTLP receiver and says so, so host metrics keep flowing. `MAPLE_OTLP=off` installs without it from the start, and `MAPLE_OTLP=on` skips the check.

To stop listening later, delete the `traces/apps`, `metrics/apps` and `logs/apps` pipelines from the config and restart the agent.

## Optional: host logs and process metrics

Both are in the config but off, because they add ingest volume. Each is one commented pipeline at the end of the config file. Uncomment its four lines and restart the agent (`sudo systemctl restart maple-agent` on Linux).

| Part | Pipeline | What it sends |
| ---- | -------- | ------------- |
| Host logs | `logs/host` | New lines from `/var/log/syslog`, `/var/log/messages` and `/var/log/system.log` (macOS). On a systemd host with no syslog file, use the `journald` receiver as the comment in the config describes. On Windows, new records from the Application and System event log channels. |
| Process metrics | `metrics/process` | `process.cpu.time`, `process.memory.usage`, `process.memory.virtual` and `process.disk.io` for every running process, once a minute. |

Re-running the installer writes a fresh config, so uncomment the pipelines again after an upgrade.

## Install

### Linux (`systemd`)

```bash
curl -fsSL https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/host-agent/install.sh \
  | sudo MAPLE_INGEST_KEY=YOUR_MAPLE_INGEST_KEY sh
```

- Installs `otelcol-contrib` to `/usr/local/bin/otelcol-contrib` (SHA-256 verified against the upstream release checksums)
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

Set `MAPLE_ENDPOINT` (defaults to `https://ingest.maple.dev`) and/or `MAPLE_ENVIRONMENT` (defaults to `production`) alongside `MAPLE_INGEST_KEY`. `MAPLE_OTLP_BIND` (defaults to `127.0.0.1`) is the address the OTLP receiver listens on.

### Manual / Raw YAML

If you already manage `otelcol-contrib` via Ansible, Packer, or Nix, use [`collector-config.yaml`](./collector-config.yaml) directly:

```bash
MAPLE_INGEST_KEY=YOUR_MAPLE_INGEST_KEY otelcol-contrib --config deploy/host-agent/collector-config.yaml
```

## Changing the config

`install.sh` writes a copy of [`collector-config.yaml`](./collector-config.yaml), embedded in the script word for word. `install.ps1` embeds a Windows variant with no load scraper, and the Windows event log in place of log files. Change all three together.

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
