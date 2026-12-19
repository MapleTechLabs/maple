import { describe, expect, it } from "vitest"
import { type BackfillSpec, renderBackfillFull } from "./backfill"

const spec: BackfillSpec = {
	kind: "backfill",
	target: "service_overview_spans",
	columns: ["OrgId", "Timestamp", "ServiceName"],
	from: "traces",
	tsColumn: "Timestamp",
	select: "OrgId,\n  toDateTime(Timestamp) AS Timestamp,\n  ServiceName",
	where: "SpanKind IN ('Server', 'Consumer') OR ParentSpanId = ''",
}

describe("renderBackfillFull", () => {
	it("qualifies target + source and emits the column list, no time predicate, no SETTINGS", () => {
		const sql = renderBackfillFull(spec, "maple")
		expect(sql).toContain("INSERT INTO `maple`.`service_overview_spans` (OrgId, Timestamp, ServiceName)")
		expect(sql).toContain("FROM `maple`.`traces`")
		expect(sql).toContain("WHERE (SpanKind IN ('Server', 'Consumer') OR ParentSpanId = '')")
		expect(sql).not.toContain("toDateTime('")
		expect(sql).not.toContain("SETTINGS")
	})
})
