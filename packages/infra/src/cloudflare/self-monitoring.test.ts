import { rawSqlIssue } from "@maple/domain/raw-sql"
import { describe, expect, it } from "vitest"
import { PRD_LOCKSTEP_REVISION_SERVICES } from "../env.ts"
import { buildAuditDroppedSql, buildProdRevisionSkewSql } from "./self-monitoring.ts"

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

	it("generates valid alert-mode audit dropped SQL scoped by region", () => {
		const sql = buildAuditDroppedSql("eu")
		expect(rawSqlIssue(sql, { workload: "alert" })).toBeNull()
		expect(sql).toContain("ResourceAttributes['maple.region'] = 'eu'")
		expect(sql).toContain("maple.audit.dropped")
	})
})
