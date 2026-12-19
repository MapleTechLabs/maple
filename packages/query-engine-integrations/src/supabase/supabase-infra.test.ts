import { describe, expect, it } from "vitest"

import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import {
	supabaseProjectCpuSQL,
	supabaseProjectGaugeSeriesSQL,
	supabaseProjectGaugesSQL,
	supabaseProjectRateSeriesSQL,
} from "./supabase-infra"

const window = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-07-02 00:00:00",
	endTime: "2026-07-03 00:00:00",
}
const project = { ...window, projectRef: "abcdefghijklmnopqrst", bucketSeconds: 300 }

describe("supabase infra queries", () => {
	it("scope every read to one org", () => {
		expect(compileUnsafe(supabaseProjectGaugesSQL(), window).tenantScope).toBe("single-tenant")
		expect(compileUnsafe(supabaseProjectCpuSQL(), window).tenantScope).toBe("single-tenant")
		expect(compileUnsafe(supabaseProjectGaugeSeriesSQL(), project).tenantScope).toBe("single-tenant")
		expect(compileUnsafe(supabaseProjectRateSeriesSQL(), project).tenantScope).toBe("single-tenant")
	})
})
