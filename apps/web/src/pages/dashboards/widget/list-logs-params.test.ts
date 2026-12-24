import { expect, it } from "vitest"
import { buildListLogsParams } from "./list-logs-params"

it("filters a logs list by the attributes its editor suggests", () => {
	expect(
		buildListLogsParams(
			'service.name = "api" AND attr.order.Id = "42" AND resource.k8s.pod.name contains "api-" AND (attr.a = "1" OR attr.b exists)',
			25,
		),
	).toEqual({
		params: {
			limit: 25,
			service: "api",
			attributeFilters: [
				{ key: "order.Id", value: "42", mode: "equals" },
				{ key: "a", value: "1", mode: "equals", or: [{ key: "b", mode: "exists" }] },
			],
			resourceAttributeFilters: [{ key: "k8s.pod.name", value: "api-", mode: "contains" }],
		},
		warnings: [],
	})
})

it("keeps the named filters and says what it leaves out", () => {
	expect(
		buildListLogsParams(
			'env contains "prod" AND env = "production" AND service.namespace contains "shop" AND severity != "INFO" AND severity != "DEBUG" AND body contains "a" AND message = "b" AND severity > "WARN" AND order_id = "1"',
			5,
		),
	).toEqual({
		params: {
			limit: 5,
			deploymentEnv: "production",
			namespace: "shop",
			namespaceMatchMode: "contains",
			excludedSeverities: ["INFO", "DEBUG"],
			search: "a",
		},
		warnings: [
			"Only one body filter supported; ignoring message = b",
			"Logs list filter severity supports only = and !=; ignoring >",
			"Unsupported logs list filter ignored: order_id",
		],
	})
})
