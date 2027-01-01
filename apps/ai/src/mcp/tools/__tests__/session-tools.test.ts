import { describe, expect, it } from "@effect/vitest"
import * as Policy from "@maple/domain/policy"
import { OrgId, UserId, type TenantContext } from "@maple/domain/http"
import { WarehouseQueryService } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { makeWarehouseServiceStub } from "@maple/backend-core/warehouse/warehouse-test-support"
import { compiledQueryOf } from "@maple/query-engine/execution"
import { Context, DateTime, Effect, Schema } from "effect"
import { CurrentMcpTenant } from "../../tenant"
import { executeRegisteredMcpToolUnscoped } from "../registry"

const TENANT: TenantContext = {
	orgId: Schema.decodeSync(OrgId)("org_session_tools"),
	userId: Schema.decodeSync(UserId)("user_session_tools"),
	roles: [],
	permissions: Policy.grantsOf(["org:admin"]),
	authMode: "self_hosted",
}

// The registry's requirements name every tool's services; these tools reach only the warehouse.
const withoutUnreachedServices = <A, E, R>(effect: Effect.Effect<A, E, R>): Effect.Effect<A, E> =>
	Effect.provide(effect, Context.makeUnsafe<R>(new Map()))

const event = {
	timestamp: DateTime.makeUnsafe(10_000),
	type: "navigation",
	url: "https://app.example.com",
	traceId: "",
	level: "",
	message: "",
	targetSelector: "",
	targetText: "",
	netMethod: "",
	netUrl: "",
	netStatus: 0,
	netDurationMs: 0,
}

const session = {
	sessionId: "sess_1",
	startTime: DateTime.makeUnsafe(10_000),
	endTime: null,
	durationMs: 60_000,
	status: "ended",
	lastActivityAt: null,
	userId: "",
	userName: "Ada",
	userEmail: "",
	groupId: "",
	groupName: "",
	visitorId: "",
	utmSource: "",
	entryPath: "/",
	urlInitial: "https://app.example.com",
	browserName: "Chrome",
	osName: "macOS",
	deviceType: "desktop",
	country: "DE",
	serviceName: "web",
	pageViews: 1,
	clickCount: 1,
	errorCount: 0,
	traceCount: 0,
	recorded: "true",
	quality: "engaged",
	visitorIsNew: 0,
}

/** Runs a tool over a warehouse that answers every query with `rows`, recording its SQL. */
const call = (name: string, params: unknown, rows: ReadonlyArray<unknown> = [], sql: Array<string> = []) =>
	executeRegisteredMcpToolUnscoped(name, params, "mcp").pipe(
		Effect.provideService(CurrentMcpTenant, TENANT),
		Effect.provideService(
			WarehouseQueryService,
			makeWarehouseServiceStub({
				asExecutor: ({ orgId }) => ({
					orgId,
					query: () => Effect.die("unused"),
					compiledQuery: (query) =>
						Effect.sync(() => {
							sql.push(compiledQueryOf(query).sql)
							return rows as never
						}),
					compiledQueryFirst: () => Effect.succeedNone,
				}),
			}),
		),
		withoutUnreachedServices,
	)

describe("search_sessions", () => {
	it.effect("holds has_errors apart from the other in-session filters", () =>
		Effect.gen(function* () {
			const sql: Array<string> = []
			yield* call("search_sessions", { has_errors: true, http_status_min: 500 }, [], sql)
			expect(sql[0]).toMatch(/NetStatus >= 500 OR [^)]*Type = 'error'/)

			const alone: Array<string> = []
			yield* call("search_sessions", { has_errors: true }, [], alone)
			expect(alone[0]).toContain("Type = 'error'")
			expect(alone[0]).not.toContain("HAVING")
		}),
	)

	it.effect("reports the recorded errors of a session whose SDK counted none", () =>
		Effect.gen(function* () {
			const result = yield* call("search_sessions", { has_errors: true, http_status_min: 500 }, [
				{ ...session, errorCount: 0, matchCount: 2, errorEventCount: 3 },
			])
			expect(result.structuredContent).toMatchObject({ sessions: [{ errorCount: 3, matchCount: 2 }] })
			expect(result.content[0]?.text).toMatch(/\| 3 \| engaged \| [^|]+ \| 2 \|/)
		}),
	)
})

describe("the offset cap", () => {
	it.effect("ends paging instead of offering the same page again", () =>
		Effect.gen(function* () {
			const last = yield* call(
				"get_session_transcript",
				{ session_id: "sess_1", offset: 10_000, limit: 1 },
				[event, event],
			)
			expect(last.structuredContent).toMatchObject({ pagination: { offset: 10_000, hasMore: true } })
			expect(last.structuredContent).not.toHaveProperty("pagination.nextOffset")
			expect(last.content[0]?.text).toContain("Paging limit reached. Narrow")

			const earlier = yield* call(
				"get_session_transcript",
				{ session_id: "sess_1", offset: 9_999, limit: 1 },
				[event, event],
			)
			expect(earlier.structuredContent).toMatchObject({ pagination: { nextOffset: 10_000 } })
		}),
	)
})
