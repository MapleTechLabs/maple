#!/bin/sh
set -eu

# Maple Host Agent installer (Linux systemd + macOS launchd).
#
# Installs OpenTelemetry Collector Contrib, writes a production-hardened host
# config (host metrics, OTLP on loopback for local apps, memory_limiter, cloud
# metadata detection, tmpfs/loopback exclusions, retry/queue buffering), stores
# MAPLE_INGEST_KEY in a chmod 600 env file, and registers a background service.
# Host logs and process metrics are off: uncomment their pipelines in the config.
#
# Usage:
#   Linux:
#     curl -fsSL https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/host-agent/install.sh \
#       | sudo MAPLE_INGEST_KEY=YOUR_KEY sh
#
#   macOS:
#     curl -fsSL https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/host-agent/install.sh \
#       | MAPLE_INGEST_KEY=YOUR_KEY sh
#
#   Uninstall:
#     curl -fsSL https://raw.githubusercontent.com/MapleTechLabs/maple/main/deploy/host-agent/install.sh \
#       | sudo sh -s -- --uninstall

OTELCOL_VERSION="${OTELCOL_VERSION:-0.141.0}"
MAPLE_ENDPOINT="${MAPLE_ENDPOINT:-https://ingest.maple.dev}"
MAPLE_ENVIRONMENT="${MAPLE_ENVIRONMENT:-production}"
MAPLE_INGEST_KEY="${MAPLE_INGEST_KEY:-}"
MAPLE_OTLP_BIND="${MAPLE_OTLP_BIND:-127.0.0.1}"
MAPLE_OTLP="${MAPLE_OTLP:-auto}"
ACTION="install"

usage() {
  cat <<'USAGE'
Install or uninstall the Maple Host Agent (otelcol-contrib).

Environment variables:
  MAPLE_INGEST_KEY   Required on install. Maple ingest key.
  MAPLE_ENDPOINT     Optional. Ingest endpoint (default: https://ingest.maple.dev).
  MAPLE_ENVIRONMENT  Optional. Deployment environment (default: production).
  MAPLE_OTLP_BIND    Optional. Address the OTLP receiver listens on (default: 127.0.0.1).
  MAPLE_OTLP         Optional. on, off or auto (default: auto). auto turns the OTLP
                     receiver off when port 4317 or 4318 is already in use.
  OTELCOL_VERSION    Optional. otelcol-contrib release (default: 0.141.0).

Flags:
  --uninstall        Stop and remove the Maple Host Agent service and config.
  -h, --help         Show this help message.
USAGE
}

for arg in "$@"; do
  case "$arg" in
    --uninstall) ACTION="uninstall" ;;
    -h|--help) usage; exit 0 ;;
    *) echo "Unknown argument: $arg" >&2; usage; exit 1 ;;
  esac
done

need() {
  if ! command -v "$1" >/dev/null 2>&1; then
    echo "Missing required command: $1" >&2
    exit 1
  fi
}

detect_os() {
  case "$(uname -s)" in
    Linux)  echo "linux" ;;
    Darwin) echo "darwin" ;;
    *) echo "Unsupported OS: $(uname -s). Use install.ps1 on Windows." >&2; exit 1 ;;
  esac
}

detect_arch() {
  case "$(uname -m)" in
    x86_64|amd64)   echo "amd64" ;;
    aarch64|arm64)  echo "arm64" ;;
    *) echo "Unsupported architecture: $(uname -m)" >&2; exit 1 ;;
  esac
}

# POSIX sh has no locals: these names must differ from download_binary's.
verify_checksum() {
  sum_target="$1"
  sum_list="$2"
  filename="$(basename "$sum_target")"
  expected="$(grep "  ${filename}\$" "$sum_list" | awk '{print $1}' || true)"
  if [ -z "$expected" ]; then
    echo "Warning: checksum entry for $filename not found; skipping verification." >&2
    return 0
  fi

  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$sum_target" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$sum_target" | awk '{print $1}')"
  else
    echo "Warning: neither sha256sum nor shasum found; skipping checksum verification." >&2
    return 0
  fi

  if [ "$actual" != "$expected" ]; then
    echo "Checksum mismatch for $filename!" >&2
    echo "  expected: $expected" >&2
    echo "  actual:   $actual" >&2
    exit 1
  fi
}

