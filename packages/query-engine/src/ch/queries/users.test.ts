import { describe, expect, it } from "@effect/vitest"
import { Array as Arr, String as Str } from "effect"
import { compileUnionUnsafe, compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import {
	hasUserSources,
	userDevicesQuery,
	userEventsQuery,
	userEventsSummaryQuery,
	userMcpSummaryQuery,
	userReplayProfileQuery,
	userServicesQuery,
	userVisitorIdsQuery,
	usersAnonymousVisitorsQuery,
	usersFacetsQuery,
	usersListQuery,
	usersGroupNamesQuery,
	usersMcpNamesQuery,
	usersMcpNameSearchQuery,
	usersSummaryQuery,
	type UsersScope,
} from "./users"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-06-24 04:00:00",
	endTime: "2026-06-25 06:00:00",
	activeSince: "2026-06-24 06:00:00",
}

const unscoped: UsersScope = {
	namespaces: [],
	services: [],
	serviceNamespaces: [
		["web", "storefront"],
		["api", "platform"],
	],
	mcpServices: ["mcp-server"],
}

const storefront: UsersScope = { ...unscoped, namespaces: ["storefront"], services: ["web"] }

const count = (sql: string, needle: string) => Str.split(sql, needle).length - 1

it("usersListQuery", () => {
	{
		// filters OrgId in every source
		const { sql } = compileUnsafe(usersListQuery(unscoped), params)
		expect.soft(sql).toContain("session_replays.OrgId = 'org_1'")
		expect.soft(sql).toContain("product_events.OrgId = 'org_1'")
		expect.soft(sql).toContain("traces.OrgId = 'org_1'")
		expect.soft(count(sql, "UNION ALL")).toBe(2)
	}
	{
		// scopes replays and events to the namespace's services, and spans to the namespace
		const { sql } = compileUnsafe(usersListQuery(storefront), params)
		expect.soft(sql).toContain("session_replays.ServiceName IN ('web')")
		expect.soft(sql).toContain("product_events.ServiceName IN ('web')")
		expect.soft(sql).toContain("traces.ResourceAttributes['service.namespace'] IN ('storefront')")
	}
	{
		// leaves the service sources unscoped when no namespace is in effect
		const { sql } = compileUnsafe(usersListQuery(unscoped), params)
		expect.soft(sql).not.toContain("session_replays.ServiceName IN")
		expect.soft(sql).not.toContain("product_events.ServiceName IN")
		expect.soft(sql).not.toContain("['service.namespace'] IN")
	}
	{
		// skips replays and events when a scoped namespace has no service
		const scope = { ...unscoped, namespaces: ["nowhere"], services: [] }
		const { sql } = compileUnsafe(usersListQuery(scope), params)
		expect.soft(sql).not.toContain("FROM session_replays")
		expect.soft(sql).not.toContain("FROM product_events")
		expect.soft(hasUserSources(scope)).toBe(true)
		expect.soft(hasUserSources({ ...scope, mcpServices: [] })).toBe(false)
	}
	{
		// searches the id, name and email case-insensitively after merging sources
		const { sql } = compileUnsafe(usersListQuery(unscoped, { search: "Ada_1" }), params)
		expect.soft(sql).toContain("positionCaseInsensitiveUTF8(signals.userId, 'Ada_1') > 0")
		expect
			.soft(sql)
			.toContain("positionCaseInsensitiveUTF8(argMax(signals.name, signals.nameAt), 'Ada_1') > 0")
		expect
			.soft(sql)
			.toContain("positionCaseInsensitiveUTF8(argMax(signals.email, signals.emailAt), 'Ada_1') > 0")
		expect.soft(sql).not.toContain("ILIKE")
	}
	{
		// reads spans and logs from the activity rollup in place of raw MCP spans
		const { sql } = compileUnsafe(usersListQuery({ ...storefront, activityRollup: true }), params)
		expect.soft(count(sql, "UNION ALL")).toBe(2)
		expect.soft(sql).not.toContain("FROM traces")
		expect.soft(sql).toContain("user_activity_hourly.OrgId = 'org_1'")
		expect.soft(sql).toContain("user_activity_hourly.ServiceNamespace IN ('storefront')")
		expect.soft(sql).toContain("toUInt64(sum(user_activity_hourly.FailedRequestCount)) AS errors")
		expect.soft(sql).toContain("toUInt64(sum(user_activity_hourly.RequestCount)) AS requests")
		expect
			.soft(sql)
			.toContain(
				"toUInt64(sumIf(user_activity_hourly.SpanCount, user_activity_hourly.ServiceName IN ('mcp-server'))) AS mcpSpans",
			)
		expect.soft(sql).toContain("sum(signals.spans) AS spans")
	}
	{
		// holds users under a namespace with no service when the rollup is read
		const scope = { ...unscoped, mcpServices: [], namespaces: ["x"], services: [] }
		expect.soft(hasUserSources(scope)).toBe(false)
		expect.soft(hasUserSources({ ...scope, activityRollup: true })).toBe(true)
	}
	{
		// keeps a browser event in scope through its session's service
		const { sql } = compileUnsafe(usersListQuery(storefront), params)
		expect
			.soft(sql)
			.toContain(
				"(product_events.ServiceName IN ('web') OR (product_events.ServiceName = '' AND product_events.SessionId IN (SELECT",
			)
	}
})

