import { describe, expect, it } from "vitest"
import { PRD_LOCKSTEP_REVISION_SERVICES } from "../env.ts"
import { buildAuditDroppedSql, buildProdRevisionSkewSql } from "./self-monitoring.ts"

describe("self-monitoring alert SQL builders", () => {
	it("generates the prod revision skew SQL directly from PRD_LOCKSTEP_REVISION_SERVICES", () => {
		const sql = buildProdRevisionSkewSql(PRD_LOCKSTEP_REVISION_SERVICES, "us")
		for (const service of PRD_LOCKSTEP_REVISION_SERVICES) {
			expect(sql).toContain(`'${service}'`)
		}
		expect(sql).toContain("ResourceAttributes['maple.region'] = 'us'")
		expect(sql).toContain("uniqExact(ResourceAttributes['service.version'])")
	})

	it("scopes the audit dropped alert SQL by region", () => {
		const sql = buildAuditDroppedSql("eu")
		expect(sql).toContain("ResourceAttributes['maple.region'] = 'eu'")
		expect(sql).toContain("maple.audit.dropped")
	})
})
