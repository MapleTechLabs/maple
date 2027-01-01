import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import { serviceApiTimeseriesQuery, serviceApiTotalsQuery } from "./service-api"

const params = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:10:00",
	endTime: "2024-01-02 00:20:00",
}

describe("serviceApiTotalsQuery", () => {
	it("reads only raw traces on the fallback tier", () => {
		const { sql } = compileUnsafe(serviceApiTotalsQuery({ serviceName: "api", tiers: "raw" }), params)
		expect(sql).not.toContain("service_operations_")
		expect(sql).toContain("FROM traces")
	})
})

describe("serviceApiTimeseriesQuery", () => {
	const compileTs = (bucketSeconds: number, spanNames?: readonly string[]) =>
		compileUnsafe(serviceApiTimeseriesQuery({ serviceName: "api", bucketSeconds, spanNames }), {
			...params,
			bucketSeconds,
		}).sql

	it("reads the hourly tier only when a bucket spans whole hours", () => {
		expect(compileTs(300)).not.toContain("FROM service_operations_hourly")
		expect(compileTs(300)).toContain("FROM service_operations_minutely")
		expect(compileTs(3600)).toContain("FROM service_operations_hourly")
		expect(compileTs(5400)).not.toContain("FROM service_operations_hourly")
		expect(compileTs(5400)).toContain("FROM service_operations_minutely")
	})
})
