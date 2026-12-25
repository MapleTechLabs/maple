import { describe, expect, it } from "@effect/vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import { Option, Schema } from "effect"
import { deploymentTrafficQuery, deploymentTrafficRowSchema } from "./deployment-traffic"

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

	it("reads a null p95 as 0", () => {
		const row = {
			service: "api",
			spans: 1,
			errors: 0,
			errorTypes: [],
			p95Ms: null,
			versioned: 1,
			matched: 1,
			lastRevision: "first",
		}
		expect(Schema.decodeOption(deploymentTrafficRowSchema)(row)).toEqual(
			Option.some({ ...row, p95Ms: 0 }),
		)
	})
})
