import { afterEach, describe, expect, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { Array as Arr, Context, Effect, Layer, Option, Result, Schema } from "effect"
import { OrgId, RoleName, UserId, type TenantContext } from "@maple/domain/http"
import { INVESTIGATION_READ_FAMILIES } from "@maple/domain/http/v2"
import { cleanupTestDbs, createTestDb, type TestDb } from "@maple/backend/testing/test-pglite"
import { AlertDestinationsService } from "@maple/backend/services/alerts/AlertDestinationsService"
import { ErrorPolicyService } from "@maple/backend/services/errors/ErrorPolicyService"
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
	...(scopes === undefined ? undefined : { scopes }),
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

describe("read-only API key over MCP", () => {
	it.effect("previews a dashboard with no persistence or warehouse services", () =>
		Effect.gen(function* () {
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
		}).pipe(Effect.provideService(CurrentMcpTenant, tenant(true))),
	)

	it.effect("keeps section and tab membership on dashboard previews", () =>
		Effect.gen(function* () {
			const sections = [{ id: "s1", title: "Checkout", tabs: [{ id: "t1", title: "API" }] }]
			const result = yield* call("preview_dashboard", {
				name: "Services",
				dashboard_json: JSON.stringify({
					name: "Services",
					timeRange: { type: "relative", value: "12h" },
					sections,
					widgets: [
						{
							id: "w1",
							sectionId: "s1",
							tabId: "t1",
							visualization: "stat",
							dataSource: { kind: "raw_sql", sql: "SELECT 1" },
							display: {},
							layout: { x: 0, y: 0, w: 3, h: 4 },
						},
					],
				}),
			})
			expect(Result.isSuccess(result)).toBe(true)
			if (Result.isSuccess(result))
				expect(result.success.structuredContent).toMatchObject({
					draft: { sections, widgets: [{ sectionId: "s1", tabId: "t1" }] },
				})
		}).pipe(Effect.provideService(CurrentMcpTenant, tenant(true))),
	)

	it.effect("runs read tools", () =>
		Effect.gen(function* () {
			const result = yield* call("get_error_notification_policy", {})
			expect(Result.isSuccess(result)).toBe(true)
		}).pipe(Effect.provide(makeLayer(true))),
	)

	it.effect("refuses a tool that changes data, naming the tool", () =>
		Effect.gen(function* () {
			const result = yield* call("update_error_notification_policy", updatePolicy)
			expect(Result.isFailure(result)).toBe(true)
			if (Result.isFailure(result)) {
				expect(result.failure).toMatchObject({
					_tag: "@maple/mcp/errors/McpAuthInvalidError",
					reason: "insufficient_scope",
				})
				expect(result.failure.message).toContain("update_error_notification_policy")
			}
		}).pipe(Effect.provide(makeLayer(true))),
	)

	it.effect("lets a full-access key change data", () =>
		Effect.gen(function* () {
			const result = yield* call("update_error_notification_policy", updatePolicy)
			expect(Result.isSuccess(result)).toBe(true)
		}).pipe(Effect.provide(makeLayer(false))),
	)
})

describe("an analyst over MCP", () => {
	// A layer per test: each owns a database that `afterEach` removes.
	const analyst = () => makeLayer(false, undefined, "org:analyst")

	it.effect("runs read tools", () =>
		Effect.gen(function* () {
			const result = yield* call("get_error_notification_policy", {})
			expect(Result.isSuccess(result)).toBe(true)
		}).pipe(Effect.provide(analyst())),
	)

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
		expect(openTo({ permissions: analystGrants })).toEqual(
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
	})

	it("is only the feedback channel when their key is read-only", () => {
		expect(openTo({ permissions: analystGrants, readOnly: true })).toEqual([FEEDBACK_TOOL])
		const createDashboard = Arr.findFirst(
			changing,
			(definition) => definition.name === "create_dashboard",
		)
		expect(
			Option.map(createDashboard, (definition) =>
				refusalFor({ permissions: analystGrants, readOnly: true }, toolOf(definition)),
			),
		).toEqual(Option.some({ _tag: "read_only_key" }))
	})
})

describe("a scoped key without users:read over MCP", () => {
	const scopes = Arr.map(INVESTIGATION_READ_FAMILIES, (family) => `${family}:write`)

	it.effect("still runs tools outside the users family", () =>
		Effect.gen(function* () {
			const read = yield* call("get_error_notification_policy", {})
			const write = yield* call("update_error_notification_policy", updatePolicy)
			expect(Result.isSuccess(read)).toBe(true)
			expect(Result.isSuccess(write)).toBe(true)
		}).pipe(Effect.provide(makeLayer(false, scopes))),
	)
})
