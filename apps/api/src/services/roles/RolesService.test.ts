import { assert, describe, it } from "@effect/vitest"
import {
	CreateRoleRequest,
	OrgId,
	RoleConflictError,
	RoleMemberNotFoundError,
	RoleNotFoundError,
	RolesUnavailableError,
	UpdateRoleRequest,
	UserId,
} from "@maple/domain/http"
import * as Policy from "@maple/domain/policy"
import {
	Array as Arr,
	ConfigProvider,
	Effect,
	Layer,
	Option,
	Order,
	Schema,
	Semaphore,
	String as Str,
} from "effect"
import { Env } from "@maple/backend-platform/Env"
import {
	MembershipRevocationError,
	MembershipRevocationService,
} from "@maple/backend-lifecycle/MembershipRevocationService"
import { ClerkRolesGateway, type RoleMembership } from "./ClerkRolesGateway"
import { RolesService } from "./RolesService"
import { RoleWriteLock } from "./RoleWriteLock"

const ORG = Schema.decodeSync(OrgId)("org_roles")
const user = Schema.decodeSync(UserId)
const ADMIN = user("user_admin")
const roleId = Policy.CustomRoleId.make

const ON_CALL = roleId("role_oncall000000")
const VIEWER = roleId("role_viewer000000")

const adminTenant = { orgId: ORG, userId: ADMIN, permissions: Policy.grantsOf(["org:admin"]) }

const stored = (
	id: Policy.CustomRoleId,
	name: string,
	permissions: ReadonlyArray<Policy.Permission>,
): Policy.StoredCustomRole => ({
	id,
	name,
	description: "",
	permissions: Policy.encodePermissions(permissions),
	createdAt: 1,
	updatedAt: 1,
})

interface FakeMember {
	readonly userId: string
	readonly role: string
	readonly custom?: Policy.MembershipRoleMetadata
	readonly name?: string
	readonly hasImage?: boolean
}

const onCallPermissions: ReadonlyArray<Policy.Permission> = [
	"telemetry:read",
	"incidents:respond",
	"oncall:manage",
]

/**
 * One Clerk organization in memory, with every write recorded. `onRolesRead` runs, in order, one
 * per read of the definitions, to land another admin's change between two of them; `onRolesWrite`
 * runs one per write of them, just after it, for a second writer that passed the same check.
 * `onMetadataWrite` runs one per membership metadata write, just before it.
 */
const fakeClerk = (roles: ReadonlyArray<Policy.StoredCustomRole>, members: ReadonlyArray<FakeMember>) => {
	const state = {
		version: 0,
		roles: [...roles],
		members: new Map(Arr.map(members, (member) => [member.userId, member] as const)),
		writes: [] as Array<string>,
		onRolesRead: [] as Array<() => void>,
		onRolesWrite: [] as Array<() => void>,
		onMetadataWrite: [] as Array<() => void>,
		/** Members whose membership metadata writes Clerk refuses. */
		refuseMetadataFor: new Set<string>(),
	}
	const toMembership = (member: FakeMember): RoleMembership => ({
		userId: user(member.userId),
		role: member.role,
		metadata: member.custom === undefined ? {} : { [Policy.MEMBERSHIP_ROLE_METADATA_KEY]: member.custom },
		name: member.name ?? null,
		identifier: `${member.userId}@acme.test`,
		imageUrl: `https://img.test/${member.userId}`,
		hasImage: member.hasImage === true,
	})
	const change = (userId: string, edit: (member: FakeMember) => FakeMember) => {
		const member = state.members.get(userId)
		if (member !== undefined) state.members.set(userId, edit(member))
	}
	/** Another admin's write to the definitions. */
	const writeElsewhere = (next: ReadonlyArray<Policy.StoredCustomRole>) => {
		state.version += 1
		state.roles = [...next]
	}
	const layer = Layer.succeed(ClerkRolesGateway, {
		customRoles: () =>
			Effect.sync(() => {
				state.onRolesRead.shift()?.()
				return { version: state.version, roles: state.roles }
			}),
		writeCustomRoles: (_orgId, next) =>
			Effect.sync(() => {
				state.writes.push(`roles@${next.version}`)
				state.version = next.version
				state.roles = [...next.roles]
				state.onRolesWrite.shift()?.()
			}),
		// Answers, then yields, as a network read would: two concurrent writes both read before either writes.
		memberships: () =>
			Effect.tap(
				Effect.sync(() => Arr.map(Arr.fromIterable(state.members.values()), toMembership)),
				() => Effect.yieldNow,
			),
		membership: (_orgId, userId) =>
			Effect.sync(() => Option.map(Option.fromUndefinedOr(state.members.get(userId)), toMembership)),
		setMembershipRole: (_orgId, userId, role) =>
			Effect.sync(() => {
				state.writes.push(`role:${userId}`)
				change(userId, (member) => ({ ...member, role }))
			}),
		setMembershipCustomRole: (_orgId, userId, custom) =>
			state.refuseMetadataFor.has(userId)
				? Effect.fail(new RolesUnavailableError({ message: `Clerk refused ${userId}` }))
				: Effect.sync(() => {
						state.onMetadataWrite.shift()?.()
						state.writes.push(`metadata:${userId}`)
						change(userId, ({ custom: _dropped, ...member }) =>
							custom === null ? member : { ...member, custom },
						)
					}),
	})
	const roleOf = (userId: string) => state.members.get(userId)?.role
	const customOf = (userId: string) => state.members.get(userId)?.custom
	return { state, layer, roleOf, customOf, writeElsewhere }
}

const recordingRevocation = () => {
	const demoted: Array<{
		readonly userId: string
		readonly grants: Policy.Grants
		readonly namespaces?: ReadonlyArray<string>
	}> = []
	/** Members whose demotion fails: the credential sweep could not run. */
	const failDemotionFor = new Set<string>()
	const layer = Layer.succeed(MembershipRevocationService, {
		revokeMembership: () => Effect.die("unused"),
		revokeUser: () => Effect.die("unused"),
		demoteMembership: (_orgId, userId, grants, namespaces) =>
			Effect.suspend(() => {
				if (failDemotionFor.has(userId)) {
					return Effect.fail(new MembershipRevocationError({ message: "sweep failed" }))
				}
				demoted.push({
					userId,
					grants,
					...Option.match(Option.fromUndefinedOr(namespaces), {
						onNone: () => undefined,
						onSome: (namespaces) => ({ namespaces }),
					}),
				})
				return Effect.succeed({
					apiKeysRevoked: 0,
					mcpFamiliesRevoked: 0,
					deviceCredentialsRevoked: 0,
					dashboardSharesRevoked: 0,
					digestSubscriptionsDisabled: 0,
					mobileDevicesDeleted: 0,
				})
			}),
		invalidateMembership: () => Effect.void,
	})
	return { demoted, failDemotionFor, layer }
}

/** The org lock as Postgres's advisory lock behaves within one org: one write at a time. */
const serialLock = Layer.sync(RoleWriteLock, () => {
	const gate = Semaphore.makeUnsafe(1)
	return { withLock: (_orgId, effect) => gate.withPermits(1)(effect) }
})

/** No lock at all, to show what the lock prevents. */
const noLock = Layer.succeed(RoleWriteLock, { withLock: (_orgId, effect) => effect })

const setup = (
	roles: ReadonlyArray<Policy.StoredCustomRole>,
	members: ReadonlyArray<FakeMember>,
	lock: Layer.Layer<RoleWriteLock> = serialLock,
) => {
	const clerk = fakeClerk(roles, members)
	const revocation = recordingRevocation()
	const layer = Layer.effect(RolesService, RolesService.make).pipe(
		Layer.provide(Layer.mergeAll(clerk.layer, revocation.layer, lock)),
	)
	return { clerk, revocation, layer }
}

const onCallHolder = (userId: string, permissions = onCallPermissions): FakeMember => ({
	userId,
	role: Policy.CUSTOM_ROLE_CLERK_KEY,
	custom: { id: ON_CALL, permissions: Policy.encodePermissions(permissions) },
})