describe("a bounded directory page", () => {
	const rollup: UsersScope = { ...storefront, activityRollup: true }

	it("bounds the candidates to rows at or before the page's cursor", () => {
		const after = { lastSeen: "2026-06-25 05:30:00.000000001", userId: "u_b" }
		const { sql } = compileUnsafe(usersListQuery(rollup, { after }, 201, {}), params)
		expect(sql).toContain(`product_events.Timestamp <= '${after.lastSeen}'`)
		expect(sql).toContain(`user_activity_hourly.Hour <= toDateTime64('${after.lastSeen}', 9)`)
	})
})

it("usersFacetsQuery", () => {
	{
		// counts namespaces over its own scope and groups over the page's
		const { sql } = compileUnionUnsafe(usersFacetsQuery(storefront, unscoped), params)
		const [namespaces, groups] = Str.split(sql, "'namespace' AS facetType")
		expect.soft(groups).toContain("'group' AS facetType")
		expect.soft(groups).toContain("session_replays.ServiceName IN ('web')")
		expect.soft(namespaces).not.toContain("session_replays.ServiceName IN")
		expect.soft(count(sql, "product_events.OrgId = 'org_1'")).toBe(2)
	}
	{
		// skips the namespace facet under a pin
		const { sql } = compileUnionUnsafe(usersFacetsQuery(storefront), params)
		expect.soft(sql).not.toContain("'namespace' AS facetType")
	}
})

describe("usersSummaryQuery", () => {
	it("counts distinct users per flag over single rows, never one group per user", () => {
		const { sql } = compileUnsafe(usersSummaryQuery({ ...storefront, activityRollup: true }), params)
		expect(sql).toContain("uniq(rows.userId) AS identified")
		expect(sql).toContain("uniqIf(rows.userId, rows.at >= '2026-06-24 06:00:00') AS activeToday")
		expect(sql).toContain("uniqIf(rows.userId, rows.errors > 0) AS withErrors")
		expect(sql).toContain("product_events.OrgId = 'org_1'")
		expect(sql).toContain("FROM user_activity_hourly")
		expect(sql).not.toMatch(/GROUP BY userId/)
	})
})

describe("usersAnonymousVisitorsQuery", () => {
	it("keeps only visitors that never carried a user id, in scope", () => {
		const { sql } = compileUnsafe(usersAnonymousVisitorsQuery(storefront), params)
		expect(sql).toContain("HAVING sum(visitors.identified) = 0")
		expect(sql).toContain("session_replays.OrgId = 'org_1'")
		expect(sql).toContain("product_events.OrgId = 'org_1'")
		expect(sql).toContain("product_events.ServiceName IN ('web')")
	})
})

describe("one user's reads", () => {
	const userParams = { ...params, userId: "user_42" }

	it("filters OrgId and the exact user id in every read", () => {
		const sqls = [
			compileUnsafe(userReplayProfileQuery(unscoped), userParams).sql,
			compileUnsafe(userDevicesQuery(unscoped), userParams).sql,
			compileUnsafe(userEventsSummaryQuery(unscoped), userParams).sql,
			compileUnsafe(userEventsQuery(unscoped), userParams).sql,
			compileUnsafe(userMcpSummaryQuery(unscoped), userParams).sql,
			compileUnsafe(userServicesQuery(unscoped), userParams).sql,
			compileUnsafe(userVisitorIdsQuery(), userParams).sql,
		]
		Arr.forEach(sqls, (sql) => {
			expect.soft(sql).toMatch(/OrgId = 'org_1'/)
			expect.soft(sql).toContain("'user_42'")
		})

		// narrows replays and events to the scoped services and MCP spans to the namespace
		expect
			.soft(compileUnsafe(userEventsQuery(storefront), userParams).sql)
			.toContain("product_events.ServiceName IN ('web')")
		expect
			.soft(compileUnsafe(userReplayProfileQuery(storefront), userParams).sql)
			.toContain("session_replays.ServiceName IN ('web')")
		expect
			.soft(compileUnsafe(userMcpSummaryQuery(storefront), userParams).sql)
			.toContain("traces.ResourceAttributes['service.namespace'] IN ('storefront')")
	})
})