write_collector_config() {
  target="$1"
  cat > "$target" <<'EOF'
# Maple Host Agent: OpenTelemetry Collector Contrib config
#
# Four parts. Each has its own receiver and pipelines, so one can be turned on
# or removed without touching the others:
#   1. Host metrics (on): CPU, load, memory, paging, disk, filesystem, network.
#   2. Local apps (on): OTLP on loopback for apps on this host.
#   3. Host logs (off): system log files or the systemd journal.
#   4. Process metrics (off): CPU, memory and disk I/O per process.
# Parts 3 and 4 add ingest volume. Turn one on by uncommenting its pipeline
# at the end of this file.
#
# Env contract:
#   MAPLE_INGEST_KEY  (required)
#   MAPLE_ENDPOINT    (optional, default https://ingest.maple.dev)
#   MAPLE_ENVIRONMENT (optional, default production) for host telemetry
#   MAPLE_OTLP_BIND   (optional, default 127.0.0.1) address OTLP listens on

extensions:
  health_check:
    endpoint: 127.0.0.1:13133

receivers:
  # Part 2. Apps on this host send OTLP here. OTLP has no auth, so it listens on
  # loopback only. Set MAPLE_OTLP_BIND to another address only behind a firewall.
  otlp:
    protocols:
      grpc:
        endpoint: ${env:MAPLE_OTLP_BIND:-127.0.0.1}:4317
      http:
        endpoint: ${env:MAPLE_OTLP_BIND:-127.0.0.1}:4318

  # Part 3. System log files. Not started until the logs/host pipeline is on.
  filelog/host:
    include:
      - /var/log/syslog
      - /var/log/messages
      - /var/log/system.log
    start_at: end
    include_file_path: true

  # Part 4. One set of series per running process, so it scrapes less often.
  # Not started until the metrics/process pipeline is on.
  hostmetrics/process:
    collection_interval: 60s
    scrapers:
      process:
        mute_process_all_errors: true

  # Part 1.
  hostmetrics:
    collection_interval: 30s
    scrapers:
      cpu:
        metrics:
          system.cpu.utilization:
            enabled: true
      load: {}
      memory:
        metrics:
          system.memory.utilization:
            enabled: true
      paging: {}
      disk:
        exclude:
          devices:
            - "^loop\\d+$"
            - "^ram\\d+$"
            - "^dm-\\d+$"
          match_type: regexp
      filesystem:
        metrics:
          system.filesystem.utilization:
            enabled: true
        exclude_fs_types:
          fs_types:
            - tmpfs
            - devtmpfs
            - squashfs
            - overlay
            - proc
            - sysfs
            - cgroup
            - cgroup2
            - nsfs
          match_type: strict
        exclude_mount_points:
          mount_points:
            - "/proc.*"
            - "/sys.*"
            - "/dev.*"
            - "/run.*"
            - "/var/lib/docker/.*"
            - "/var/lib/containerd/.*"
            - "/snap/.*"
          match_type: regexp
      network:
        exclude:
          interfaces:
            - "^lo$"
            - "^lo0$"
            - "^veth.*"
            - "^docker.*"
            - "^br-.*"
          match_type: regexp
      processes: {}

processors:
  memory_limiter:
    check_interval: 1s
    limit_mib: 256
    spike_limit_mib: 64

  resourcedetection:
    detectors: [env, ec2, gcp, azure, system]
    timeout: 5s
    override: false

  resource/env:
    attributes:
      - key: deployment.environment.name
        value: ${env:MAPLE_ENVIRONMENT:-production}
        action: insert
      - key: deployment.environment
        value: ${env:MAPLE_ENVIRONMENT:-production}
        action: insert

  batch:
    timeout: 10s
    send_batch_size: 2048

exporters:
  otlphttp/maple:
    endpoint: ${env:MAPLE_ENDPOINT:-https://ingest.maple.dev}
    compression: gzip
    headers:
      x-maple-ingest-key: ${env:MAPLE_INGEST_KEY}
    retry_on_failure:
      enabled: true
      initial_interval: 1s
      max_interval: 30s
      max_elapsed_time: 300s
    sending_queue:
      enabled: true
      num_consumers: 4
      queue_size: 5000

service:
  extensions: [health_check]
  pipelines:
    # Part 1: host metrics.
    metrics:
      receivers: [hostmetrics]
      processors: [memory_limiter, resourcedetection, resource/env, batch]
      exporters: [otlphttp/maple]

    # Part 2: local apps. Remove these three pipelines to close 4317 and 4318.
    # No resource/env here: an app names its own environment.
    traces/apps:
      receivers: [otlp]
      processors: [memory_limiter, resourcedetection, batch]
      exporters: [otlphttp/maple]
    metrics/apps:
      receivers: [otlp]
      processors: [memory_limiter, resourcedetection, batch]
      exporters: [otlphttp/maple]
    logs/apps:
      receivers: [otlp]
      processors: [memory_limiter, resourcedetection, batch]
      exporters: [otlphttp/maple]

    # Part 3: host logs. Uncomment the four lines to turn on. On a systemd host
    # with no syslog file, use receivers: [journald] and define `journald: {}`
    # under receivers (Linux only, needs journalctl on the PATH).
    # logs/host:
    #   receivers: [filelog/host]
    #   processors: [memory_limiter, resourcedetection, resource/env, batch]
    #   exporters: [otlphttp/maple]

    # Part 4: process metrics. Uncomment the four lines to turn on.
    # metrics/process:
    #   receivers: [hostmetrics/process]
    #   processors: [memory_limiter, resourcedetection, resource/env, batch]
    #   exporters: [otlphttp/maple]
EOF
  if [ "$MAPLE_OTLP" = "off" ]; then
    # Drop the Part 2 pipelines. A receiver in no pipeline is not started.
    awk '/^    # Part 2: local apps/ { skip = 1 } /^    # Part 3: host logs/ { skip = 0 } !skip' \
      "$target" > "${target}.tmp"
    mv "${target}.tmp" "$target"
  fi
}

# True when something accepts connections on the port. curl exits 7 when not.
port_in_use() {
  curl -s -o /dev/null --connect-timeout 2 --max-time 3 "http://${MAPLE_OTLP_BIND}:$1/" 2>/dev/null
  [ "$?" -ne 7 ]
}

# A busy OTLP port would stop the whole agent, host metrics included. Call
# this after the old agent is stopped, so its own listener does not count.
resolve_otlp() {
  case "$MAPLE_OTLP" in
    on|off) return 0 ;;
    auto) ;;
    *) echo "MAPLE_OTLP must be on, off or auto." >&2; exit 1 ;;
  esac
  MAPLE_OTLP="on"
  for port in 4317 4318; do
    if port_in_use "$port"; then
      echo "Port ${port} on ${MAPLE_OTLP_BIND} is in use: installing without the OTLP receiver." >&2
      echo "Free the port and rerun to turn it on, or set MAPLE_OTLP=on to skip this check." >&2
      MAPLE_OTLP="off"
      return 0
    fi
  done
}

