import type { MapleDb } from "@maple/db/client"
import * as PG from "@maple-dev/effect-orm/postgres"
import { CliDeviceAuthorizations, DeviceCredentials, McpOAuthAuthorizations } from "@maple/db/tables"
import type { OrgId, UserId } from "@maple/domain/http"
import { Array as Arr, Effect } from "effect"

/** Revoke every active device credential held by `userId` (within `orgId`, or across all orgs when null). */
export const revokeMemberDeviceCredentials = (
	db: MapleDb,
	orgId: OrgId | null,
	userId: UserId,
	now: number,
) =>
	db.run(
		PG.update(DeviceCredentials)
			.set({ revokedAt: now })
			.where(($) => [
				orgId === null ? undefined : $.orgId.eq(orgId),
				$.userId.eq(userId),
				$.revokedAt.isNull(),
			])
			.returning("id"),
	)

/** Delete pending CLI device approvals granted by `userId`. */
export const deleteMemberCliAuthorizations = (db: MapleDb, orgId: OrgId | null, userId: UserId) =>
	db.run(
		PG.deleteFrom(CliDeviceAuthorizations)
			.where(($) => [
				orgId === null ? undefined : $.approvedOrgId.eq(orgId),
				$.approvedUserId.eq(userId),
			])
			.returning("deviceCodeHash"),
	)

/** Delete pending MCP OAuth approvals granted by `userId`. */
export const deleteMemberMcpAuthorizations = (db: MapleDb, orgId: OrgId | null, userId: UserId) =>
	db.run(
		PG.deleteFrom(McpOAuthAuthorizations)
			.where(($) => [
				orgId === null ? undefined : $.approvedOrgId.eq(orgId),
				$.approvedUserId.eq(userId),
			])
			.returning("requestIdHash"),
	)

type DemotionPredicate = (
	roles: ReadonlyArray<string> | null,
	permissions: ReadonlyArray<number> | null,
) => boolean

/** Delete CLI approvals whose pinned grants exceed the member's demoted authority. */
export const deleteDemotedCliAuthorizations = (
	db: MapleDb,
	orgId: OrgId,
	userId: UserId,
	outlivesDemotion: DemotionPredicate,
) =>
	Effect.gen(function* () {
		const approvals = yield* db.run(
			PG.from(CliDeviceAuthorizations)
				.select("deviceCodeHash", "approvedRoles", "approvedPermissions")
				.where(($) => [$.approvedOrgId.eq(orgId), $.approvedUserId.eq(userId)]),
		)
		const [first, ...rest] = Arr.map(
			Arr.filter(approvals, (row) => outlivesDemotion(row.approvedRoles, row.approvedPermissions)),
			(row) => row.deviceCodeHash,
		)
		if (first !== undefined) {
			yield* db.run(
				PG.deleteFrom(CliDeviceAuthorizations).where(($) => [$.deviceCodeHash.in_(first, ...rest)]),
			)
		}
	})

/** Delete MCP OAuth approvals whose pinned grants exceed the member's demoted authority. */
export const deleteDemotedMcpAuthorizations = (
	db: MapleDb,
	orgId: OrgId,
	userId: UserId,
	outlivesDemotion: DemotionPredicate,
) =>
	Effect.gen(function* () {
		const approvals = yield* db.run(
			PG.from(McpOAuthAuthorizations)
				.select("requestIdHash", "approvedRoles", "approvedPermissions")
				.where(($) => [$.approvedOrgId.eq(orgId), $.approvedUserId.eq(userId)]),
		)
		const [first, ...rest] = Arr.map(
			Arr.filter(approvals, (row) => outlivesDemotion(row.approvedRoles, row.approvedPermissions)),
			(row) => row.requestIdHash,
		)
		if (first !== undefined) {
			yield* db.run(
				PG.deleteFrom(McpOAuthAuthorizations).where(($) => [$.requestIdHash.in_(first, ...rest)]),
			)
		}
	})

/** Revoke active device credentials whose pinned grants exceed the member's demoted authority. */
export const revokeDemotedDeviceCredentials = (
	db: MapleDb,
	orgId: OrgId,
	userId: UserId,
	now: number,
	outlivesDemotion: DemotionPredicate,
) =>
	Effect.gen(function* () {
		const liveDevices = yield* db.run(
			PG.from(DeviceCredentials)
				.select("id", "roles", "permissions")
				.where(($) => [$.orgId.eq(orgId), $.userId.eq(userId), $.revokedAt.isNull()]),
		)
		const [first, ...rest] = Arr.map(
			Arr.filter(liveDevices, (row) => outlivesDemotion(row.roles, row.permissions)),
			(row) => row.id,
		)
		if (first === undefined) return 0
		const rows = yield* db.run(
			PG.update(DeviceCredentials)
				.set({ revokedAt: now })
				.where(($) => [$.id.in_(first, ...rest), $.revokedAt.isNull()])
				.returning("id"),
		)
		return rows.length
	})
