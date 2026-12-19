/**
 * Who a turn acts as.
 *
 * The tenant a connector turn arrives with carries a placeholder user id that no user row stands
 * behind, so the turn resolves the connector's own agent actor before it runs anything. Everything
 * that asks "who did this" — the audit log, an issue claim, a comment — reads that pin.
 */
import { assert, describe, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Effect, Layer, Schema } from "effect"
import type { ChatTurnOrigin } from "@maple/domain/chat-session"
import { ErrorPersistenceError, type TenantContext } from "@maple/domain/http"
import { ActorId, OrgId, UserId } from "@maple/primitives"
import { useFreshTestDb } from "@maple/backend/testing/test-pglite"
import { ErrorActorsService } from "@maple/backend/services/errors/ErrorActorsService"
import { AuthorizationUnavailableError } from "@maple/domain/http"
import { RoleName } from "@maple/primitives"
import { OrgMembershipService } from "@maple/backend/services/auth/OrgMembershipService"
import { Logger, Option } from "effect"
import { probeFollowUpTenant, turnTenant, turnStarterOf, withConnectorActor } from "./turn-actor"

const ORG = Schema.decodeSync(OrgId)("org_turn_actor_test")
const PLACEHOLDER_USER = Schema.decodeSync(UserId)("chat-connector")
const PINNED_ACTOR = Schema.decodeSync(ActorId)("00000000-0000-4000-8000-00000000beef")
const freshDb = useFreshTestDb()

const makeLayer = () => ErrorActorsService.layer.pipe(Layer.provide(freshDb().layer))

const CONNECTOR_ORIGIN: ChatTurnOrigin = {
	kind: "connector",
	connectorId: "testchat",
	workspaceId: "w1",
	externalUserId: "u-1",
	displayName: "Ada",
}

const tenant: TenantContext = {
	orgId: ORG,
	userId: PLACEHOLDER_USER,
	roles: [],
	permissions: Policy.grantsOf([]),
	authMode: "self_hosted",
	turnOrigin: CONNECTOR_ORIGIN,
}

const die = () => Effect.die("not reached in this test")

/** A database that cannot answer: the turn still has to run. */
const unavailableActors = Layer.succeed(ErrorActorsService, {
	registerAgent: die,
	listAgents: die,
	lookupActor: die,
	ensureUserActor: die,
	ensureSystemActor: die,
	ensureAgentActor: () => Effect.fail(new ErrorPersistenceError({ message: "actors table unavailable" })),
	touchActor: die,
	collectActorDocs: die,
	findOwnedAgentActor: die,
})

it.effect("withConnectorActor", () =>
	Effect.gen(function* () {
		// pins one agent actor per org and connector, reused across turns
		yield* Effect.gen(function* () {
			const first = yield* withConnectorActor(tenant, CONNECTOR_ORIGIN)
			const second = yield* withConnectorActor(tenant, CONNECTOR_ORIGIN)
			assert.isDefined(first.actorId)
			assert.strictEqual(first.actorId, second.actorId)

			const actors = yield* ErrorActorsService
			const doc = yield* actors.lookupActor(ORG, first.actorId)
			assert.strictEqual(doc.type, "agent")
			assert.strictEqual(doc.agentName, "chat-connector-testchat")
			// No Maple user is behind a connector turn, so none is recorded as one.
			assert.strictEqual(doc.userId, null)

			// A second connector in the same org is a second identity, which is why the
			// name is derived from the connector rather than fixed.
			const other = yield* withConnectorActor(tenant, { ...CONNECTOR_ORIGIN, connectorId: "otherchat" })
			assert.notStrictEqual(other.actorId, first.actorId)
		}).pipe(Effect.provide(makeLayer()))

		// answers the turn unpinned when the actor row cannot be read
		yield* Effect.gen(function* () {
			const resolved = yield* withConnectorActor(tenant, CONNECTOR_ORIGIN)
			// No actor, but the turn ran: the entry still names the connector from its origin.
			assert.isUndefined(resolved.actorId)
		}).pipe(Effect.provide(unavailableActors))

		// mints nothing for an app turn or an unattended pass, and keeps their own actor
		yield* Effect.gen(function* () {
			const pinned = { ...tenant, actorId: PINNED_ACTOR }
			assert.strictEqual((yield* withConnectorActor(pinned, { kind: "app" })).actorId, PINNED_ACTOR)
			assert.strictEqual(
				(yield* withConnectorActor(pinned, { kind: "autonomous" })).actorId,
				PINNED_ACTOR,
			)
			assert.isUndefined((yield* withConnectorActor(tenant, { kind: "app" })).actorId)

			const actors = yield* ErrorActorsService
			const agents = yield* actors.listAgents(ORG)
			assert.strictEqual(agents.actors.length, 0)
		}).pipe(Effect.provide(makeLayer()))
	}),
)