otlp_summary() {
  if [ "$MAPLE_OTLP" = "off" ]; then
    echo "  OTLP:   off"
  else
    echo "  OTLP:   ${MAPLE_OTLP_BIND}:4317 (gRPC), ${MAPLE_OTLP_BIND}:4318 (HTTP)"
  fi
}

write_env_file() {
  target="$1"
  umask 077
  cat > "$target" <<EOF
MAPLE_INGEST_KEY=${MAPLE_INGEST_KEY}
MAPLE_ENDPOINT=${MAPLE_ENDPOINT}
MAPLE_ENVIRONMENT=${MAPLE_ENVIRONMENT}
MAPLE_OTLP_BIND=${MAPLE_OTLP_BIND}
EOF
  chmod 600 "$target"
}

download_binary() {
  os="$1"
  arch="$2"
  dest="$3"
  archive="otelcol-contrib_${OTELCOL_VERSION}_${os}_${arch}.tar.gz"
  base_url="https://github.com/open-telemetry/opentelemetry-collector-releases/releases/download/v${OTELCOL_VERSION}"

  tmpdir="$(mktemp -d)"
  trap 'rm -rf "$tmpdir"' EXIT

  echo "Downloading otelcol-contrib v${OTELCOL_VERSION} (${os}/${arch})..."
  curl -fsSL "${base_url}/${archive}" -o "${tmpdir}/${archive}"
  curl -fsSL "${base_url}/opentelemetry-collector-releases_otelcol-contrib_checksums.txt" \
    -o "${tmpdir}/checksums.txt"
  verify_checksum "${tmpdir}/${archive}" "${tmpdir}/checksums.txt"

  tar -xzf "${tmpdir}/${archive}" -C "$tmpdir" otelcol-contrib
  mkdir -p "$(dirname "$dest")"
  mv "${tmpdir}/otelcol-contrib" "$dest"
  chmod 755 "$dest"
}

