import {
	EnterpriseSsoConflictError,
	EnterpriseSsoInvalidError,
	EnterpriseSsoNotFoundError,
	type EnterpriseSsoUnavailableError,
	type OrgId,
	type SsoMappedRole,
	type UserId,
} from "@maple/domain/http"
import * as PG from "@maple-dev/effect-orm/postgres"
import { OrgDirectoryGroups, OrgSsoConnections, type OrgSsoConnectionRow } from "@maple/db/tables"
import type { makeDbExecute } from "@maple/backend-platform/db-execute"
import type { ClerkSsoGateway } from "./ClerkSsoGateway"
import {
	fromClerk,
	orEmpty,
	orMissing,
	unavailable,
	type AddOn,
	type DirectoryGroupEvent,
	type EnterpriseSsoServiceApi,
	type SsoWriteError,
} from "./sso-shared"
import { Array as Arr, Effect, Option } from "effect"

/** Owns SCIM role mappings, SSO bypass allowlist mutations, and directory-group webhook sync. */
export const makeSsoRoleMappings = ({
	dbExecute,
	clerk,
	requireEntitled,
	loadConnectionRow,
	requireConnectionRow,
	requireDirectoryId,
	touch,
	get,
}: {
	readonly dbExecute: ReturnType<typeof makeDbExecute<EnterpriseSsoUnavailableError>>
	readonly clerk: typeof ClerkSsoGateway.Service
	readonly requireEntitled: (orgId: OrgId, addOn: AddOn) => Effect.Effect<void, SsoWriteError>
	readonly loadConnectionRow: (
		orgId: OrgId,
	) => Effect.Effect<Option.Option<OrgSsoConnectionRow>, EnterpriseSsoUnavailableError>
	readonly requireConnectionRow: (orgId: OrgId) => Effect.Effect<OrgSsoConnectionRow, SsoWriteError>
	readonly requireDirectoryId: (
		row: OrgSsoConnectionRow,
	) => Effect.Effect<string, EnterpriseSsoNotFoundError>
	readonly touch: (orgId: OrgId) => Effect.Effect<unknown, EnterpriseSsoUnavailableError>
	readonly get: EnterpriseSsoServiceApi["get"]
}) => {
	const setRoleMappings = Effect.fn("EnterpriseSsoService.setRoleMappings")(function* (
		orgId: OrgId,
		mappings: ReadonlyArray<{ readonly groupId: string; readonly role: SsoMappedRole }>,
	) {
		yield* requireEntitled(orgId, "scim")
		yield* Effect.annotateCurrentSpan({ orgId, "maple.sso.role_mappings": mappings.length })
		const directoryId = yield* requireConnectionRow(orgId).pipe(Effect.flatMap(requireDirectoryId))
		const groupIds = Arr.map(mappings, (m) => m.groupId)
		if (new Set(groupIds).size !== groupIds.length) {
			return yield* new EnterpriseSsoInvalidError({
				message: "Map each group to one role only.",
			})
		}
		const roles = yield* clerk.listRoles.pipe(Effect.mapError(fromClerk))
		const roleIds = new Map(Arr.map(roles, (r) => [r.key, r.id] as const))
		const resolved = yield* Effect.forEach(mappings, (m) => {
			const roleId = roleIds.get(m.role)
			return roleId === undefined
				? Effect.fail(
						new EnterpriseSsoInvalidError({
							message: `The ${m.role} role does not exist in this deployment.`,
						}),
					)
				: Effect.succeed({ groupId: m.groupId, roleId })
		})
		yield* clerk.replaceRoleMappings(directoryId, resolved).pipe(Effect.mapError(fromClerk))
		// Clerk applies a mapping when the IdP next pushes the group, not on save (seen live):
		// existing members change role on the IdP's next sync.
		yield* clerk
			.updateDirectory(directoryId, { group_role_mapping_enabled: true })
			.pipe(Effect.mapError(fromClerk))
		yield* touch(orgId)
		return yield* get(orgId)
	})

	/**
	 * The user's verified email domains another org's connection serves. Clerk's bypass entry
	 * is per user across every connection serving them, so adding or removing one for such a
	 * user would also change that other org's SSO.
	 */
	const coveredElsewhere = (userId: UserId, connectionId: string, ownDomains: ReadonlyArray<string>) =>
		clerk.verifiedEmailDomains(userId).pipe(
			Effect.flatMap((domains) =>
				clerk.domainsClaimedElsewhere(
					connectionId,
					Arr.filter(domains, (d) => !Arr.contains(ownDomains, d)),
				),
			),
		)

	const addBypassUser = Effect.fn("EnterpriseSsoService.addBypassUser")(function* (
		orgId: OrgId,
		userId: UserId,
	) {
		yield* requireEntitled(orgId, "sso")
		yield* Effect.annotateCurrentSpan({ orgId, "maple.sso.bypass_user": userId })
		const row = yield* requireConnectionRow(orgId)
		// The allowlist is instance-wide, so Maple scopes it: a member of this org with a
		// verified email on this connection's domains, so the entry serves only this org.
		const [connection, member, emailDomains] = yield* Effect.all(
			[
				clerk.getConnection(row.clerkConnectionId),
				clerk.isMember(orgId, userId),
				clerk.verifiedEmailDomains(userId),
			],
			{ concurrency: "unbounded" },
		).pipe(Effect.mapError(fromClerk))
		if (!member) {
			return yield* new EnterpriseSsoInvalidError({
				message: "Only members of this organization can be added.",
			})
		}
		if (!Arr.some(emailDomains, (d) => Arr.contains(connection.domains, d))) {
			return yield* new EnterpriseSsoInvalidError({
				message: `Only people with a verified email on ${Arr.join(connection.domains, ", ")} can bypass SSO.`,
			})
		}
		// Clerk's entry exempts the user from every connection that serves them, so a user
		// another org's SSO also covers cannot be exempted from here.
		const elsewhere = yield* clerk
			.domainsClaimedElsewhere(
				row.clerkConnectionId,
				Arr.filter(emailDomains, (d) => !Arr.contains(connection.domains, d)),
			)
			.pipe(Effect.mapError(fromClerk))
		if (elsewhere.length > 0) {
			return yield* new EnterpriseSsoInvalidError({
				message:
					"This person is also covered by another organization's single sign-on, so they cannot bypass SSO from here.",
			})
		}
		yield* clerk.addBypassUser(userId).pipe(Effect.mapError(fromClerk))
		return yield* get(orgId)
	})

	const removeBypassUser = Effect.fn("EnterpriseSsoService.removeBypassUser")(function* (
		orgId: OrgId,
		userId: UserId,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.sso.bypass_user": userId })
		const row = yield* requireConnectionRow(orgId)
		// The allowlist is instance-wide: only entries this org's connection serves are its to remove.
		const listed = yield* clerk.listBypassUsers(row.clerkConnectionId).pipe(Effect.mapError(fromClerk))
		if (!Arr.some(listed, (u) => u.userId === userId)) {
			return yield* new EnterpriseSsoNotFoundError({
				message: "That person is not on this organization's bypass list.",
			})
		}
		const connection = yield* clerk.getConnection(row.clerkConnectionId).pipe(Effect.mapError(fromClerk))
		const elsewhere = yield* coveredElsewhere(userId, row.clerkConnectionId, connection.domains).pipe(
			Effect.mapError(fromClerk),
		)
		if (elsewhere.length > 0) {
			return yield* new EnterpriseSsoConflictError({
				message:
					"This person is also covered by another organization's single sign-on. Removing them here would remove that organization's break-glass access too; contact support.",
			})
		}
		yield* clerk.removeBypassUser(userId).pipe(Effect.mapError(fromClerk))
		return yield* get(orgId)
	})

	const removeFormerMemberBypass = Effect.fn("EnterpriseSsoService.removeFormerMemberBypass")(function* (
		orgId: OrgId,
		userId: UserId,
	) {
		yield* Effect.annotateCurrentSpan({ orgId, "maple.sso.bypass_user": userId })
		const row = yield* loadConnectionRow(orgId)
		// No row in this region, or no Clerk: there is no list here to take them off.
		if (Option.isNone(row) || !clerk.available) return "not_listed" as const
		const { clerkConnectionId } = row.value
		const outcome = yield* Effect.gen(function* () {
			const listed = yield* clerk.listBypassUsers(clerkConnectionId).pipe(orEmpty)
			if (!Arr.some(listed, (u) => u.userId === userId)) return "not_listed" as const
			// Deliveries are unordered: someone who rejoined since keeps the entry they hold now.
			if (yield* clerk.isMember(orgId, userId)) return "kept" as const
			const connection = yield* orMissing(clerk.getConnection(clerkConnectionId))
			// Clerk drops a deleted connection's entries itself.
			if (Option.isNone(connection)) return "not_listed" as const
			const elsewhere = yield* coveredElsewhere(userId, clerkConnectionId, connection.value.domains)
			// The entry is per user across the instance: another organization still needs it.
			if (elsewhere.length > 0) return "kept" as const
			yield* clerk.removeBypassUser(userId)
			return "removed" as const
		}).pipe(
			// The user or the entry went away meanwhile: nothing left to remove.
			Effect.catchIf(
				(e) => e.status === 404,
				() => Effect.succeed("not_listed" as const),
			),
			Effect.mapError(unavailable),
		)
		yield* Effect.annotateCurrentSpan({ "maple.sso.bypass_outcome": outcome })
		return outcome
	})

	const applyDirectoryGroup = Effect.fn("EnterpriseSsoService.applyDirectoryGroup")(function* (
		event: DirectoryGroupEvent,
	) {
		yield* Effect.annotateCurrentSpan({
			"maple.sso.directory_id": event.directoryId,
			"maple.sso.group_deleted": event.deleted,
		})
		// Cross-org on purpose: the directory id is what tells us which org, if any, is ours.
		const owners = yield* dbExecute((db) =>
			db.run(
				PG.from(OrgSsoConnections)
					.select()
					.where(($) => [$.clerkDirectoryId.eq(event.directoryId)])
					.limit(1),
			),
		)
		const owner = owners[0]
		if (owner === undefined) return "not_here" as const
		const orgId = owner.orgId
		// A deletion is a tombstone and only newer events win, so a late redelivered
		// update cannot bring a deleted group back.
		const set = {
			displayName: event.displayName,
			updatedAt: event.updatedAt,
			deletedAt: event.deleted ? event.updatedAt : null,
		}
		yield* dbExecute((db) =>
			db.run(
				PG.insertInto(OrgDirectoryGroups)
					.values({ orgId, directoryId: event.directoryId, groupId: event.groupId, ...set })
					.onConflictDoUpdate({
						target: ["directoryId", "groupId"],
						// Ties go to the deletion: a redelivered update at the same instant stays dead.
						where: ($) =>
							PG.and(
								$.orgId.eq(orgId),
								event.deleted
									? $.updatedAt.lte(event.updatedAt)
									: $.updatedAt.lt(event.updatedAt),
							),
						set,
					}),
			),
		)
		return "applied" as const
	})

	return {
		setRoleMappings,
		addBypassUser,
		removeBypassUser,
		removeFormerMemberBypass,
		applyDirectoryGroup,
	}
}
