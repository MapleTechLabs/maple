import { describe, expect, it } from "vitest"
import { Array as Arr } from "effect"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import {
	userActivityCoverageQuery,
	issueAffectedUserCountQuery,
	issueAffectedUsersQuery,
	userIssuesQuery,
	userActivitySlicesQuery,
	userActivitySummaryQuery,
	userActivityDaysQuery,
	userActivityTotalsQuery,
	userLogsQuery,
	userOperationsQuery,
	userTracesQuery,
} from "./user-activity"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:10:00",
	endTime: "2024-01-02 00:20:00",
}

const scope = { userId: "u_42", namespaces: ["storefront", "billing"] }

it("user activity rollup reads", () => {
	{
		// reads only the hourly rollup, scoped to the org, user, namespaces and floored window
		const { sql } = compileUnsafe(userActivitySlicesQuery(scope), params)
		expect.soft(sql).toContain("FROM user_activity_hourly")
		expect.soft(sql).not.toContain("FROM traces")
		expect.soft(sql).toContain("OrgId = 'org_1'")
		expect.soft(sql).toContain("UserId = 'u_42'")
		expect.soft(sql).toMatch(/ServiceNamespace IN \('storefront', 'billing'\)/)
		expect.soft(sql).toContain("Hour >= toStartOfHour(toDateTime('2024-01-01 00:10:00'))")
		expect
			.soft(sql)
			.toContain("Hour < toStartOfHour(addSeconds(toDateTime('2024-01-02 00:20:00'), 3599))")
		expect.soft(sql).toContain("GROUP BY serviceName, serviceNamespace")
		expect.soft(sql).not.toMatch(/\bLIMIT\b/)
	}
	{
		// leaves every namespace in when the scope is empty
		const { sql } = compileUnsafe(userActivitySlicesQuery({ userId: "u_42", namespaces: [] }), params)
		expect.soft(sql).not.toContain("ServiceNamespace IN")
	}
	{
		// looks for the org's spans on the day before the window only
		const { sql } = compileUnsafe(userActivityCoverageQuery(), params)
		expect
			.soft(sql)
			.toContain("Hour >= subtractDays(toStartOfHour(toDateTime('2024-01-01 00:10:00')), 1)")
		expect.soft(sql).toContain("Hour < toStartOfHour(toDateTime('2024-01-01 00:10:00'))")
		expect.soft(sql).toContain("LIMIT 1")
	}
	{
		// merges the summary's states and guards the empty latency digest
		const { sql } = compileUnsafe(userActivitySummaryQuery(scope), params)
		expect.soft(sql).toContain("uniqIfMerge(TraceIds)")
		expect.soft(sql).toContain("uniqIfMerge(SessionIds)")
		expect
			.soft(sql)
			.toContain("if(sum(RequestCount) > 0, arrayElement(quantilesTDigestIfMerge(0.5, 0.95)")
		expect.soft(sql).toContain("arrayFilter(x -> x.1 != '', approx_top_kMerge(10)(TopRoutes))")
		expect.soft(sql).not.toContain("GROUP BY")
	}
	{
		// totals a page of users in one read, and none for an empty page
		const page = compileUnsafe(userActivityTotalsQuery({ userIds: ["a", "b"] }), params).sql
		expect.soft(page).toMatch(/UserId IN \('a', 'b'\)/)
		expect.soft(page).toContain("GROUP BY userId")
		expect.soft(page).toContain("OrgId = 'org_1'")
		const empty = compileUnsafe(userActivityTotalsQuery({ userIds: [] }), params).sql
		expect.soft(empty).toContain("1 = 0")
	}
})

describe("user raw reads", () => {
	const raw = { ...scope, serviceNames: ["checkout", "cart"] }

	it("reads only the stretches it is given, as ranges on the sort key's time", () => {
		const stretches = [
			["2024-01-01 02:00:00", "2024-01-01 03:00:00"],
			["2024-01-01 09:00:00", "2024-01-01 11:00:00"],
		] as const
		Arr.forEach(
			[
				compileUnsafe(userTracesQuery({ ...raw, stretches }), params).sql,
				compileUnsafe(userOperationsQuery({ ...raw, stretches }), params).sql,
				compileUnsafe(userLogsQuery({ ...raw, stretches }), params).sql,
			],
			(sql) => {
				expect
					.soft(sql)
					.toMatch(/Timestamp >= '2024-01-01 02:00:00' AND \w+\.Timestamp < '2024-01-01 03:00:00'/)
				expect.soft(sql).toMatch(/ OR .*Timestamp >= '2024-01-01 09:00:00'/)
			},
		)
	})

	it("prunes traces by the slices' services and window before the user predicate", () => {
		{
			const { sql } = compileUnsafe(userTracesQuery(raw), params)
			expect.soft(sql).toContain("FROM traces")
			expect.soft(sql).toContain("OrgId = 'org_1'")
			expect.soft(sql).toMatch(/ServiceName IN \('checkout', 'cart'\)/)
			expect.soft(sql).toMatch(/Timestamp >= /)
			expect.soft(sql).toMatch(/Timestamp <= /)
			expect.soft(sql).toContain("SpanAttributes['user.id'] = 'u_42'")
			expect.soft(sql).toContain("SpanAttributes['enduser.id'] = 'u_42'")
			expect
				.soft(sql)
				.toMatch(/ResourceAttributes\['service.namespace'\] IN \('storefront', 'billing'\)/)
			expect.soft(sql).toContain("IsEntryPoint = 1")
			expect.soft(sql).toContain("ORDER BY timestamp DESC")
		}
		{
			// prunes logs by partition time, sort-key time and service
			const { sql } = compileUnsafe(userLogsQuery({ ...raw, minSeverity: 13 }), params)
			expect.soft(sql).toContain("FROM logs")
			expect.soft(sql).toContain("OrgId = 'org_1'")
			expect.soft(sql).toMatch(/TimestampTime >= /)
			expect.soft(sql).toMatch(/ServiceName IN \('checkout', 'cart'\)/)
			expect.soft(sql).toContain("LogAttributes['user.id'] = 'u_42'")
			expect.soft(sql).toContain("LogAttributes['enduser.id'] = 'u_42'")
			expect
				.soft(sql)
				.toMatch(/ResourceAttributes\['service.namespace'\] IN \('storefront', 'billing'\)/)
			expect.soft(sql).toContain("SeverityNumber >= 13")
		}
	})
})