const conflictReason = <A, R>(effect: Effect.Effect<A, unknown, R>) =>
	Effect.flip(effect).pipe(
		Effect.map((error) =>
			Schema.is(RoleConflictError)(error) ? error.reason : `not a conflict: ${String(error)}`,
		),
	)

it.effect("RolesService.list", () =>
	Effect.gen(function* () {
		{
			// counts members per role, custom ones by the role their membership names
			const { layer } = setup(
				[
					stored(ON_CALL, "On-call", onCallPermissions),
					stored(VIEWER, "Auditor", ["telemetry:read"]),
				],
				[
					{ userId: "user_admin", role: "org:admin" },
					{ userId: "user_ana", role: "org:member" },
					{ userId: "user_ben", role: "org:member" },
					onCallHolder("user_cat"),
					onCallHolder("user_dan"),
					// Names a role that no longer exists: counted nowhere.
					{
						userId: "user_eve",
						role: Policy.CUSTOM_ROLE_CLERK_KEY,
						custom: { id: roleId("role_gone00000000"), permissions: [] },
					},
				],
			)
			yield* Effect.gen(function* () {
				const list = yield* (yield* RolesService).list(adminTenant)
				assert.deepStrictEqual(
					Arr.map(list.builtIn, (role) => [role.clerkKey, role.memberCount]),
					[
						["org:analyst", 0],
						["org:member", 2],
						["org:engineer", 0],
						["org:admin", 1],
					],
				)
				// By name: Auditor before On-call.
				assert.deepStrictEqual(
					Arr.map(list.custom, (role) => [role.name, role.memberCount]),
					[
						["Auditor", 0],
						["On-call", 2],
					],
				)
				assert.deepStrictEqual(list.custom[1]?.permissions, [
					"telemetry:read",
					"incidents:respond",
					"oncall:manage",
				])
				assert.strictEqual(list.customRoleLimit, Policy.MAX_CUSTOM_ROLES)
				const holderIds = (key: string) => Arr.map(list.holders[key] ?? [], (holder) => holder.userId)
				assert.deepStrictEqual(holderIds("member"), ["user_ana", "user_ben"])
				assert.deepStrictEqual(holderIds(ON_CALL), ["user_cat", "user_dan"])
				assert.deepStrictEqual(holderIds(VIEWER), [])
			}).pipe(Effect.provide(layer))
		}
		{
			// previews at most five holders per role while counting all of them
			const people = Arr.map(Arr.range(1, 7), (index) => ({
				userId: `user_${index}`,
				role: "org:member",
			}))
			const { layer } = setup([], people)
			yield* Effect.gen(function* () {
				const list = yield* (yield* RolesService).list(adminTenant)
				assert.strictEqual(list.builtIn[1]?.memberCount, 7)
				assert.deepStrictEqual(
					Arr.map(list.holders.member ?? [], (holder) => holder.userId),
					["user_1", "user_2", "user_3", "user_4", "user_5"],
				)
			}).pipe(Effect.provide(layer))
		}
		{
			// lists a built-in role's holders by its name, leaving custom holders out
			const { layer } = setup(
				[stored(ON_CALL, "On-call", onCallPermissions)],
				[
					{ userId: "user_admin", role: "org:admin" },
					{ userId: "user_ana", role: "org:member" },
					{ userId: "user_ben", role: "org:member" },
					onCallHolder("user_cat"),
				],
			)
			yield* Effect.gen(function* () {
				const roles = yield* RolesService
				const holders = yield* roles.members(adminTenant, "member")
				assert.deepStrictEqual(
					Arr.map(holders.members, (member) => member.userId),
					["user_ana", "user_ben"],
				)
				const engineers = yield* roles.members(adminTenant, "engineer")
				assert.deepStrictEqual(engineers.members, [])
			}).pipe(Effect.provide(layer))
		}
		{
			// lists a custom role's holders and refuses a role that does not exist
			const { layer } = setup(
				[stored(ON_CALL, "On-call", onCallPermissions)],
				[{ userId: "user_admin", role: "org:admin" }, onCallHolder("user_cat")],
			)
			yield* Effect.gen(function* () {
				const roles = yield* RolesService
				const holders = yield* roles.members(adminTenant, ON_CALL)
				assert.deepStrictEqual(
					Arr.map(holders.members, (member) => [member.userId, member.identifier]),
					[["user_cat", "user_cat@acme.test"]],
				)
				const missing = yield* Effect.flip(roles.members(adminTenant, VIEWER))
				assert.strictEqual(missing._tag, "@maple/http/roles/RoleNotFoundError")
			}).pipe(Effect.provide(layer))
		}
	}),
)

describe("RolesService.directory", () => {
	it.effect("names every member with what their membership grants, for any member to read", () => {
		const { layer } = setup(
			[stored(ON_CALL, "On-call", onCallPermissions)],
			[
				{ userId: "user_admin", role: "org:admin", name: "Ada Admin", hasImage: true },
				{ userId: "user_ana", role: "org:analyst" },
				onCallHolder("user_cat"),
			],
		)
		const analyst = {
			orgId: ORG,
			userId: user("user_ana"),
			permissions: Policy.grantsOf(["org:analyst"]),
		}
		return Effect.gen(function* () {
			const directory = yield* (yield* RolesService).directory(analyst)
			const byId = (id: string) => Arr.findFirst(directory.members, (member) => member.userId === id)
			assert.deepStrictEqual(
				Arr.map(directory.members, (member) => [member.userId, member.name, member.identifier]),
				[
					["user_admin", "Ada Admin", "user_admin@acme.test"],
					["user_ana", null, "user_ana@acme.test"],
					["user_cat", null, "user_cat@acme.test"],
				],
			)
			// Clerk's generated avatar is not an image the member chose.
			assert.deepStrictEqual(
				Arr.map(directory.members, (member) => member.imageUrl),
				["https://img.test/user_admin", null, null],
			)
			const responds = (id: string) =>
				Option.exists(byId(id), (member) => Policy.can(member.permissions, "incidents:respond"))
			assert.isTrue(responds("user_admin"))
			assert.isFalse(responds("user_ana"))
			assert.isTrue(responds("user_cat"))
		}).pipe(Effect.provide(layer))
	})
})

