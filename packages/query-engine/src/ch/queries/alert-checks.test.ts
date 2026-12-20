import { assert, describe, expect, it } from "@effect/vitest"
import { DateTime, Effect } from "effect"
import { compile, compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { alertChecksSummaryQuery, flowBacktestChecksQuery, listRuleChecksQuery } from "./alert-checks"
import { OrgId } from "@maple/domain"

const utc = (iso: string) => DateTime.makeUnsafe(iso)

const SINCE = utc("2024-01-01T00:00:00.250Z")

const baseParams = {
	orgId: OrgId.make("org_1"),
	ruleId: "rule_1",
	since: SINCE,
}

describe("listRuleChecksQuery", () => {
	it("compiles the minimal query with OrgId + RuleId and a lower time bound", () => {
		const q = listRuleChecksQuery({ limit: 500, since: SINCE })
		const { sql } = compileUnsafe(q, baseParams)
		expect(sql).toContain("FROM alert_checks")
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("RuleId = 'rule_1'")
		expect(sql).toContain("ORDER BY timestamp DESC, groupKey ASC")
		expect(sql).toContain("LIMIT 500")
		// No optional filters present
		expect(sql).toContain("Timestamp >= '2024-01-01 00:00:00.250'")
		expect(sql).not.toContain("GroupKey =")
		expect(sql).not.toContain("Timestamp <=")
	})
})

// Rows reach callers through `decodeRows`. A query whose row schema is not
// derived passes rows through untouched, and its timestamps would stay strings
// behind a `DateTime.Utc` type.
describe("alert check rows decode timestamps to DateTime.Utc", () => {
	const params = { ...baseParams, since: utc("2024-01-01T00:00:00Z"), until: utc("2024-01-02T00:00:00Z") }

	it.effect("alertChecksSummaryQuery", () =>
		Effect.gen(function* () {
			const compiled = yield* compile(alertChecksSummaryQuery({ topGroupKeys: [] }), {
				...params,
				bucketSeconds: 60,
			})
			expect(compiled.rowSchemaSource).toBe("derived")
			const [row] = yield* compiled.decodeRows([
				{
					bucket: "2024-01-01 10:00:00.000",
					groupKey: "__other__",
					totalCount: 1,
					breachedCount: 0,
					healthyCount: 1,
					skippedCount: 0,
					errorCount: 0,
					transitionCount: 0,
					observedValue: null,
					threshold: 1,
				},
			])
			assert.isDefined(row)
			expect(DateTime.toEpochMillis(row.bucket)).toBe(Date.UTC(2024, 0, 1, 10))
		}),
	)
})

describe("flowBacktestChecksQuery", () => {
	const params = {
		orgId: OrgId.make("org_1"),
		since: utc("2024-01-01T00:00:00Z"),
		until: utc("2024-01-08T00:00:00Z"),
	}

	it("reads only the org's checks of the flow's rules in the window, oldest first", () => {
		const { sql } = compileUnsafe(flowBacktestChecksQuery({ ruleIds: ["r1", "r2"], limit: 10 }), params)
		expect(sql).toContain("OrgId = 'org_1'")
		expect(sql).toContain("RuleId IN ('r1', 'r2')")
		expect(sql).toContain("Timestamp >= '2024-01-01 00:00:00'")
		expect(sql).toContain("Timestamp <= '2024-01-08 00:00:00'")
		expect(sql).toContain("ORDER BY timestamp ASC, ruleId ASC, groupKey ASC")
		expect(sql).toContain("LIMIT 10")
	})
})
