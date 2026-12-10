import { String as Str } from "effect"
import { expect, test } from "vitest"
import { ec2UserData, GATEWAY_UID, WAL_HOST_DIR } from "../../apps/ingest/alchemy/ec2-user-data.ts"

test("instance-store user data verifies XFS mount via systemd without fstab nofail fallback", () => {
	const script = ec2UserData("maple-ingest", "instance-store")

	expect(script).toContain("trap 'on_err $LINENO' ERR")
	expect(script).toContain("shutdown -h now")
	expect(script).toContain("maple-bootstrap-shutdown.service")
	expect(Str.split("OnFailure=maple-bootstrap-shutdown.service")(script)).toHaveLength(3)
	expect(script).toContain("maple-imds-block.service")
	expect(script).toContain("maple-wal-mount.service")
	expect(script).toContain("Before=docker.service ecs.service")
	expect(script).toContain("RequiredBy=ecs.service")
	expect(script).toContain(`findmnt -M ${WAL_HOST_DIR} -t xfs`)
	expect(script).toContain(`chown ${GATEWAY_UID}:${GATEWAY_UID} ${WAL_HOST_DIR}`)
	expect(script).toContain("ECS_CLUSTER=maple-ingest")
	expect(script).toContain("ECS_ENABLE_TASK_IAM_ROLE_NETWORK_HOST=true")
	expect(script).not.toContain("nofail")
	expect(script).not.toContain("/etc/fstab")
})

test("root-volume user data skips NVMe formatting while preparing uid 10001 WAL ownership", () => {
	const script = ec2UserData("maple-ingest-pr-42", "root-volume")

	expect(script).toContain("trap 'on_err $LINENO' ERR")
	expect(script).toContain("maple-bootstrap-shutdown.service")
	expect(Str.split("OnFailure=maple-bootstrap-shutdown.service")(script)).toHaveLength(2)
	expect(script).toContain("maple-imds-block.service")
	expect(script).toContain(`chown ${GATEWAY_UID}:${GATEWAY_UID} ${WAL_HOST_DIR}`)
	expect(script).toContain("ECS_CLUSTER=maple-ingest-pr-42")
	expect(script).not.toContain("maple-wal-mount.service")
	expect(script).not.toContain("mkfs.xfs")
	expect(script).not.toContain("nofail")
})
