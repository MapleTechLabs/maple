/** The host's instance-store NVMe (mounted by `ec2UserData`) or a root-volume directory. */
export const WAL_HOST_DIR = "/mnt/wal"

/** Host directory holding the instance facts the gateway would otherwise ask the metadata service for. */
export const HOST_IDENTITY_HOST_DIR = "/etc/maple-ingest"

/** Unprivileged UID/GID the gateway container runs as (`apps/ingest/Dockerfile`). */
export const GATEWAY_UID = 10001

const instanceStoreMountScript = `cat > /usr/local/sbin/maple-wal-mount <<'MOUNT'
#!/bin/bash
set -euo pipefail
mkdir -p ${WAL_HOST_DIR}
if ! findmnt -M ${WAL_HOST_DIR} -t xfs >/dev/null 2>&1; then
	disk=$(ls /dev/disk/by-id/nvme-Amazon_EC2_NVMe_Instance_Storage_* 2>/dev/null | grep -v -- -part | head -n1 || true)
	if [ -z "$disk" ] || [ ! -b "$disk" ]; then
		echo "No EC2 NVMe instance-store device found for ${WAL_HOST_DIR}" >&2
		exit 1
	fi
	if ! blkid -o value -s TYPE "$disk" | grep -qx xfs; then
		mkfs.xfs -f "$disk"
	fi
	mount -t xfs -o noatime "$disk" ${WAL_HOST_DIR}
	findmnt -M ${WAL_HOST_DIR} -t xfs >/dev/null 2>&1
fi
chown ${GATEWAY_UID}:${GATEWAY_UID} ${WAL_HOST_DIR}
if [ -n "$(find ${WAL_HOST_DIR} ! -uid ${GATEWAY_UID} -print -quit)" ]; then
	chown -R ${GATEWAY_UID}:${GATEWAY_UID} ${WAL_HOST_DIR}
fi
MOUNT
chmod 0755 /usr/local/sbin/maple-wal-mount
# RequiredBy ecs.service: if the instance-store NVMe is missing or fails to mount as XFS
# (including after a stop/start that wipes ephemeral NVMe), ecs.service never starts and
# /mnt/wal never silently falls back onto the 30 GB root EBS volume.
cat > /etc/systemd/system/maple-wal-mount.service <<'UNIT'
[Unit]
Description=Mount and verify instance-store XFS volume for Maple WAL
DefaultDependencies=no
After=local-fs.target
Before=docker.service ecs.service
OnFailure=maple-bootstrap-shutdown.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/maple-wal-mount

[Install]
WantedBy=multi-user.target
RequiredBy=ecs.service
UNIT
systemctl daemon-reload
systemctl enable --now maple-wal-mount.service`

const rootVolumeWalScript = `mkdir -p ${WAL_HOST_DIR}
chown ${GATEWAY_UID}:${GATEWAY_UID} ${WAL_HOST_DIR}
if [ -n "$(find ${WAL_HOST_DIR} ! -uid ${GATEWAY_UID} -print -quit)" ]; then
	chown -R ${GATEWAY_UID}:${GATEWAY_UID} ${WAL_HOST_DIR}
fi`

/**
 * Boot script for a gateway host (ECS-optimized AL2023). An instance-store host verifies and
 * mounts the NVMe at `WAL_HOST_DIR` via `maple-wal-mount.service` (`RequiredBy=ecs.service`) and
 * only THEN joins the cluster, so a host whose disk did not come up never gets a task. Any failed
 * bootstrap step shuts the host down so the ASG replaces it instead of idling as EC2-healthy.
 *
 * Tasks share the host's network namespace, so the hop limit alone does not keep the gateway
 * off the instance metadata service. A boot-time unit drops metadata traffic from every
 * non-root uid (the ECS agent and SSM run as root) before the host can join the cluster.
 */
export const ec2UserData = (clusterName: string, disk: "instance-store" | "root-volume") => `#!/bin/bash
set -euxo pipefail

on_err() {
	rc=$?
	echo "maple-ingest bootstrap failed at line $1 (exit $rc); shutting down so ASG replaces this host" >&2
	shutdown -h now || poweroff -f || true
	exit "$rc"
}
trap 'on_err $LINENO' ERR

# Instance facts for the gateway's telemetry, read while root still reaches the metadata service.
# Tracing off around the session token so it stays out of the boot log. Each call is capped
# at 2s so a silent metadata service leaves the fields empty instead of stalling boot.
set +x
imds_token=$(curl -sf --connect-timeout 1 --max-time 2 -X PUT -H "X-aws-ec2-metadata-token-ttl-seconds: 60" http://169.254.169.254/latest/api/token) || imds_token=""
imds() { curl -sf --connect-timeout 1 --max-time 2 -H "X-aws-ec2-metadata-token: $imds_token" "http://169.254.169.254/latest/meta-data/$1" || true; }
mkdir -p ${HOST_IDENTITY_HOST_DIR}
cat > ${HOST_IDENTITY_HOST_DIR}/host-identity <<IDENTITY
host.id=$(imds instance-id)
host.type=$(imds instance-type)
host.image.id=$(imds ami-id)
cloud.availability_zone=$(imds placement/availability-zone)
IDENTITY
unset imds_token
set -x
chmod 0644 ${HOST_IDENTITY_HOST_DIR}/host-identity

# OnFailure target for boot-time hardening units: if either maple-imds-block.service or
# maple-wal-mount.service fails on a reboot or stop/start, power the host off so the ASG
# replaces it instead of leaving it idle and EC2-healthy without ecs.service.
cat > /etc/systemd/system/maple-bootstrap-shutdown.service <<'UNIT'
[Unit]
Description=Shut down host when Maple ingest boot invariants fail
DefaultDependencies=no

[Service]
Type=oneshot
ExecStart=/bin/sh -c 'shutdown -h now || poweroff -f'
UNIT

cat > /usr/local/sbin/maple-imds-block <<'BLOCK'
#!/bin/bash
set -euo pipefail
for cmd in iptables ip6tables; do
	addr=169.254.169.254/32
	[ "$cmd" = ip6tables ] && addr=fd00:ec2::254/128
	"$cmd" -w -C OUTPUT -d "$addr" -m owner ! --uid-owner 0 -j DROP 2>/dev/null \\
		|| "$cmd" -w -I OUTPUT 1 -d "$addr" -m owner ! --uid-owner 0 -j DROP
done
BLOCK
chmod 0755 /usr/local/sbin/maple-imds-block
# RequiredBy ecs.service: if the rule cannot be installed on a reboot, no task starts.
cat > /etc/systemd/system/maple-imds-block.service <<'UNIT'
[Unit]
Description=Keep non-root processes off the instance metadata service
DefaultDependencies=no
After=local-fs.target network-pre.target
Before=network.target docker.service ecs.service
OnFailure=maple-bootstrap-shutdown.service

[Service]
Type=oneshot
RemainAfterExit=yes
ExecStart=/usr/local/sbin/maple-imds-block

[Install]
WantedBy=multi-user.target
RequiredBy=ecs.service
UNIT
systemctl daemon-reload
systemctl enable --now maple-imds-block.service

${disk === "instance-store" ? instanceStoreMountScript : rootVolumeWalScript}

cat >> /etc/ecs/ecs.config <<'CONFIG'
ECS_CLUSTER=${clusterName}
ECS_ENABLE_TASK_IAM_ROLE_NETWORK_HOST=true
ECS_CONTAINER_STOP_TIMEOUT=120s
CONFIG
`