const role = Schema.decodeSync(RoleName)
const STARTER = Schema.decodeSync(UserId)("user_starter")

/** A directory where the starter holds the role `now`, has left (`gone`) or cannot be read (`unavailable`). */
const memberships = (
	now: string,
	directory: "clerk" | "none" = "clerk",
	custom: Policy.Grants = [],
	namespaces?: ReadonlyArray<string>,
) =>
	Layer.mock(OrgMembershipService)({
		directory,
		currentMembership: () =>
			now === "unavailable"
				? Effect.fail(new AuthorizationUnavailableError({ message: "directory down" }))
				: Effect.succeed(
						now === "gone"
							? Option.none()
							: Option.some({
									id: "membership",
									namespaces,
									grants: now === "org:custom" ? custom : Policy.grantsOf([now]),
								}),
					),
		verify: (_userId, orgId) =>
			now === "unavailable"
				? Effect.fail(new AuthorizationUnavailableError({ message: "directory down" }))
				: Effect.succeed(
						now === "gone"
							? Option.none()
							: Option.some({ orgId, role: role(now), customPermissions: custom }),
					),
	})

it.effect("rechecks probe evidence access without widening the approval after eviction", () =>
	Effect.gen(function* () {
		const permissions = [
			"telemetry:read",
			"probes:read",
			"probes:manage",
			"ai:act",
			"ai:ask",
			"investigations:run",
		] as const
		const check = probeFollowUpTenant({ ...tenant, permissions }, { kind: "app" })
		for (const now of ["gone", "unavailable", "org:member"]) {
			const refusal = yield* check.pipe(Effect.provide(memberships(now)), Effect.flip)
			assert.strictEqual(refusal._tag, "@maple/ai/LinkedUserNotPermitted")
		}
		const revoked = Arr.filter(permissions, (permission) => permission !== "telemetry:read")
		const denial = yield* check.pipe(
			Effect.provide(memberships("org:custom", "clerk", revoked)),
			Effect.flip,
		)
		assert.strictEqual(denial.reason, "not_permitted")
		// Even a directory response retaining all named grants cannot widen a scoped role.
		const limited = yield* check.pipe(
			Effect.provide(memberships("org:custom", "clerk", permissions, ["checkout"])),
			Effect.flip,
		)
		assert.strictEqual(limited.reason, "not_permitted")
		const promoted = yield* check.pipe(Effect.provide(memberships("org:admin")))
		assert.deepStrictEqual(promoted.permissions, permissions)
		const local = yield* check.pipe(Effect.provide(memberships("unavailable", "none")))
		assert.deepStrictEqual(local.permissions, permissions)
	}),
)

/** A person answering for a pass, holding `permissions`. */
const person = (roles: ReadonlyArray<string>, permissions: Policy.Grants) =>
	({ kind: "person", roles: Arr.map(roles, (name) => role(name)), permissions }) as const

/** Who answers when nobody can be named or confirmed: a person holding nothing. */
const NOBODY = { kind: "person", roles: [], permissions: [] } as const

const startedBy = (
	roles: ReadonlyArray<string>,
	named: "named" | "unnamed" = "named",
	scopes: "reads data sources" | "cannot read data sources" = "reads data sources",
) =>
	({
		kind: "autonomous",
		startedBy: {
			kind: "person",
			...(named === "named" ? { userId: STARTER } : undefined),
			roles,
			mayReadDataSources: scopes === "reads data sources",
		},
	}) satisfies ChatTurnOrigin

