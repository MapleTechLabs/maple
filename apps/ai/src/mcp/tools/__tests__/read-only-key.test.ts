import { afterEach, describe, expect, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Context, Effect, Layer, Option, Result, Schema } from "effect"
import { OrgId, RoleName, UserId, type TenantContext } from "@maple/domain/http"

import { INVESTIGATION_READ_FAMILIES } from "@maple/domain/http/v2"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend-testing/test-pglite"
import { AlertDestinationsService } from "@maple/backend-notifications/AlertDestinationsService"
import { ErrorPolicyService } from "@maple/backend-errors/ErrorPolicyService"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped, mapleToolCatalog } from "../registry"
import { FEEDBACK_TOOL, refusalFor } from "../types"

const createdDbs: TestDb[] = []
afterEach(() => cleanupTestDbs(createdDbs))

const tenant = (readOnly: boolean, scopes?: ReadonlyArray<string>, role = "root"): TenantContext => ({
	orgId: Schema.decodeSync(OrgId)("org_read_only_key"),
	userId: Schema.decodeSync(UserId)("user_read_only_key"),
	roles: [Schema.decodeSync(RoleName)(role)],
	permissions: Policy.grantsOf([Schema.decodeSync(RoleName)(role)]),
	authMode: "self_hosted",
	...(readOnly ? { readOnly: true as const } : undefined),
	...Option.match(Option.fromUndefinedOr(scopes), {
		onNone: () => undefined,
		onSome: (scopes) => ({ scopes }),
	}),
})

const makeLayer = (readOnly: boolean, scopes?: ReadonlyArray<string>, role?: string) => {
	const database = createTestDb(createdDbs).layer
	return Layer.mergeAll(
		ErrorPolicyService.layer.pipe(Layer.provide(database)),
		database,
		Layer.succeed(CurrentMcpTenant, tenant(readOnly, scopes, role)),
		Layer.succeed(AlertDestinationsService, {
			listDestinations: () => Effect.succeed({ destinations: [] }),
		} as never),
	)
}

// The registry's requirements name every tool's services; these tools reach only the ones above.
const withoutUnreachedServices = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E> =>
	Effect.provide(effect, Context.makeUnsafe<R>(new Map()))

const call = (name: string, params: unknown) =>
	executeRegisteredMcpToolUnscoped(name, params, "mcp").pipe(Effect.result, withoutUnreachedServices)

const updatePolicy = { min_occurrence_count: 2 }

it.effect("read-only API key over MCP", () =>
	Effect.gen(function* () {
		// previews a dashboard with no persistence or warehouse services
		yield* Effect.gen(function* () {
			const result = yield* call("preview_dashboard", {
				name: "Checkout",
				widgets: JSON.stringify([{ title: "Requests", source: "traces", metric: "count" }]),
			})
			expect(Result.isSuccess(result)).toBe(true)
			if (Result.isSuccess(result)) {
				expect(result.success.structuredContent).toMatchObject({
					draft: { name: "Checkout", widgets: [{ display: { title: "Requests" } }] },
				})
				expect(result.success.content[0]?.text).toContain("nothing was saved")
			}
		}).pipe(Effect.provideService(CurrentMcpTenant, tenant(true)))

		// refuses a tool that changes data, naming the tool
		yield* Effect.gen(function* () {
			const result = yield* call("update_error_notification_policy", updatePolicy)
			expect(Result.isFailure(result)).toBe(true)
			if (Result.isFailure(result)) {
				expect(result.failure).toMatchObject({
					_tag: "@maple/mcp/errors/McpAuthInvalidError",
					reason: "insufficient_scope",
				})
				expect(result.failure.message).toContain("update_error_notification_policy")
			}
		}).pipe(Effect.provide(makeLayer(true)))

		// lets a full-access key change data
		yield* Effect.gen(function* () {
			const result = yield* call("update_error_notification_policy", updatePolicy)
			expect(Result.isSuccess(result)).toBe(true)
		}).pipe(Effect.provide(makeLayer(false)))
	}),
)

