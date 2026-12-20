import { expect, it } from "@effect/vitest"
import { compileUnsafe } from "@maple-dev/effect-orm/clickhouse"
import { OrgId } from "@maple/domain"
import { cloudResourceServicesQuery } from "./cloud-resources"

const compiled = () =>
	compileUnsafe(
		cloudResourceServicesQuery({
			candidates: [
				{ key: "host.id", value: "i-0abc", scope: null },
				{
					key: "faas.name",
					value: "checkout-fn",
					scope: { accountId: "111111111111", region: "us-east-1" },
				},
			],
		}),
		{
			orgId: OrgId.make("org_1"),
			startTime: "2026-11-15 00:00:00",
			endTime: "2026-11-16 00:00:00",
		},
	).sql

it("cloudResourceServicesQuery", () => {
	{
		// reads only the org's entry-point spans in the window
		const sql = compiled()
		expect.soft(sql).toContain("traces.OrgId = 'org_1'")
		expect.soft(sql).toContain("traces.IsEntryPoint = 1")
		expect.soft(sql).toContain("traces.Timestamp >= '2026-11-15 00:00:00'")
	}
	{
		// scopes a name to the finding's account and region
		const sql = compiled()
		expect.soft(sql).toContain("traces.ResourceAttributes['cloud.account.id'] IN ('', '111111111111')")
		expect.soft(sql).toContain("traces.ResourceAttributes['cloud.region'] IN ('', 'us-east-1')")
	}
})
