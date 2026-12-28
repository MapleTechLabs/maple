import { expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import {
	serviceEndpointDistributionQuery,
	serviceEndpointSlowestQuery,
	serviceEndpointStatusBreakdownQuery,
} from "./service-endpoint-details"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:10:00",
	endTime: "2024-01-02 00:20:00",
}

it("service endpoint details", () => {
	{
		// reads only the hourly rollup, both window ends floored to the hour
		const { sql } = compileUnsafe(serviceEndpointStatusBreakdownQuery({ serviceName: "api" }), params)
		expect.soft(sql).toContain("FROM service_endpoint_details_hourly")
		expect.soft(sql).not.toContain("FROM traces")
		expect.soft(sql).toContain("Hour >= toStartOfHour(toDateTime('2024-01-01 00:10:00'))")
		expect
			.soft(sql)
			.toContain("Hour < toStartOfHour(addSeconds(toDateTime('2024-01-02 00:20:00'), 3599))")
		expect.soft(sql).toContain("OrgId = 'org_1'")
	}
	{
		// drops the empty user agent from the top list
		const { sql } = compileUnsafe(
			serviceEndpointDistributionQuery({ serviceName: "api", spanName: "GET /a" }),
			params,
		)
		expect.soft(sql).toContain("arrayFilter(x -> x.1 != '', approx_top_kMerge(10)(UserAgents))")
	}
	{
		// ranks the slowest requests by duration across hour and status rows
		const { sql } = compileUnsafe(
			serviceEndpointSlowestQuery({ serviceName: "api", spanName: "GET /a", limit: 3 }),
			params,
		)
		expect.soft(sql).toContain("GROUP BY hour, httpStatusCode")
		expect.soft(sql).toContain("ORDER BY durationMs DESC")
		expect.soft(sql).toContain("LIMIT 3")
	}
})
