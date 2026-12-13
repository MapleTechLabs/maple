import { describe, expect, it } from "@effect/vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import { deploymentTrafficQuery } from "./deployment-traffic"

describe("deployment verification", () => {
	it("isolates org, environment, region and half-open time window, pairing each service with its own build", () => {
		const { sql } = compileUnsafe(
			deploymentTrafficQuery({
				environment: "production",
				region: "eu",
				targets: [
					{ service: "api", release: "first" },
					{ service: "ingest", release: "second" },
				],
			}),
			{
				orgId: OrgId.make("org_1"),
				startTime: "2026-10-26 00:00:00",
				endTime: "2026-10-26 00:15:00",
			},
		)
		expect(sql).toContain("traces.OrgId = 'org_1'")
		expect(sql).toContain("traces.Timestamp >= '2026-10-26 00:00:00'")
		expect(sql).toContain("traces.Timestamp < '2026-10-26 00:15:00'")
		expect(sql).toContain("traces.ResourceAttributes['maple.region'] = 'eu'")
		expect(sql).toContain("= 'production'")
		expect(sql).toContain(
			"traces.ServiceName = 'api' AND traces.ResourceAttributes['vcs.ref.head.revision'] = 'first'",
		)
		expect(sql).toContain(
			"traces.ServiceName = 'ingest' AND traces.ResourceAttributes['vcs.ref.head.revision'] = 'second'",
		)
		expect(sql).toContain("NOT IN ('', 'unknown', 'N/A')")
		expect(sql).toContain("toUnixTimestamp64Nano(traces.Timestamp)")
		expect(sql).toContain("groupUniqArrayIf(21)(SpanAttributes['error.type'],")
		expect(sql).toContain("SpanAttributes['error.type']")
		expect(sql).toContain("GROUP BY service")
	})
})