check_health() {
  i=0
  while [ "$i" -lt 10 ]; do
    if curl -fsS http://127.0.0.1:13133/ >/dev/null 2>&1; then
      echo "Maple Host Agent is healthy (http://127.0.0.1:13133/)."
      return 0
    fi
    i=$((i + 1))
    sleep 1
  done
  echo "Warning: agent started, but health endpoint http://127.0.0.1:13133/ did not respond within 10s." >&2
}

uninstall_linux() {
  if [ "$(id -u)" -ne 0 ]; then
    echo "Run Linux uninstall with sudo/root." >&2
    exit 1
  fi
  if command -v systemctl >/dev/null 2>&1; then
    systemctl disable --now maple-agent >/dev/null 2>&1 || true
    rm -f /etc/systemd/system/maple-agent.service
    systemctl daemon-reload >/dev/null 2>&1 || true
  fi
  rm -rf /etc/maple-agent
  rm -f /usr/local/bin/otelcol-contrib
  echo "Maple Host Agent uninstalled."
}

uninstall_macos() {
  plist="${HOME}/Library/LaunchAgents/dev.maple.agent.plist"
  if command -v launchctl >/dev/null 2>&1; then
    launchctl bootout "gui/$(id -u)/dev.maple.agent" >/dev/null 2>&1 || \
      launchctl unload "$plist" >/dev/null 2>&1 || true
  fi
  rm -f "$plist"
  rm -f "${HOME}/.local/bin/maple-agent-run" "${HOME}/.local/bin/otelcol-contrib"
  rm -rf "${HOME}/.config/maple-agent"
  echo "Maple Host Agent uninstalled."
}

install_linux() {
  if [ "$(id -u)" -ne 0 ]; then
    echo "Linux installation requires root (run with sudo)." >&2
    exit 1
  fi
  need systemctl

  bin_path="/usr/local/bin/otelcol-contrib"
  cfg_dir="/etc/maple-agent"
  cfg_path="${cfg_dir}/config.yaml"
  env_path="${cfg_dir}/agent.env"
  unit_path="/etc/systemd/system/maple-agent.service"

  download_binary "linux" "$1" "$bin_path"

  systemctl stop maple-agent >/dev/null 2>&1 || true
  resolve_otlp

  mkdir -p "$cfg_dir"
  write_collector_config "$cfg_path"
  chmod 644 "$cfg_path"
  write_env_file "$env_path"

  # Validate rendered config before starting the service.
  MAPLE_INGEST_KEY="$MAPLE_INGEST_KEY" \
  MAPLE_ENDPOINT="$MAPLE_ENDPOINT" \
  MAPLE_ENVIRONMENT="$MAPLE_ENVIRONMENT" \
  MAPLE_OTLP_BIND="$MAPLE_OTLP_BIND" \
    "$bin_path" validate --config="$cfg_path" >/dev/null

  cat > "$unit_path" <<EOF
[Unit]
Description=Maple Host Agent (OpenTelemetry Collector Contrib)
After=network-online.target
Wants=network-online.target

[Service]
Type=simple
EnvironmentFile=${env_path}
ExecStart=${bin_path} --config=${cfg_path}
Restart=on-failure
RestartSec=5s
MemoryMax=512M
LimitNOFILE=65536

[Install]
WantedBy=multi-user.target
EOF

  systemctl daemon-reload
  systemctl enable --now maple-agent
  systemctl restart maple-agent

  check_health
  echo ""
  echo "Installed Maple Host Agent (systemd):"
  echo "  Config: ${cfg_path}"
  otlp_summary
  echo "  Logs:   journalctl -u maple-agent -f"
  echo "  Status: systemctl status maple-agent"
}

