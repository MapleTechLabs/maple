import { assert, describe, expect, it } from "vitest"
import { DateTime, Effect, Array as Arr, String as Str } from "effect"
import { compileUnsafe, compileUnionUnsafe, type CompiledQuery } from "@maple-dev/effect-orm/clickhouse"
import { orgTelemetryPulseQuery, serviceLivenessQuery } from "./liveness"
import { OrgId } from "@maple/domain"

const pulseParams = {
	orgId: OrgId.make("org_123"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-01 00:10:00",
}

const livenessParams = {
	orgId: OrgId.make("org_123"),
	serviceName: "checkout",
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-01 00:30:00",
}

const decodeRows = <T>(compiled: CompiledQuery<T>, rows: ReadonlyArray<Record<string, unknown>>) =>
	Effect.runSync(compiled.decodeRows(rows))

describe("serviceLivenessQuery", () => {
	it("scopes to one org and service over a bounded minute window", () => {
		const { sql } = compileUnsafe(serviceLivenessQuery(), livenessParams)

		expect(sql).toContain("FROM service_operations_minutely")
		expect(sql).toContain("OrgId = 'org_123'")
		expect(sql).toContain("ServiceName = 'checkout'")
		expect(sql).toContain("Minute >= '2024-01-01 00:00:00'")
		expect(sql).toContain("Minute <= '2024-01-01 00:30:00'")
	})

	it("omits the environment predicate unless asked to scope to one", () => {
		const unscoped = compileUnsafe(serviceLivenessQuery(), livenessParams).sql
		expect(unscoped).not.toContain("DeploymentEnv")

		const scoped = compileUnsafe(serviceLivenessQuery({ scopeToEnvironment: true }), {
			...livenessParams,
			deploymentEnv: "production",
		}).sql
		expect(scoped).toContain("DeploymentEnv = 'production'")
	})

	it("decodes BYO-ClickHouse string counts to numbers", () => {
		const compiled = compileUnsafe(serviceLivenessQuery(), livenessParams)

		// BYO ClickHouse quotes 64-bit ints; managed Tinybird returns numbers.
		const [byo] = decodeRows(compiled, [
			{
				minutesWithData: "28",
				spanCount: "14203",
				estimatedSpanCount: "14203",
				errorCount: "0",
				estimatedErrorCount: "0",
				lastSeen: "2024-01-01 00:29:00",
			},
		])
		assert.isDefined(byo)
		expect(byo?.spanCount).toBe(14203)
		expect(byo?.errorCount).toBe(0)
		expect(DateTime.formatIso(byo.lastSeen)).toBe("2024-01-01T00:29:00.000Z")

		const [managed] = decodeRows(compiled, [
			{
				minutesWithData: 28,
				spanCount: 14203,
				estimatedSpanCount: 14203,
				errorCount: 0,
				estimatedErrorCount: 0,
				lastSeen: "2024-01-01 00:29:00",
			},
		])
		expect(managed?.spanCount).toBe(14203)
	})
})

describe("orgTelemetryPulseQuery", () => {
	it("scopes every branch by OrgId and the bounded window", () => {
		const { sql } = compileUnionUnsafe(orgTelemetryPulseQuery(), pulseParams)
		expect(Arr.fromIterable(Str.matchAll(/OrgId = 'org_123'/g)(sql)).length).toBe(2)
		expect(sql).toContain("Timestamp >= '2024-01-01 00:00:00'")
		expect(sql).toContain("Timestamp <= '2024-01-01 00:10:00'")
		// The log branch also carries TimestampTime, the logs partition/index key.
		expect(sql).toContain("TimestampTime >= '2024-01-01 00:00:00'")
		expect(sql).toContain("TimestampTime <= '2024-01-01 00:10:00'")
	})
})
