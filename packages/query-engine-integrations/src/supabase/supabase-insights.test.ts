import { describe, expect, it } from "vitest"
import { Array as Arr } from "effect"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import {
	supabaseApiTopPathsSQL,
	supabaseApiTrafficSeriesSQL,
	supabaseApiTrafficTotalsSQL,
	supabaseLogIssuesSQL,
	supabaseLogsProjectsSummarySQL,
	supabaseProjectCallerSeriesSQL,
	supabaseProjectCallersSQL,
} from "./supabase-insights"

const window = {
	orgId: OrgId.make("org_1"),
	startTime: "2026-10-21 00:00:00",
	endTime: "2026-10-21 06:00:00",
}
const project = { ...window, projectRef: "abcdefghijklmnopqrst" }
const bucketed = { ...project, bucketSeconds: 300 }

describe("supabase insights queries", () => {
	it("scope every read to one org", () => {
		const scopes = Arr.map(
			[
				compileUnsafe(supabaseApiTrafficSeriesSQL(), bucketed),
				compileUnsafe(supabaseApiTrafficTotalsSQL(), project),
				compileUnsafe(supabaseApiTopPathsSQL(), project),
				compileUnsafe(supabaseLogIssuesSQL({ byProject: true }), project),
				compileUnsafe(supabaseLogIssuesSQL({ byProject: false }), window),
				compileUnsafe(supabaseLogsProjectsSummarySQL(), window),
				compileUnsafe(supabaseProjectCallersSQL(), project),
				compileUnsafe(supabaseProjectCallerSeriesSQL(), bucketed),
			],
			(compiled) => compiled.tenantScope,
		)
		expect(new Set(scopes)).toEqual(new Set(["single-tenant"]))
	})
})
