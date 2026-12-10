#!/bin/sh
set -eu

# Maple Host Agent installer (Linux systemd + macOS launchd).
#
# Installs OpenTelemetry Collector Contrib, writes a production-hardened host
# metrics config (memory_limiter, cloud metadata detection, tmpfs/loopback
# exclusions, retry/queue buffering), stores MAPLE_INGEST_KEY in a chmod 600
# env file, and registers a background service.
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
ACTION="install"

usage() {
  cat <<'USAGE'
Install or uninstall the Maple Host Agent (otelcol-contrib).

Environment variables:
  MAPLE_INGEST_KEY   Required on install. Maple ingest key.
  MAPLE_ENDPOINT     Optional. Ingest endpoint (default: https://ingest.maple.dev).
  MAPLE_ENVIRONMENT  Optional. Deployment environment (default: production).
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

verify_checksum() {
  archive="$1"
  checksums="$2"
  filename="$(basename "$archive")"
  expected="$(grep "  ${filename}\$" "$checksums" | awk '{print $1}' || true)"
  if [ -z "$expected" ]; then
    echo "Warning: checksum entry for $filename not found; skipping verification." >&2
    return 0
  fi

  if command -v sha256sum >/dev/null 2>&1; then
    actual="$(sha256sum "$archive" | awk '{print $1}')"
  elif command -v shasum >/dev/null 2>&1; then
    actual="$(shasum -a 256 "$archive" | awk '{print $1}')"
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
extensions:
  health_check:
    endpoint: 127.0.0.1:13133

receivers:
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
    metrics:
      receivers: [hostmetrics]
      processors: [memory_limiter, resourcedetection, resource/env, batch]
      exporters: [otlphttp/maple]
EOF
}

write_env_file() {
  target="$1"
  umask 077
  cat > "$target" <<EOF
MAPLE_INGEST_KEY=${MAPLE_INGEST_KEY}
MAPLE_ENDPOINT=${MAPLE_ENDPOINT}
MAPLE_ENVIRONMENT=${MAPLE_ENVIRONMENT}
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
  curl -fsSL "${base_url}/checksums.txt" -o "${tmpdir}/checksums.txt"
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

  mkdir -p "$cfg_dir"
  write_collector_config "$cfg_path"
  chmod 644 "$cfg_path"
  write_env_file "$env_path"

  # Validate rendered config before starting the service.
  MAPLE_INGEST_KEY="$MAPLE_INGEST_KEY" \
  MAPLE_ENDPOINT="$MAPLE_ENDPOINT" \
  MAPLE_ENVIRONMENT="$MAPLE_ENVIRONMENT" \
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

  mkdir -p "$cfg_dir" "$log_dir" "$plist_dir" "$bin_dir"
  write_collector_config "$cfg_path"
  chmod 644 "$cfg_path"
  write_env_file "$env_path"

  MAPLE_INGEST_KEY="$MAPLE_INGEST_KEY" \
  MAPLE_ENDPOINT="$MAPLE_ENDPOINT" \
  MAPLE_ENVIRONMENT="$MAPLE_ENVIRONMENT" \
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

  uid="$(id -u)"
  launchctl bootout "gui/${uid}/dev.maple.agent" >/dev/null 2>&1 || true
  if ! launchctl bootstrap "gui/${uid}" "$plist_path" >/dev/null 2>&1; then
    launchctl unload "$plist_path" >/dev/null 2>&1 || true
    launchctl load -w "$plist_path"
  fi

  check_health
  echo ""
  echo "Installed Maple Host Agent (launchd):"
  echo "  Config: ${cfg_path}"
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