describe("RolesService.create", () => {
	const request = (name: string, permissions: ReadonlyArray<Policy.Permission> = ["telemetry:read"]) =>
		new CreateRoleRequest({ name, permissions })

	it.effect("stores a new role with a fresh id and the permissions as codes", () =>
		Effect.gen(function* () {
			{
				const { layer, clerk } = setup([], [{ userId: "user_admin", role: "org:admin" }])
				yield* Effect.gen(function* () {
					const created = yield* (yield* RolesService).create(
						adminTenant,
						request("On-call", onCallPermissions),
					)
					assert.match(created.id, /^role_[a-z0-9]{12}$/)
					assert.strictEqual(created.memberCount, 0)
					assert.deepStrictEqual(
						Arr.map(clerk.state.roles, (role) => [role.id, role.name, role.permissions]),
						[[created.id, "On-call", Policy.encodePermissions(onCallPermissions)]],
					)
				}).pipe(Effect.provide(layer))
			}
			{
				// refuses a taken name, case aside, and a built-in role's name
				const { layer, clerk } = setup([stored(ON_CALL, "On-call", onCallPermissions)], [])
				yield* Effect.gen(function* () {
					const roles = yield* RolesService
					assert.strictEqual(
						yield* conflictReason(roles.create(adminTenant, request("on-CALL"))),
						"name_taken",
					)
					assert.strictEqual(
						yield* conflictReason(roles.create(adminTenant, request("Engineer"))),
						"name_taken",
					)
					assert.deepStrictEqual(clerk.state.writes, [])
				}).pipe(Effect.provide(layer))
			}
			{
				// refuses a role past the organization's limit
				const full = Arr.makeBy(Policy.MAX_CUSTOM_ROLES, (index) =>
					stored(roleId(`role_full${Str.padStart(8, "0")(String(index))}`), `Role ${index}`, [
						"telemetry:read",
					]),
				)
				const { layer, clerk } = setup(full, [])
				yield* Effect.gen(function* () {
					const roles = yield* RolesService
					assert.strictEqual(
						yield* conflictReason(roles.create(adminTenant, request("One more"))),
						"limit_reached",
					)
					assert.deepStrictEqual(clerk.state.writes, [])
				}).pipe(Effect.provide(layer))
			}
			{
				// refuses a permission custom roles may not hold
				const { layer, clerk } = setup([], [])
				yield* Effect.gen(function* () {
					assert.strictEqual(
						yield* conflictReason(
							(yield* RolesService).create(
								adminTenant,
								request("Managers", ["members:manage"]),
							),
						),
						"not_grantable",
					)
					assert.deepStrictEqual(clerk.state.writes, [])
				}).pipe(Effect.provide(layer))
			}
			{
				// stores what the permissions imply, so a role cannot act on telemetry it cannot read
				const { layer, clerk } = setup([], [])
				yield* Effect.gen(function* () {
					const created = yield* (yield* RolesService).create(
						adminTenant,
						request("Responders", ["incidents:respond", "ingest_keys:roll"]),
					)
					const closed: ReadonlyArray<Policy.Permission> = [
						"telemetry:read",
						"incidents:respond",
						"ingest_keys:view",
						"ingest_keys:roll",
					]
					assert.deepStrictEqual(created.permissions, closed)
					assert.deepStrictEqual(
						clerk.state.roles[0]?.permissions,
						Policy.encodePermissions(closed),
					)
				}).pipe(Effect.provide(layer))
			}
			{
				// redoes the edit from a fresh read when another write lands first, keeping both
				const { layer, clerk } = setup([], [])
				// Between this create's read and its write, another admin adds a role.
				clerk.state.onRolesRead.push(
					() => undefined,
					() => clerk.writeElsewhere([stored(VIEWER, "Viewer", ["telemetry:read"])]),
				)
				yield* Effect.gen(function* () {
					const created = yield* (yield* RolesService).create(adminTenant, request("On-call"))
					assert.deepStrictEqual(
						Arr.map(clerk.state.roles, (role) => role.id),
						[VIEWER, created.id],
					)
					assert.deepStrictEqual(clerk.state.writes, ["roles@2"])
				}).pipe(Effect.provide(layer))
			}
		}),
	)

	it.effect("redoes the edit when a writer that passed the same check overwrites it", () =>
		Effect.gen(function* () {
			{
				const { layer, clerk } = setup([], [])
				// Another admin read version 0 too, and writes version 1 straight after this create.
				clerk.state.onRolesWrite.push(() => {
					clerk.state.roles = [stored(VIEWER, "Viewer", ["telemetry:read"])]
				})
				yield* Effect.gen(function* () {
					const created = yield* (yield* RolesService).create(adminTenant, request("On-call"))
					assert.deepStrictEqual(
						Arr.map(clerk.state.roles, (role) => role.id),
						[VIEWER, created.id],
					)
					assert.deepStrictEqual(clerk.state.writes, ["roles@1", "roles@2"])
				}).pipe(Effect.provide(layer))
			}
			{
				// keeps the edit when a later write carried it
				const { layer, clerk } = setup([], [])
				clerk.state.onRolesWrite.push(() => {
					clerk.state.version = 2
					clerk.state.roles = [...clerk.state.roles, stored(VIEWER, "Viewer", ["telemetry:read"])]
				})
				yield* Effect.gen(function* () {
					const created = yield* (yield* RolesService).create(adminTenant, request("On-call"))
					assert.deepStrictEqual(
						Arr.map(clerk.state.roles, (role) => role.id),
						[created.id, VIEWER],
					)
					assert.deepStrictEqual(clerk.state.writes, ["roles@1"])
				}).pipe(Effect.provide(layer))
			}
		}),
	)

	it.effect("gives up with concurrent_edit when other writes keep landing first", () => {
		const { layer, clerk } = setup([], [])
		for (let attempt = 0; attempt < 3; attempt++) {
			clerk.state.onRolesRead.push(
				() => undefined,
				() => clerk.writeElsewhere(clerk.state.roles),
			)
		}
		return Effect.gen(function* () {
			assert.strictEqual(
				yield* conflictReason((yield* RolesService).create(adminTenant, request("On-call"))),
				"concurrent_edit",
			)
			assert.deepStrictEqual(clerk.state.writes, [])
		}).pipe(Effect.provide(layer))
	})
})

it.effect("RolesService.update", () =>
	Effect.gen(function* () {
		{
			// rewrites every holder's permissions and demotes them to the new grants
			const { layer, clerk, revocation } = setup(
				[stored(ON_CALL, "On-call", onCallPermissions)],
				[
					{ userId: "user_admin", role: "org:admin" },
					onCallHolder("user_cat"),
					onCallHolder("user_dan"),
				],
			)
			const narrowed: ReadonlyArray<Policy.Permission> = ["telemetry:read", "incidents:respond"]
			yield* Effect.gen(function* () {
				const { before, role } = yield* (yield* RolesService).update(
					adminTenant,
					ON_CALL,
					new UpdateRoleRequest({
						namespaces: [],
						expectedUpdatedAt: 1,
						name: "On-call",
						description: "",
						permissions: narrowed,
					}),
				)
				assert.deepStrictEqual(before.permissions, [
					"telemetry:read",
					"incidents:respond",
					"oncall:manage",
				])
				assert.deepStrictEqual(role.permissions, narrowed)
				assert.strictEqual(role.memberCount, 2)
				assert.deepStrictEqual(
					clerk.customOf("user_cat")?.permissions,
					Policy.encodePermissions(narrowed),
				)
				assert.deepStrictEqual(
					clerk.customOf("user_dan")?.permissions,
					Policy.encodePermissions(narrowed),
				)
				assert.deepStrictEqual(clerk.state.roles[0]?.permissions, Policy.encodePermissions(narrowed))
				assert.deepStrictEqual(
					Arr.sort(
						Arr.map(
							revocation.demoted,
							(entry) => `${entry.userId} ${Arr.join(entry.grants, ",")}`,
						),
						Order.String,
					),
					[`user_cat ${Arr.join(narrowed, ",")}`, `user_dan ${Arr.join(narrowed, ",")}`],
				)
			}).pipe(Effect.provide(layer))
		}
		{
			// stores and hands holders what an update's permissions imply
			const { layer, clerk } = setup(
				[stored(ON_CALL, "On-call", onCallPermissions)],
				[onCallHolder("user_cat")],
			)
			yield* Effect.gen(function* () {
				yield* (yield* RolesService).update(
					adminTenant,
					ON_CALL,
					new UpdateRoleRequest({
						namespaces: [],
						expectedUpdatedAt: 1,
						name: "On-call",
						description: "",
						permissions: ["alerts:manage"],
					}),
				)
				const closed = Policy.encodePermissions(["telemetry:read", "alerts:manage"])
				assert.deepStrictEqual(clerk.state.roles[0]?.permissions, closed)
				assert.deepStrictEqual(clerk.customOf("user_cat")?.permissions, closed)
			}).pipe(Effect.provide(layer))
		}
		{
			// renames without touching holders that already carry the role's permissions
			const { layer, clerk, revocation } = setup(
				[stored(ON_CALL, "On-call", onCallPermissions)],
				[onCallHolder("user_cat")],
			)
			yield* Effect.gen(function* () {
				const { role } = yield* (yield* RolesService).update(
					adminTenant,
					ON_CALL,
					new UpdateRoleRequest({
						namespaces: [],
						expectedUpdatedAt: 1,
						name: "Responders",
						description: "",
						permissions: onCallPermissions,
					}),
				)
				assert.strictEqual(role.name, "Responders")
				assert.deepStrictEqual(clerk.state.writes, ["roles@1"])
				assert.deepStrictEqual(revocation.demoted, [])
			}).pipe(Effect.provide(layer))
		}
		{
			// narrows a holder put on the role, with its old permissions, while the update saved
			const { layer, clerk, revocation } = setup(
				[stored(ON_CALL, "On-call", onCallPermissions)],
				[{ userId: "user_ana", role: "org:member" }],
			)
			// Another admin moves Ana onto On-call from the definition as it was, just before this save.
			clerk.state.onRolesRead.push(
				() => undefined,
				() => clerk.state.members.set("user_ana", onCallHolder("user_ana")),
			)
			const narrowed: ReadonlyArray<Policy.Permission> = ["telemetry:read"]
			yield* Effect.gen(function* () {
				const { role } = yield* (yield* RolesService).update(
					adminTenant,
					ON_CALL,
					new UpdateRoleRequest({
						namespaces: [],
						expectedUpdatedAt: 1,
						name: "On-call",
						description: "",
						permissions: narrowed,
					}),
				)
				assert.strictEqual(role.memberCount, 1)
				assert.deepStrictEqual(clerk.customOf("user_ana"), {
					id: ON_CALL,
					permissions: Policy.encodePermissions(narrowed),
				})
				assert.deepStrictEqual(revocation.demoted, [{ userId: "user_ana", grants: narrowed }])
			}).pipe(Effect.provide(layer))
		}
	}),
)

