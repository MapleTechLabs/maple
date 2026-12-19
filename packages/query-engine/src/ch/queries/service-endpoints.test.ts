import { describe, expect, it } from "vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"

import { serviceEndpointsSummaryQuery, splitEndpointName } from "./service-endpoints"
import { OrgId } from "@maple/domain"
import { String as Str } from "effect"

const baseParams = {
	orgId: OrgId.make("org_1"),
	startTime: "2024-01-01 00:00:00",
	endTime: "2024-01-02 00:00:00",
}

describe("serviceEndpointsSummaryQuery", () => {
	it("scopes to the org on every branch", () => {
		const { sql } = compileUnsafe(
			serviceEndpointsSummaryQuery({ serviceName: "api", environments: ["production"] }),
			baseParams,
		)
		expect(Str.split("OrgId = 'org_1'")(sql).length - 1).toBe(3)
	})
})

describe("splitEndpointName", () => {
	it("splits a normalized endpoint name", () => {
		expect(splitEndpointName("GET /api/users/{id}")).toEqual({
			method: "GET",
			route: "/api/users/{id}",
		})
	})
})
