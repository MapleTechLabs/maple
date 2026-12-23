import { rawSqlIssue } from "@maple/domain/raw-sql"
import { describe, expect, it } from "vitest"
import { PRD_LOCKSTEP_REVISION_SERVICES } from "../env.ts"
import {
	buildAuditDroppedSql,
	buildProdRevisionSkewSql,
	buildQuarantinedRowsSql,
	buildSmartAlertsDelaySql,
} from "./self-monitoring.ts"

describe("self-monitoring alert SQL builders", () => {
	it("generates valid alert-mode prod revision skew SQL directly from PRD_LOCKSTEP_REVISION_SERVICES", () => {
		const sql = buildProdRevisionSkewSql(PRD_LOCKSTEP_REVISION_SERVICES, "us")
		expect(rawSqlIssue(sql, { workload: "alert" })).toBeNull()
		for (const service of PRD_LOCKSTEP_REVISION_SERVICES) {
			expect(sql).toContain(`'${service}'`)
		}
		expect(sql).toContain("ResourceAttributes['maple.region'] = 'us'")
		expect(sql).toContain("uniqExact(ResourceAttributes['service.version'])")
	})

	it("generates valid alert-mode Maple AI Alerts delay SQL that reads silence as a breach", () => {
		const sql = buildSmartAlertsDelaySql()
		expect(rawSqlIssue(sql, { workload: "alert" })).toBeNull()
		expect(sql).toContain("if(count() = 0, 1440")
	})

	it("generates valid alert-mode audit dropped SQL scoped by region", () => {
		const sql = buildAuditDroppedSql("eu")
		expect(rawSqlIssue(sql, { workload: "alert" })).toBeNull()
		expect(sql).toContain("ResourceAttributes['maple.region'] = 'eu'")
		expect(sql).toContain("maple.audit.dropped")
	})

	it("generates valid alert-mode quarantined rows SQL that is scoped by region and reads silence as a breach", () => {
		const sql = buildQuarantinedRowsSql("eu")
		expect(rawSqlIssue(sql, { workload: "alert" })).toBeNull()
		expect(sql).toContain("ResourceAttributes['maple.region'] = 'eu'")
		expect(sql).toContain("maple.pollers.quarantinedRows")
		expect(sql).toContain("if(count() = 0, 999999")
		// a failed tick's log has no count, so it must not pass for a report
		expect(sql).toContain("LogAttributes['maple.pollers.quarantinedRows'] != ''")
	})
})