it.effect("turnStarterOf", () =>
	Effect.gen(function* () {
		// gives a person what they hold now, not what they started with
		yield* Effect.gen(function* () {
			const demoted = yield* turnStarterOf(ORG, startedBy(["org:admin"]))
			assert.deepStrictEqual(demoted, person(["org:member"], Policy.grantsOf(["org:member"])))
		}).pipe(Effect.provide(memberships("org:member")))

		// keeps a credential that was held below its owner's role where it was
		yield* Effect.gen(function* () {
			const pinned = yield* turnStarterOf(ORG, startedBy(["org:member"]))
			assert.deepStrictEqual(pinned, person(["org:admin"], Policy.grantsOf(["org:member"])))
		}).pipe(Effect.provide(memberships("org:admin")))

		// holds only what a custom role holds now and the credential held when it started
		yield* Effect.gen(function* () {
			const starter = yield* turnStarterOf(ORG, {
				kind: "autonomous",
				startedBy: {
					kind: "person",
					userId: STARTER,
					roles: ["org:custom"],
					permissions: ["telemetry:read", "data_sources:query", "alerts:manage"],
					mayReadDataSources: true,
				},
			})
			assert.deepStrictEqual(starter, person(["org:custom"], ["telemetry:read", "data_sources:query"]))
		}).pipe(Effect.provide(memberships("org:custom", "clerk", ["telemetry:read", "data_sources:query"])))
	}),
)

describe("turnStarterOf and what the starter's credential could reach", () => {
	it.effect("answers as nobody for a credential whose scopes did not reach data sources", () =>
		Effect.gen(function* () {
			const scoped = yield* turnStarterOf(
				ORG,
				startedBy(["org:engineer"], "named", "cannot read data sources"),
			)
			// A start recorded before the flag existed carries none, and reads the same.
			const unrecorded = yield* turnStarterOf(ORG, {
				kind: "autonomous",
				startedBy: { kind: "person", userId: STARTER, roles: ["org:engineer"] },
			})
			assert.deepStrictEqual([scoped, unrecorded], [NOBODY, NOBODY])
		}).pipe(Effect.provide(memberships("org:engineer"))),
	)
})

describe("turnStarterOf on a deployment with no membership directory", () => {
	const captured = () => {
		const warnings: Array<string> = []
		const layer = Logger.layer([
			Logger.make(({ message, logLevel }) => {
				if (logLevel === "Warn") warnings.push(String(message))
			}),
		])
		return { warnings, layer }
	}

	it.effect(
		"takes what the credential held as it is, and warns about nothing and still holds the scope flag there",
		() =>
			Effect.gen(function* () {
				{
					const logs = captured()
					yield* Effect.gen(function* () {
						const starter = yield* turnStarterOf(ORG, startedBy(["org:engineer"]))
						const unnamed = yield* turnStarterOf(ORG, startedBy(["org:admin"], "unnamed"))
						assert.deepStrictEqual(
							[starter, unnamed],
							[
								person(["org:engineer"], Policy.grantsOf(["org:engineer"])),
								person(["org:admin"], Policy.grantsOf(["org:admin"])),
							],
						)
						assert.deepStrictEqual(logs.warnings, [])
					}).pipe(Effect.provide(Layer.merge(memberships("unavailable", "none"), logs.layer)))
				}

				yield* Effect.gen(function* () {
					const scoped = yield* turnStarterOf(
						ORG,
						startedBy(["org:engineer"], "named", "cannot read data sources"),
					)
					assert.deepStrictEqual(scoped, NOBODY)
				}).pipe(Effect.provide(memberships("unavailable", "none")))
			}),
	)
})

describe("turnTenant for an unattended pass", () => {
	it.effect("resolves probe read separately from data source access without granting changes", () =>
		Effect.gen(function* () {
			const base = startedBy(["org:admin"], "named", "cannot read data sources")
			const origin = { ...base, startedBy: { ...base.startedBy, mayReadProbes: true } }
			const resolved = yield* turnTenant(tenant, origin, true)
			assert.deepStrictEqual(resolved.turnStarter, NOBODY)
			assert.isTrue(Policy.can(resolved.permissions, "probes:read"))
			assert.isFalse(Policy.can(resolved.permissions, "probes:manage"))
			assert.isFalse(Policy.can((yield* turnTenant(tenant, base, true)).permissions, "probes:read"))
			assert.isFalse(Policy.can((yield* turnTenant(tenant, origin)).permissions, "probes:read"))
			const demoted = yield* turnTenant(tenant, origin, true).pipe(
				Effect.provide(memberships("org:member")),
			)
			assert.isFalse(Policy.can(demoted.permissions, "probes:read"))
		}).pipe(Effect.provide(Layer.merge(memberships("org:admin"), unavailableActors))),
	)
})