it("an event finds its session's replay by id, and says so when there is none", () => {
	const { sql } = compileUnsafe(userEventsQuery(unscoped), { ...params, userId: "user_42" })
	expect.soft(sql).not.toContain("LastActivityAt")
	expect.soft(sql).toMatch(/if\(.*session\.sessionId.* = '', 'false', .*session\.recorded/)
})

describe("a namespace no service resolves to", () => {
	const ghost: UsersScope = { ...unscoped, namespaces: ["ghost"], services: [], mcpServices: ["maple-ai"] }

	it("reads no replays or events instead of emitting an empty IN list", () => {
		{
			const { sql } = compileUnsafe(usersAnonymousVisitorsQuery(ghost), params)
			expect.soft(sql).not.toContain("IN ()")
			expect.soft(sql).toContain("1 = 0")
		}
		{
			// reads MCP-only names within the namespace scope
			const scoped = compileUnsafe(
				usersMcpNamesQuery(["maple-ai"], ["user_42"], ["storefront"]),
				params,
			).sql
			expect.soft(scoped).toContain("traces.ResourceAttributes['service.namespace'] IN ('storefront')")
			const unscopedSql = compileUnsafe(usersMcpNamesQuery(["maple-ai"], ["user_42"]), params).sql
			expect.soft(unscopedSql).not.toContain("service.namespace")
		}
		{
			// names only the asked groups, from named replay rows in the org and window
			const sql = compileUnsafe(usersGroupNamesQuery(["grp_acme", "grp_globex"]), params).sql
			expect.soft(sql).toContain("session_replays.OrgId = 'org_1'")
			expect.soft(sql).toContain("session_replays.GroupId IN ('grp_acme', 'grp_globex')")
			expect.soft(sql).toContain("session_replays.GroupName != ''")
			expect
				.soft(sql)
				.toContain(
					"argMax(session_replays.GroupName, tuple(session_replays.StartTime, session_replays.Version))",
				)
			expect.soft(sql).not.toContain("session_replays.ServiceName IN")
			const scoped = compileUnsafe(usersGroupNamesQuery(["grp_acme"], storefront), params).sql
			expect.soft(scoped).toContain("session_replays.ServiceName IN ('web')")
			expect.soft(sql).toContain("LIMIT 2")
			expect.soft(compileUnsafe(usersGroupNamesQuery([]), params).sql).toContain("1 = 0")
		}
		{
			// searches MCP names and emails in the org, window, MCP servers and namespace scope
			const scoped = compileUnsafe(
				usersMcpNameSearchQuery(["maple-ai"], "Ada", ["storefront"]),
				params,
			).sql
			expect.soft(scoped).toContain("traces.OrgId = 'org_1'")
			expect.soft(scoped).toContain("traces.Timestamp >= ")
			expect.soft(scoped).toContain("traces.Timestamp <= ")
			expect.soft(scoped).toContain("traces.ServiceName IN ('maple-ai')")
			expect
				.soft(scoped)
				.toContain("positionCaseInsensitiveUTF8(traces.SpanAttributes['user.name'], 'Ada') > 0")
			expect
				.soft(scoped)
				.toContain("positionCaseInsensitiveUTF8(traces.SpanAttributes['user.email'], 'Ada') > 0")
			expect.soft(scoped).toContain("traces.ResourceAttributes['service.namespace'] IN ('storefront')")
			expect.soft(scoped).not.toContain("ILIKE")
			const unscopedSql = compileUnsafe(usersMcpNameSearchQuery(["maple-ai"], "Ada"), params).sql
			expect.soft(unscopedSql).not.toContain("service.namespace")
		}
		{
			// matches no MCP user when no MCP server is in scope
			const { sql } = compileUnsafe(usersMcpNameSearchQuery([], "Ada"), params)
			expect.soft(sql).toContain("1 = 0")
		}
	})
})