describe("RolesService.update, from a stale editor", () => {
	it.effect("refuses a save made from a role another admin saved since, writing nothing", () => {
		const { layer, clerk, revocation } = setup(
			[stored(ON_CALL, "On-call", onCallPermissions)],
			[onCallHolder("user_cat")],
		)
		return Effect.gen(function* () {
			const reason = yield* conflictReason(
				(yield* RolesService).update(
					adminTenant,
					ON_CALL,
					new UpdateRoleRequest({
						namespaces: [],
						expectedUpdatedAt: 0,
						name: "On-call",
						description: "",
						permissions: ["telemetry:read"],
					}),
				),
			)
			assert.strictEqual(reason, "concurrent_edit")
			assert.deepStrictEqual(clerk.state.writes, [])
			assert.deepStrictEqual(revocation.demoted, [])
		}).pipe(Effect.provide(layer))
	})
})

describe("RolesService.update, racing a stale writer", () => {
	it.effect("gives up after repeated losses, leaving holders as the stored definition says", () => {
		const narrow = stored(ON_CALL, "On-call", ["telemetry:read"])
		const { layer, clerk, revocation } = setup([narrow], [{ userId: "user_cat", role: "org:member" }])
		// Each widening write is overwritten by a writer still holding the narrow definition; after the
		// first, another admin put Cat on the role with the widened permissions it briefly had.
		for (let attempt = 0; attempt < 3; attempt++) {
			clerk.state.onRolesWrite.push(() => {
				if (attempt === 0) clerk.state.members.set("user_cat", onCallHolder("user_cat"))
				clerk.state.roles = [narrow]
			})
		}
		return Effect.gen(function* () {
			const reason = yield* conflictReason(
				(yield* RolesService).update(
					adminTenant,
					ON_CALL,
					new UpdateRoleRequest({
						namespaces: [],
						expectedUpdatedAt: 1,
						name: "On-call",
						description: "",
						permissions: onCallPermissions,
					}),
				),
			)
			assert.strictEqual(reason, "concurrent_edit")
			assert.deepStrictEqual(clerk.state.roles, [narrow])
			assert.deepStrictEqual(clerk.customOf("user_cat")?.permissions, narrow.permissions)
			assert.deepStrictEqual(revocation.demoted, [{ userId: "user_cat", grants: ["telemetry:read"] }])
		}).pipe(Effect.provide(layer))
	})
})

describe("RolesService.update, racing a narrowing save", () => {
	it.effect("ends with holders on the narrower definition saved while it rewrote them", () => {
		const narrow = stored(ON_CALL, "On-call", ["telemetry:read"])
		const { layer, clerk, revocation } = setup([narrow], [onCallHolder("user_cat", ["telemetry:read"])])
		// This save widens the role and reads the wide definition to rewrite Cat. Before its write lands,
		// another admin narrows the role again and rewrites Cat to it.
		clerk.state.onMetadataWrite.push(() => {
			clerk.writeElsewhere([narrow])
			clerk.state.members.set("user_cat", onCallHolder("user_cat", ["telemetry:read"]))
		})
		return Effect.gen(function* () {
			yield* (yield* RolesService).update(
				adminTenant,
				ON_CALL,
				new UpdateRoleRequest({
					namespaces: [],
					expectedUpdatedAt: 1,
					name: "On-call",
					description: "",
					permissions: onCallPermissions,
				}),
			)
			assert.deepStrictEqual(clerk.state.roles, [narrow])
			assert.deepStrictEqual(clerk.customOf("user_cat")?.permissions, narrow.permissions)
			assert.deepStrictEqual(revocation.demoted.at(-1), {
				userId: "user_cat",
				grants: ["telemetry:read"],
			})
		}).pipe(Effect.provide(layer))
	})

	it.effect("gives up with concurrent_edit when the role keeps changing under its holders", () => {
		const narrow = stored(ON_CALL, "On-call", ["telemetry:read"])
		const wide = stored(ON_CALL, "On-call", onCallPermissions)
		const { layer, clerk } = setup([narrow], [onCallHolder("user_cat", ["telemetry:read"])])
		// Every rewrite of Cat is overtaken by a save flipping the role the other way.
		for (let pass = 0; pass < 3; pass++) {
			clerk.state.onMetadataWrite.push(() => clerk.writeElsewhere([pass % 2 === 0 ? narrow : wide]))
		}
		return Effect.gen(function* () {
			const reason = yield* conflictReason(
				(yield* RolesService).update(
					adminTenant,
					ON_CALL,
					new UpdateRoleRequest({
						namespaces: [],
						expectedUpdatedAt: 1,
						name: "On-call",
						description: "",
						permissions: onCallPermissions,
					}),
				),
			)
			assert.strictEqual(reason, "concurrent_edit")
		}).pipe(Effect.provide(layer))
	})
})