it("user issues", () => {
	{
		// groups one user's occurrences by fingerprint on the time-ordered table
		const { sql } = compileUnsafe(userIssuesQuery({ userId: "u_42" }), params)
		expect.soft(sql).toContain("FROM error_events_by_time")
		expect.soft(sql).toContain("toString(error_events_by_time.FingerprintHash) AS fingerprintHash")
		expect.soft(sql).toContain("error_events_by_time.OrgId = 'org_1'")
		expect.soft(sql).toContain("error_events_by_time.UserId = 'u_42'")
		expect.soft(sql).toContain("GROUP BY fingerprintHash")
		expect.soft(sql).not.toContain("user_activity_hourly")
	}
	{
		// scopes to the services a namespace resolved to, without the per-user rollup
		const { sql } = compileUnsafe(
			userIssuesQuery({ userId: "u_42", serviceNames: ["checkout", "cart"] }),
			params,
		)
		expect.soft(sql).toMatch(/error_events_by_time\.ServiceName IN \('checkout', 'cart'\)/)
		expect.soft(sql).not.toContain("user_activity_hourly")
	}
	{
		// reads nothing for a namespace that resolved to no service
		const { sql } = compileUnsafe(userIssuesQuery({ userId: "u_42", serviceNames: [] }), params)
		expect.soft(sql).toContain("1 = 0")
	}
	{
		// reads an issue's users on the fingerprint-keyed table, skipping unidentified hits
		const { sql } = compileUnsafe(issueAffectedUsersQuery({ fingerprintHashes: ["123", "456"] }), params)
		expect.soft(sql).toContain("FROM error_events")
		expect.soft(sql).not.toContain("error_events_by_time")
		expect.soft(sql).toContain("OrgId = 'org_1'")
		expect.soft(sql).toMatch(/FingerprintHash IN \(toUInt64\('123'\), toUInt64\('456'\)\)/)
		expect.soft(sql).toContain("UserId != ''")
		expect.soft(sql).toContain("GROUP BY userId")
	}
	{
		// drops non-warehouse fingerprints instead of failing the read
		const some = compileUnsafe(
			issueAffectedUserCountQuery({ fingerprintHashes: ["alert:r:g", "7"] }),
			params,
		)
		expect.soft(some.sql).toMatch(/FingerprintHash IN \(toUInt64\('7'\)\)/)
		expect.soft(some.sql).not.toContain("alert:")
		const none = compileUnsafe(issueAffectedUserCountQuery({ fingerprintHashes: ["alert:r:g"] }), params)
		expect.soft(none.sql).toContain("1 = 0")
	}
})

describe("user activity days", () => {
	it("reads only the daily rollup for one user, day by day, with the window snapped to whole UTC days", () => {
		const { sql } = compileUnsafe(userActivityDaysQuery(scope), params)
		expect(sql).toContain("FROM user_activity_daily")
		expect(sql).not.toContain("user_activity_hourly")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("UserId = 'u_42'")
		expect(sql).toMatch(/ServiceNamespace IN \('storefront', 'billing'\)/)
		expect(sql).toContain("Day >= toStartOfDay(toDateTime('2024-01-01 00:10:00'))")
		expect(sql).toContain("Day <= toStartOfDay(toDateTime('2024-01-02 00:20:00'))")
		expect(sql).toContain("uniqIfMerge(SessionIds)")
		expect(sql).toContain("GROUP BY day")
	})
})

describe("userOperationsQuery", () => {
	it("names an HTTP endpoint by its normalized route, so ids share one row", () => {
		const { sql } = compileUnsafe(userOperationsQuery({ userId: "u1", serviceNames: ["api"] }), params)
		expect(sql).toMatch(/concat\(upper.*':id'.*AS spanName/s)
		expect(sql).toContain("GROUP BY serviceName, spanName, method, host, route")
		expect(sql).toContain(
			"ORDER BY requestCount DESC, spanName ASC, route ASC, serviceName ASC, method ASC, host ASC",
		)
		expect(sql).toContain("domainRFC(")
	})
})