install_macos() {
  need launchctl

  bin_dir="${HOME}/.local/bin"
  bin_path="${bin_dir}/otelcol-contrib"
  run_path="${bin_dir}/maple-agent-run"
  cfg_dir="${HOME}/.config/maple-agent"
  cfg_path="${cfg_dir}/config.yaml"
  env_path="${cfg_dir}/agent.env"
  log_dir="${HOME}/Library/Logs/maple-agent"
  plist_dir="${HOME}/Library/LaunchAgents"
  plist_path="${plist_dir}/dev.maple.agent.plist"

  download_binary "darwin" "$1" "$bin_path"

  uid="$(id -u)"
  launchctl bootout "gui/${uid}/dev.maple.agent" >/dev/null 2>&1 || true
  resolve_otlp

  mkdir -p "$cfg_dir" "$log_dir" "$plist_dir" "$bin_dir"
  write_collector_config "$cfg_path"
  chmod 644 "$cfg_path"
  write_env_file "$env_path"

  MAPLE_INGEST_KEY="$MAPLE_INGEST_KEY" \
  MAPLE_ENDPOINT="$MAPLE_ENDPOINT" \
  MAPLE_ENVIRONMENT="$MAPLE_ENVIRONMENT" \
  MAPLE_OTLP_BIND="$MAPLE_OTLP_BIND" \
    "$bin_path" validate --config="$cfg_path" >/dev/null

  cat > "$run_path" <<EOF
#!/bin/sh
set -eu
set -a
. "${env_path}"
set +a
exec "${bin_path}" --config="${cfg_path}"
EOF
  chmod 755 "$run_path"

  cat > "$plist_path" <<EOF
<?xml version="1.0" encoding="UTF-8"?>
<!DOCTYPE plist PUBLIC "-//Apple//DTD PLIST 1.0//EN" "http://www.apple.com/DTDs/PropertyList-1.0.dtd">
<plist version="1.0">
<dict>
  <key>Label</key>
  <string>dev.maple.agent</string>
  <key>ProgramArguments</key>
  <array>
    <string>${run_path}</string>
  </array>
  <key>RunAtLoad</key>
  <true/>
  <key>KeepAlive</key>
  <true/>
  <key>StandardOutPath</key>
  <string>${log_dir}/stdout.log</string>
  <key>StandardErrorPath</key>
  <string>${log_dir}/stderr.log</string>
</dict>
</plist>
EOF

  if ! launchctl bootstrap "gui/${uid}" "$plist_path" >/dev/null 2>&1; then
    launchctl unload "$plist_path" >/dev/null 2>&1 || true
    launchctl load -w "$plist_path"
  fi

  check_health
  echo ""
  echo "Installed Maple Host Agent (launchd):"
  echo "  Config: ${cfg_path}"
  otlp_summary
  echo "  Logs:   ${log_dir}/stderr.log"
}

OS="$(detect_os)"

if [ "$ACTION" = "uninstall" ]; then
  if [ "$OS" = "linux" ]; then
    uninstall_linux
  else
    uninstall_macos
  fi
  exit 0
fi

need curl
need tar

if [ -z "$MAPLE_INGEST_KEY" ]; then
  echo "MAPLE_INGEST_KEY is required." >&2
  usage
  exit 1
fi

ARCH="$(detect_arch)"
if [ "$OS" = "linux" ]; then
  install_linux "$ARCH"
else
  install_macos "$ARCH"
fi