describe("RolesService, roles limited to namespaces", () => {
	const SCOPED = roleId("role_scoped000000")
	const scopedCodes = Policy.encodePermissions([Policy.SCOPED_READ, "support:join"])
	const scopedRole = (namespaces: ReadonlyArray<string>): Policy.StoredCustomRole => ({
		...stored(SCOPED, "Checkout team", [Policy.SCOPED_READ, "support:join"]),
		namespaces,
	})
	const scopedHolder = (userId: string, namespaces: ReadonlyArray<string>): FakeMember => ({
		userId,
		role: Policy.CUSTOM_ROLE_CLERK_KEY,
		custom: { id: SCOPED, permissions: scopedCodes, namespaces },
	})
	const save = (namespaces: ReadonlyArray<string>, permissions: ReadonlyArray<Policy.Permission>) =>
		new UpdateRoleRequest({
			expectedUpdatedAt: 1,
			name: "Checkout team",
			description: "",
			permissions,
			namespaces,
		})

	it.effect("stores the scoped read in place of Read telemetry, with the namespaces sorted", () =>
		Effect.gen(function* () {
			{
				const { clerk, layer } = setup([], [])
				yield* Effect.gen(function* () {
					const role = yield* (yield* RolesService).create(
						adminTenant,
						new CreateRoleRequest({
							name: "Checkout team",
							permissions: ["support:join"],
							namespaces: ["payments", "checkout", "payments"],
						}),
					)
					assert.deepStrictEqual(role.permissions, [Policy.SCOPED_READ, "support:join"])
					assert.deepStrictEqual(role.namespaces, ["checkout", "payments"])
					assert.deepStrictEqual(clerk.state.roles[0]?.permissions, scopedCodes)
					assert.deepStrictEqual(clerk.state.roles[0]?.namespaces, ["checkout", "payments"])
				}).pipe(Effect.provide(layer))
			}
			{
				// stores no namespaces for a role that names none
				const { clerk, layer } = setup([], [])
				yield* Effect.gen(function* () {
					const role = yield* (yield* RolesService).create(
						adminTenant,
						new CreateRoleRequest({
							name: "Auditor",
							permissions: ["telemetry:read"],
							namespaces: [],
						}),
					)
					assert.deepStrictEqual(role.namespaces, [])
					assert.isFalse("namespaces" in (clerk.state.roles[0] ?? {}))
				}).pipe(Effect.provide(layer))
			}
			{
				// refuses a limited role a permission that needs every namespace, writing nothing
				const { clerk, layer } = setup([], [])
				yield* Effect.gen(function* () {
					const roles = yield* RolesService
					// Billing reads the org's usage from the warehouse, so it is refused too.
					const reasons = yield* Effect.forEach(
						[["telemetry:read"], ["query:sql"], ["alerts:manage"], ["billing:manage"]] as const,
						(permissions) =>
							conflictReason(
								roles.create(
									adminTenant,
									new CreateRoleRequest({
										name: "Checkout team",
										permissions,
										namespaces: ["checkout"],
									}),
								),
							),
					)
					assert.deepStrictEqual(Arr.dedupe(reasons), ["needs_all_telemetry"])
					assert.deepStrictEqual(clerk.state.writes, [])
				}).pipe(Effect.provide(layer))
			}

			// A role's permission list carries the scoped read, so an editor that echoes the list names it.
			{
				// ignores the scoped read named in a save: only the namespaces set it
				const { clerk, layer } = setup([], [])
				yield* Effect.gen(function* () {
					const roles = yield* RolesService
					const unlimited = yield* roles.create(
						adminTenant,
						new CreateRoleRequest({
							name: "Support",
							permissions: [Policy.SCOPED_READ, "support:join"],
						}),
					)
					assert.deepStrictEqual(unlimited.permissions, ["support:join"])
					assert.deepStrictEqual(unlimited.namespaces, [])
					const limited = yield* roles.create(
						adminTenant,
						new CreateRoleRequest({
							name: "Checkout team",
							permissions: [Policy.SCOPED_READ, "support:join"],
							namespaces: ["checkout"],
						}),
					)
					assert.deepStrictEqual(limited.permissions, [Policy.SCOPED_READ, "support:join"])
					assert.deepStrictEqual(clerk.state.roles[1]?.namespaces, ["checkout"])
				}).pipe(Effect.provide(layer))
			}

			// What an editor that predates namespaces does: echo the role's permissions, name no namespaces.
			{
				// saves a limited role back from its own permission list, keeping the limit
				const { layer } = setup([scopedRole(["checkout"])], [])
				yield* Effect.gen(function* () {
					const { role } = yield* (yield* RolesService).update(
						adminTenant,
						SCOPED,
						new UpdateRoleRequest({
							expectedUpdatedAt: 1,
							name: "Renamed",
							description: "",
							permissions: [Policy.SCOPED_READ, "support:join"],
						}),
					)
					assert.strictEqual(role.name, "Renamed")
					assert.deepStrictEqual(role.permissions, [Policy.SCOPED_READ, "support:join"])
					assert.deepStrictEqual(role.namespaces, ["checkout"])
				}).pipe(Effect.provide(layer))
			}
		}),
	)

	it.effect("hands a new member the role's namespaces on the membership", () =>
		Effect.gen(function* () {
			{
				const { clerk, revocation, layer } = setup(
					[scopedRole(["checkout"])],
					[
						{ userId: "user_admin", role: "org:admin" },
						{ userId: "user_ana", role: "org:member" },
					],
				)
				yield* Effect.gen(function* () {
					const change = yield* (yield* RolesService).setMemberRole(adminTenant, user("user_ana"), {
						_tag: "Custom",
						id: SCOPED,
					})
					assert.deepStrictEqual(change.member.permissions, [Policy.SCOPED_READ, "support:join"])
					assert.deepStrictEqual(clerk.customOf("user_ana"), {
						id: SCOPED,
						permissions: scopedCodes,
						namespaces: ["checkout"],
					})
					assert.deepStrictEqual(revocation.demoted, [
						{
							userId: "user_ana",
							grants: [Policy.SCOPED_READ, "support:join"],
							namespaces: ["checkout"],
						},
					])
				}).pipe(Effect.provide(layer))
			}
			{
				// rewrites and demotes every holder when only the namespaces change
				const { clerk, revocation, layer } = setup(
					[scopedRole(["checkout", "payments"])],
					[
						scopedHolder("user_cat", ["checkout", "payments"]),
						scopedHolder("user_dan", ["checkout", "payments"]),
					],
				)
				yield* Effect.gen(function* () {
					const { before, role } = yield* (yield* RolesService).update(
						adminTenant,
						SCOPED,
						save(["checkout"], ["support:join"]),
					)
					assert.deepStrictEqual(before.namespaces, ["checkout", "payments"])
					assert.deepStrictEqual(role.namespaces, ["checkout"])
					assert.deepStrictEqual(clerk.customOf("user_cat")?.namespaces, ["checkout"])
					assert.deepStrictEqual(clerk.customOf("user_dan")?.namespaces, ["checkout"])
					// The demotion evicts each holder's cached membership and forwards the narrowed namespaces.
					assert.deepStrictEqual(
						Arr.sort(
							Arr.map(
								revocation.demoted,
								(entry) => `${entry.userId}:${Arr.join(entry.namespaces ?? [], ",")}`,
							),
							Order.String,
						),
						["user_cat:checkout", "user_dan:checkout"],
					)
				}).pipe(Effect.provide(layer))
			}
			{
				// limits a role that read everything, taking Read telemetry from its holders
				const { clerk, revocation, layer } = setup(
					[stored(SCOPED, "Checkout team", ["telemetry:read", "support:join"])],
					[
						{
							userId: "user_cat",
							role: Policy.CUSTOM_ROLE_CLERK_KEY,
							custom: {
								id: SCOPED,
								permissions: Policy.encodePermissions(["telemetry:read", "support:join"]),
							},
						},
					],
				)
				yield* Effect.gen(function* () {
					yield* (yield* RolesService).update(
						adminTenant,
						SCOPED,
						save(["checkout"], ["support:join"]),
					)
					assert.deepStrictEqual(clerk.customOf("user_cat"), {
						id: SCOPED,
						permissions: scopedCodes,
						namespaces: ["checkout"],
					})
					assert.deepStrictEqual(revocation.demoted, [
						{
							userId: "user_cat",
							grants: [Policy.SCOPED_READ, "support:join"],
							namespaces: ["checkout"],
						},
					])
				}).pipe(Effect.provide(layer))
			}
			{
				// lifts the limit when a save names no namespaces and ticks Read telemetry
				const { clerk, layer } = setup(
					[scopedRole(["checkout"])],
					[scopedHolder("user_cat", ["checkout"])],
				)
				yield* Effect.gen(function* () {
					const { role } = yield* (yield* RolesService).update(
						adminTenant,
						SCOPED,
						save([], ["telemetry:read", "support:join"]),
					)
					assert.deepStrictEqual(role.namespaces, [])
					assert.deepStrictEqual(role.permissions, ["telemetry:read", "support:join"])
					assert.isFalse("namespaces" in (clerk.state.roles[0] ?? {}))
					assert.deepStrictEqual(clerk.customOf("user_cat"), {
						id: SCOPED,
						permissions: Policy.encodePermissions(["telemetry:read", "support:join"]),
					})
				}).pipe(Effect.provide(layer))
			}
		}),
	)

	it.effect("leaves a role with no telemetry at all when a save only drops the namespaces", () =>
		Effect.gen(function* () {
			{
				const { clerk, layer } = setup([scopedRole(["checkout"])], [])
				yield* Effect.gen(function* () {
					const { role } = yield* (yield* RolesService).update(
						adminTenant,
						SCOPED,
						save([], ["support:join"]),
					)
					assert.deepStrictEqual(role.permissions, ["support:join"])
					assert.deepStrictEqual(
						clerk.state.roles[0]?.permissions,
						Policy.encodePermissions(["support:join"]),
					)
				}).pipe(Effect.provide(layer))
			}

			// An editor that predates namespaces sends none: its rename must not lift the limit.
			{
				// keeps the limit when a save says nothing about namespaces
				const { clerk, layer } = setup(
					[scopedRole(["checkout"])],
					[scopedHolder("user_cat", ["checkout"])],
				)
				yield* Effect.gen(function* () {
					const { role } = yield* (yield* RolesService).update(
						adminTenant,
						SCOPED,
						new UpdateRoleRequest({
							expectedUpdatedAt: 1,
							name: "Checkout contractors",
							description: "",
							permissions: ["support:join"],
						}),
					)
					assert.strictEqual(role.name, "Checkout contractors")
					assert.deepStrictEqual(role.namespaces, ["checkout"])
					assert.deepStrictEqual(role.permissions, [Policy.SCOPED_READ, "support:join"])
					assert.deepStrictEqual(clerk.customOf("user_cat")?.namespaces, ["checkout"])
				}).pipe(Effect.provide(layer))
			}
			{
				// settles a membership whose namespaces are wider than its role's
				const { clerk, layer } = setup(
					[scopedRole(["checkout"])],
					[scopedHolder("user_cat", ["checkout", "payments"])],
				)
				yield* Effect.gen(function* () {
					const settled = yield* (yield* RolesService).settleMembership(ORG, user("user_cat"))
					assert.deepStrictEqual(settled, {
						grants: [Policy.SCOPED_READ, "support:join"],
						namespaces: ["checkout"],
					})
					assert.deepStrictEqual(clerk.customOf("user_cat")?.namespaces, ["checkout"])
				}).pipe(Effect.provide(layer))
			}
			{
				// refuses a save the organization's metadata could not hold
				const long = Arr.makeBy(
					Policy.MAX_ROLE_NAMESPACES,
					(index) =>
						`${Str.repeat(Policy.ROLE_NAMESPACE_MAX - 3)("n")}-${Str.padStart(2, "0")(String(index))}`,
				)
				const full = Arr.makeBy(5, (index) => ({
					...stored(roleId(`role_full0000000${index}`), `Team ${index}`, [Policy.SCOPED_READ]),
					namespaces: long,
				}))
				const { clerk, layer } = setup(full, [])
				yield* Effect.gen(function* () {
					const reason = yield* conflictReason(
						(yield* RolesService).create(
							adminTenant,
							new CreateRoleRequest({ name: "One more", permissions: [], namespaces: long }),
						),
					)
					assert.strictEqual(reason, "limit_reached")
					assert.deepStrictEqual(clerk.state.writes, [])
				}).pipe(Effect.provide(layer))
			}

			// Definitions already past the cap still fit Clerk: an edit that does not grow them goes through.
			{
				// still saves an edit that does not grow definitions already past the cap
				const long = Arr.makeBy(
					Policy.MAX_ROLE_NAMESPACES,
					(index) =>
						`${Str.repeat(Policy.ROLE_NAMESPACE_MAX - 3)("n")}-${Str.padStart(2, "0")(String(index))}`,
				)
				const full = Arr.makeBy(6, (index) => ({
					...stored(roleId(`role_full0000000${index}`), `Team ${index}`, [Policy.SCOPED_READ]),
					namespaces: long,
				}))
				const first = roleId("role_full00000000")
				const { layer } = setup(full, [])
				yield* Effect.gen(function* () {
					const { role } = yield* (yield* RolesService).update(
						adminTenant,
						first,
						new UpdateRoleRequest({
							expectedUpdatedAt: 1,
							name: "Renamed",
							description: "",
							permissions: [],
							namespaces: long.slice(0, 1),
						}),
					)
					assert.strictEqual(role.name, "Renamed")
				}).pipe(Effect.provide(layer))
			}
		}),
	)
})