describe("a key that writes only some families over MCP", () => {
	const readAll = Arr.map(INVESTIGATION_READ_FAMILIES, (family) => `${family}:read`)
	/** Every tool that changes data, a family as each of its actions. */
	const writes = Arr.flatMap(
		mapleToolCatalog,
		(
			definition,
		): ReadonlyArray<{
			readonly name: string
			readonly args: object
			readonly scopeFamily: string | ReadonlyArray<string> | undefined
		}> =>
			// The keys call over the public transport, where only public tools exist.
			definition.hints.readOnly || definition.name === FEEDBACK_TOOL || definition.audience !== "public"
				? []
				: definition.actions === undefined
					? [{ name: definition.name, args: {}, scopeFamily: definition.scopeFamily }]
					: Arr.map(definition.actions, (entry) => ({
							name: definition.name,
							args: { action: entry.action },
							scopeFamily: entry.scopeFamily,
						})),
	)
	const refusedForScope = (
		write: { readonly name: string; readonly args: object },
		scopes: ReadonlyArray<string>,
	) =>
		call(write.name, write.args).pipe(
			Effect.provideService(CurrentMcpTenant, tenant(false, scopes)),
			Effect.map(
				(result) =>
					Result.isFailure(result) &&
					"reason" in result.failure &&
					result.failure.reason === "insufficient_scope",
			),
			// A call let through dies on the services this test leaves out.
			Effect.catchDefect(() => Effect.succeed(false)),
		)

	it.effect("is refused every write outside them, a tool that names no family included", () =>
		Effect.gen(function* () {
			const families = Arr.dedupe([
				...INVESTIGATION_READ_FAMILIES,
				...Arr.flatMap(writes, (write) => Arr.ensure(write.scopeFamily ?? [])),
			])
			const passed = yield* Effect.filter(writes, (write) => {
				const [own = "dashboards"] = Arr.ensure(write.scopeFamily ?? [])
				const others = Arr.filter(families, (family) => family !== own)
				return refusedForScope(write, [
					...readAll,
					`${own}:read`,
					...Arr.map(others, (family) => `${family}:write`),
				]).pipe(Effect.map((refused) => !refused))
			})
			expect(passed).toEqual([])
		}),
	)

	it.effect("reaches the writes of a family it holds", () =>
		Effect.gen(function* () {
			const own = Arr.filter(writes, (write) => write.scopeFamily !== undefined)
			expect(own.length).toBeGreaterThan(0)
			const refused = yield* Effect.filter(own, (write) =>
				refusedForScope(write, [
					...readAll,
					...Arr.map(Arr.ensure(write.scopeFamily ?? []), (family) => `${family}:write`),
				]),
			)
			expect(refused).toEqual([])
		}),
	)
})

describe("an analyst over MCP", () => {
	// A layer per test: each owns a database that `afterEach` removes.
	const analyst = () => makeLayer(false, undefined, "org:analyst")

	it.effect("refuses a tool that changes data and says which permission it needs", () =>
		Effect.gen(function* () {
			const result = yield* call("update_error_notification_policy", updatePolicy)
			expect(Result.isFailure(result)).toBe(true)
			if (Result.isFailure(result)) {
				expect(result.failure).toMatchObject({
					_tag: "@maple/mcp/errors/McpAuthInvalidError",
					reason: "insufficient_permission",
					message: Policy.denialFor("error_policy:manage").message,
				})
			}
		}).pipe(Effect.provide(analyst())),
	)
})

describe("what an analyst may change over MCP", () => {
	const changing = Arr.filter(mapleToolCatalog, (definition) => !definition.hints.readOnly)
	const analystGrants = Policy.grantsOf(["org:analyst"])
	const toolOf = (definition: (typeof changing)[number]) => ({
		name: definition.name,
		permission: definition.permission,
		readOnly: definition.hints.readOnly,
	})
	const openTo = (caller: Parameters<typeof refusalFor>[0]) =>
		Arr.map(
			Arr.filter(changing, (definition) => refusalFor(caller, toolOf(definition)) === undefined),
			(definition) => definition.name,
		).sort()

	it("is the dashboard tools, onboarding setup and Maple's feedback channel, out of every tool that changes data", () => {
		expect
			.soft(openTo({ permissions: analystGrants }))
			.toEqual(
				[
					"add_dashboard_widget",
					"create_dashboard",
					"delete_dashboard",
					"remove_dashboard_widget",
					"reorder_dashboard_widgets",
					"replace_dashboard_widgets",
					"update_dashboard",
					"update_dashboard_widget",
					"get_ingest_setup",
					"onboarding_status_update",
					FEEDBACK_TOOL,
				].sort(),
			)

		// is only the feedback channel when their key is read-only
		expect.soft(openTo({ permissions: analystGrants, readOnly: true })).toEqual([FEEDBACK_TOOL])
		const createDashboard = Arr.findFirst(
			changing,
			(definition) => definition.name === "create_dashboard",
		)
		expect
			.soft(
				Option.map(createDashboard, (definition) =>
					refusalFor({ permissions: analystGrants, readOnly: true }, toolOf(definition)),
				),
			)
			.toEqual(Option.some({ _tag: "read_only_key" }))
	})
})