it.effect("RolesService.delete", () =>
	Effect.gen(function* () {
		{
			// refuses to delete a role still held when no role is named for its members
			const { layer, clerk } = setup(
				[stored(ON_CALL, "On-call", onCallPermissions)],
				[onCallHolder("user_cat")],
			)
			yield* Effect.gen(function* () {
				const roles = yield* RolesService
				assert.strictEqual(
					yield* conflictReason(roles.delete(adminTenant, ON_CALL, undefined)),
					"in_use",
				)
				assert.strictEqual(
					yield* conflictReason(
						roles.delete(adminTenant, ON_CALL, { _tag: "Custom", id: ON_CALL }),
					),
					"in_use",
				)
				assert.strictEqual(clerk.state.roles.length, 1)
			}).pipe(Effect.provide(layer))
		}
		{
			// moves the holders to the named role, then removes the definition
			const { layer, clerk, revocation } = setup(
				[stored(ON_CALL, "On-call", onCallPermissions), stored(VIEWER, "Viewer", ["telemetry:read"])],
				[onCallHolder("user_cat"), { userId: "user_ana", role: "org:member" }],
			)
			yield* Effect.gen(function* () {
				const deleted = yield* (yield* RolesService).delete(adminTenant, ON_CALL, {
					_tag: "Custom",
					id: VIEWER,
				})
				assert.strictEqual(deleted.moved, 1)
				assert.deepStrictEqual(
					Arr.map(clerk.state.roles, (role) => role.id),
					[VIEWER],
				)
				assert.strictEqual(clerk.roleOf("user_cat"), Policy.CUSTOM_ROLE_CLERK_KEY)
				assert.deepStrictEqual(clerk.customOf("user_cat"), {
					id: VIEWER,
					permissions: Policy.encodePermissions(["telemetry:read"]),
				})
				assert.deepStrictEqual(revocation.demoted, [
					{ userId: "user_cat", grants: ["telemetry:read"] },
				])
			}).pipe(Effect.provide(layer))
		}
		{
			// refuses to move holders to a role deleted since the page loaded, and moves no one
			const { layer, clerk } = setup(
				[stored(ON_CALL, "On-call", onCallPermissions)],
				[onCallHolder("user_cat")],
			)
			yield* Effect.gen(function* () {
				const missing = yield* Effect.flip(
					(yield* RolesService).delete(adminTenant, ON_CALL, { _tag: "Custom", id: VIEWER }),
				)
				assert.instanceOf(missing, RoleNotFoundError)
				assert.strictEqual(missing.roleId, VIEWER)
				assert.deepStrictEqual(clerk.state.writes, [])
				assert.strictEqual(clerk.customOf("user_cat")?.id, ON_CALL)
			}).pipe(Effect.provide(layer))
		}
		{
			// moves a member put on the role while it was removed along with the others
			const { layer, clerk } = setup(
				[stored(ON_CALL, "On-call", onCallPermissions)],
				[onCallHolder("user_cat"), { userId: "user_ana", role: "org:member" }],
			)
			// Another admin puts Ana on On-call between this delete's version check and its write.
			clerk.state.onRolesRead.push(
				() => undefined,
				() => undefined,
				() => clerk.state.members.set("user_ana", onCallHolder("user_ana")),
			)
			yield* Effect.gen(function* () {
				const deleted = yield* (yield* RolesService).delete(adminTenant, ON_CALL, {
					_tag: "BuiltIn",
					clerkKey: "org:member",
				})
				assert.strictEqual(deleted.moved, 2)
				assert.deepStrictEqual(
					[clerk.roleOf("user_cat"), clerk.roleOf("user_ana")],
					["org:member", "org:member"],
				)
				assert.strictEqual(clerk.customOf("user_ana"), undefined)
			}).pipe(Effect.provide(layer))
		}
	}),
)

describe("RolesService.delete, orphans", () => {
	it.effect("leaves a member put on the role while it was removed holding nothing, not Analyst", () => {
		const { layer, clerk, revocation } = setup(
			[stored(ON_CALL, "On-call", onCallPermissions)],
			[{ userId: "user_ana", role: "org:member" }],
		)
		// Nobody holds the role when the delete reads; another admin puts Ana on it before the write.
		clerk.state.onRolesRead.push(
			() => undefined,
			() => undefined,
			() => clerk.state.members.set("user_ana", onCallHolder("user_ana")),
		)
		return Effect.gen(function* () {
			const deleted = yield* (yield* RolesService).delete(adminTenant, ON_CALL, undefined)
			assert.strictEqual(deleted.moved, 1)
			assert.deepStrictEqual(
				[clerk.roleOf("user_ana"), clerk.customOf("user_ana")],
				[Policy.CUSTOM_ROLE_CLERK_KEY, undefined],
			)
			assert.deepStrictEqual(revocation.demoted, [{ userId: "user_ana", grants: [] }])
		}).pipe(Effect.provide(layer))
	})
})

describe("RolesService.setMemberRole", () => {
	const members: ReadonlyArray<FakeMember> = [
		{ userId: "user_admin", role: "org:admin" },
		{ userId: "user_ana", role: "org:member" },
		onCallHolder("user_cat"),
	]

	it.effect("moves a member onto a custom role: org:custom plus the role on the membership", () =>
		Effect.gen(function* () {
			{
				const { layer, clerk, revocation } = setup(
					[stored(ON_CALL, "On-call", onCallPermissions)],
					members,
				)
				yield* Effect.gen(function* () {
					const change = yield* (yield* RolesService).setMemberRole(adminTenant, user("user_ana"), {
						_tag: "Custom",
						id: ON_CALL,
					})
					assert.strictEqual(change.previousRole, "org:member")
					assert.deepStrictEqual(change.member.permissions, [
						"telemetry:read",
						"incidents:respond",
						"oncall:manage",
					])
					assert.strictEqual(clerk.roleOf("user_ana"), Policy.CUSTOM_ROLE_CLERK_KEY)
					assert.deepStrictEqual(clerk.customOf("user_ana"), {
						id: ON_CALL,
						permissions: Policy.encodePermissions(onCallPermissions),
					})
					// The permissions land before the role, so Clerk never holds org:custom without them.
					assert.deepStrictEqual(clerk.state.writes, ["metadata:user_ana", "role:user_ana"])
					assert.deepStrictEqual(revocation.demoted, [
						{ userId: "user_ana", grants: change.member.permissions },
					])
				}).pipe(Effect.provide(layer))
			}
			{
				// rewrites the member to the role's permissions when it was narrowed during the move
				const { layer, clerk, revocation } = setup(
					[stored(ON_CALL, "On-call", onCallPermissions)],
					members,
				)
				// Another admin narrows On-call after this move read it.
				clerk.state.onRolesRead.push(
					() => undefined,
					() => clerk.writeElsewhere([stored(ON_CALL, "On-call", ["telemetry:read"])]),
				)
				yield* Effect.gen(function* () {
					const change = yield* (yield* RolesService).setMemberRole(adminTenant, user("user_ana"), {
						_tag: "Custom",
						id: ON_CALL,
					})
					assert.deepStrictEqual(change.member.permissions, ["telemetry:read"])
					assert.deepStrictEqual(
						clerk.customOf("user_ana")?.permissions,
						Policy.encodePermissions(["telemetry:read"]),
					)
					// The role's other holder follows too.
					assert.deepStrictEqual(
						clerk.customOf("user_cat")?.permissions,
						Policy.encodePermissions(["telemetry:read"]),
					)
					assert.deepStrictEqual(
						Arr.filter(revocation.demoted, (entry) => entry.userId === "user_ana").at(-1),
						{ userId: "user_ana", grants: ["telemetry:read"] },
					)
				}).pipe(Effect.provide(layer))
			}
			{
				// moves a custom member onto a built-in role and clears the membership's custom role
				const { layer, clerk, revocation } = setup(
					[stored(ON_CALL, "On-call", onCallPermissions)],
					members,
				)
				yield* Effect.gen(function* () {
					const change = yield* (yield* RolesService).setMemberRole(adminTenant, user("user_cat"), {
						_tag: "BuiltIn",
						clerkKey: "org:analyst",
					})
					assert.strictEqual(change.previousRole, ON_CALL)
					assert.strictEqual(clerk.roleOf("user_cat"), "org:analyst")
					assert.strictEqual(clerk.customOf("user_cat"), undefined)
					assert.deepStrictEqual(revocation.demoted, [
						{ userId: "user_cat", grants: Policy.grantsOf(["org:analyst"]) },
					])
				}).pipe(Effect.provide(layer))
			}
			{
				// refuses the caller's own role, the last Admin and someone outside the organization
				const { layer, clerk } = setup([], members)
				// Someone holding members:manage without being one of the org's admins in Clerk.
				const operator = { ...adminTenant, userId: user("user_operator") }
				yield* Effect.gen(function* () {
					const roles = yield* RolesService
					const toMember = { _tag: "BuiltIn", clerkKey: "org:member" } as const
					assert.strictEqual(
						yield* conflictReason(roles.setMemberRole(adminTenant, ADMIN, toMember)),
						"self",
					)
					assert.strictEqual(
						yield* conflictReason(roles.setMemberRole(operator, ADMIN, toMember)),
						"last_admin",
					)
					const outsider = yield* Effect.flip(
						roles.setMemberRole(adminTenant, user("user_nobody"), toMember),
					)
					assert.instanceOf(outsider, RoleMemberNotFoundError)
					assert.deepStrictEqual(clerk.state.writes, [])
				}).pipe(Effect.provide(layer))
			}
		}),
	)
})

describe("RolesService concurrent and partial writes", () => {
	const twoAdmins: ReadonlyArray<FakeMember> = [
		{ userId: "user_admin", role: "org:admin" },
		{ userId: "user_bea", role: "org:admin" },
	]
	const bea = { ...adminTenant, userId: user("user_bea") }
	const toMember = { _tag: "BuiltIn", clerkKey: "org:member" } as const

	const demoteEachOther = Effect.gen(function* () {
		const roles = yield* RolesService
		return yield* Effect.all(
			[
				Effect.result(roles.setMemberRole(adminTenant, user("user_bea"), toMember)),
				Effect.result(roles.setMemberRole(bea, ADMIN, toMember)),
			],
			{ concurrency: 2 },
		)
	})

	it.effect("keeps an Admin when two admins demote each other at once", () =>
		Effect.gen(function* () {
			{
				const { layer, clerk } = setup([], twoAdmins)
				yield* Effect.gen(function* () {
					yield* demoteEachOther
					const admins = Arr.filter(
						["user_admin", "user_bea"],
						(id) => clerk.roleOf(id) === "org:admin",
					)
					assert.strictEqual(admins.length, 1)
				}).pipe(Effect.provide(layer))
			}
			{
				// without the org lock, the same two demotions leave no Admin
				const { layer, clerk } = setup([], twoAdmins, noLock)
				yield* Effect.gen(function* () {
					yield* demoteEachOther
					const admins = Arr.filter(
						["user_admin", "user_bea"],
						(id) => clerk.roleOf(id) === "org:admin",
					)
					assert.strictEqual(admins.length, 0)
				}).pipe(Effect.provide(layer))
			}
		}),
	)

	const narrowed: ReadonlyArray<Policy.Permission> = ["telemetry:read", "incidents:respond"]
	const narrow = new UpdateRoleRequest({
		namespaces: [],
		expectedUpdatedAt: 1,
		name: "On-call",
		description: "",
		permissions: narrowed,
	})

	it.live("narrows every other holder when Clerk refuses one, and says the save did not finish", () => {
		const { layer, clerk } = setup(
			[stored(ON_CALL, "On-call", onCallPermissions)],
			[onCallHolder("user_cat"), onCallHolder("user_dan"), onCallHolder("user_eve")],
		)
		clerk.state.refuseMetadataFor.add("user_dan")
		return Effect.gen(function* () {
			const error = yield* Effect.flip((yield* RolesService).update(adminTenant, ON_CALL, narrow))
			assert.instanceOf(error, RolesUnavailableError)
			assert.include(error.message, "1 of 3 members")
			assert.deepStrictEqual(
				clerk.customOf("user_cat")?.permissions,
				Policy.encodePermissions(narrowed),
			)
			assert.deepStrictEqual(
				clerk.customOf("user_eve")?.permissions,
				Policy.encodePermissions(narrowed),
			)
			assert.deepStrictEqual(
				clerk.customOf("user_dan")?.permissions,
				Policy.encodePermissions(onCallPermissions),
			)
		}).pipe(Effect.provide(layer))
	})

	// The membership was rewritten, then the credential sweep failed: the holder already carries
	// the role, so only a repeated save that demotes everyone again reaches them.
	it.live(
		"demotes a holder whose demotion failed after their membership was rewritten, on the next save",
		() => {
			const { layer, revocation } = setup(
				[stored(ON_CALL, "On-call", onCallPermissions)],
				[onCallHolder("user_cat"), onCallHolder("user_dan")],
			)
			revocation.failDemotionFor.add("user_dan")
			return Effect.gen(function* () {
				const roles = yield* RolesService
				const error = yield* Effect.flip(roles.update(adminTenant, ON_CALL, narrow))
				assert.instanceOf(error, RolesUnavailableError)
				assert.deepStrictEqual(
					Arr.map(revocation.demoted, (entry) => entry.userId),
					["user_cat"],
				)
				revocation.failDemotionFor.delete("user_dan")
				yield* roles.update(adminTenant, ON_CALL, narrow)
				assert.include(
					Arr.map(revocation.demoted, (entry) => entry.userId),
					"user_dan",
				)
			}).pipe(Effect.provide(layer))
		},
	)

	it.live(
		"finishes the holders when the same save is sent again, though the role's timestamp moved",
		() => {
			const { layer, clerk } = setup(
				[stored(ON_CALL, "On-call", onCallPermissions)],
				[onCallHolder("user_cat"), onCallHolder("user_dan")],
			)
			clerk.state.refuseMetadataFor.add("user_dan")
			return Effect.gen(function* () {
				const roles = yield* RolesService
				yield* Effect.flip(roles.update(adminTenant, ON_CALL, narrow))
				clerk.state.refuseMetadataFor.delete("user_dan")
				const { role } = yield* roles.update(adminTenant, ON_CALL, narrow)
				assert.deepStrictEqual(role.permissions, narrowed)
				assert.deepStrictEqual(
					clerk.customOf("user_dan")?.permissions,
					Policy.encodePermissions(narrowed),
				)
			}).pipe(Effect.provide(layer))
		},
	)
})

describe("RolesService.settleMembership", () => {
	const holding = (permissions: ReadonlyArray<Policy.Permission>) =>
		Policy.grantsOf([Policy.CUSTOM_ROLE_CLERK_KEY], permissions)
	const narrowed: ReadonlyArray<Policy.Permission> = ["telemetry:read", "incidents:respond"]

	it.effect("holds nothing, and clears the membership, when the role it names was deleted", () =>
		Effect.gen(function* () {
			{
				const { layer, clerk } = setup([], [onCallHolder("user_cat")])
				yield* Effect.gen(function* () {
					const held = yield* (yield* RolesService).settleMembership(ORG, user("user_cat"))
					assert.deepStrictEqual(held, { grants: holding([]) })
					assert.strictEqual(clerk.customOf("user_cat"), undefined)
				}).pipe(Effect.provide(layer))
			}
			{
				// holds the role's current codes, and rewrites the membership, when the role was narrowed
				const { layer, clerk } = setup(
					[stored(ON_CALL, "On-call", narrowed)],
					[onCallHolder("user_cat")],
				)
				yield* Effect.gen(function* () {
					const held = yield* (yield* RolesService).settleMembership(ORG, user("user_cat"))
					assert.deepStrictEqual(held, { grants: holding(narrowed) })
					assert.deepStrictEqual(
						clerk.customOf("user_cat")?.permissions,
						Policy.encodePermissions(narrowed),
					)
				}).pipe(Effect.provide(layer))
			}
			{
				// writes nothing for a membership that matches its role
				const { layer, clerk } = setup(
					[stored(ON_CALL, "On-call", onCallPermissions)],
					[onCallHolder("user_cat")],
				)
				yield* Effect.gen(function* () {
					const held = yield* (yield* RolesService).settleMembership(ORG, user("user_cat"))
					assert.deepStrictEqual(held, { grants: holding(onCallPermissions) })
					assert.deepStrictEqual(clerk.state.writes, [])
				}).pipe(Effect.provide(layer))
			}
		}),
	)

	// Clerk's events are not ordered: one naming the old role can arrive after the reassignment.
	it.effect("answers for the role the member moved to, and keeps it, when the old one was deleted", () =>
		Effect.gen(function* () {
			const { layer, clerk } = setup(
				[stored(ON_CALL, "On-call", onCallPermissions), stored(VIEWER, "Auditor", narrowed)],
				[
					{ userId: "user_admin", role: "org:admin" },
					onCallHolder("user_cat"),
					onCallHolder("user_dan"),
				],
			)
			yield* Effect.gen(function* () {
				const roles = yield* RolesService
				yield* roles.delete(adminTenant, ON_CALL, { _tag: "Custom", id: VIEWER })
				const held = yield* roles.settleMembership(ORG, user("user_cat"))
				assert.deepStrictEqual(held, { grants: holding(narrowed) })
				assert.strictEqual(clerk.customOf("user_cat")?.id, VIEWER)

				// Moved on to a built-in role, or gone from the organization.
				yield* roles.setMemberRole(adminTenant, user("user_dan"), {
					_tag: "BuiltIn",
					clerkKey: "org:member",
				})
				const writes = clerk.state.writes.length
				assert.deepStrictEqual(yield* roles.settleMembership(ORG, user("user_dan")), {
					grants: Policy.grantsOf(["org:member"]),
				})
				assert.deepStrictEqual(yield* roles.settleMembership(ORG, user("user_gone")), {
					grants: holding([]),
				})
				assert.strictEqual(clerk.state.writes.length, writes)
			}).pipe(Effect.provide(layer))
		}),
	)
})

describe("RolesService without Clerk", () => {
	const selfHosted = ConfigProvider.layer(
		ConfigProvider.fromUnknown({
			TINYBIRD_HOST: "https://api.tinybird.co",
			TINYBIRD_TOKEN: "test-token",
			MAPLE_AUTH_MODE: "self_hosted",
			MAPLE_ROOT_PASSWORD: "test-root-password",
			MAPLE_DEFAULT_ORG_ID: "default",
			MAPLE_APP_BASE_URL: "https://app.example.com",
			MAPLE_INGEST_KEY_ENCRYPTION_KEY: Buffer.alloc(32, 3).toString("base64"),
			MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "maple-test-lookup-secret",
		}),
	)

	it.effect("answers that roles need Clerk, for reads and writes alike", () => {
		const layer = Layer.effect(RolesService, RolesService.make).pipe(
			Layer.provide(Layer.mergeAll(ClerkRolesGateway.layer, recordingRevocation().layer, serialLock)),
			Layer.provide(Env.layer.pipe(Layer.provide(selfHosted))),
		)
		return Effect.gen(function* () {
			const roles = yield* RolesService
			const listed = yield* Effect.flip(roles.list(adminTenant))
			assert.instanceOf(listed, RolesUnavailableError)
			const created = yield* Effect.flip(
				roles.create(
					adminTenant,
					new CreateRoleRequest({ name: "On-call", permissions: ["telemetry:read"] }),
				),
			)
			assert.instanceOf(created, RolesUnavailableError)
		}).pipe(Effect.provide(layer))
	})
})
