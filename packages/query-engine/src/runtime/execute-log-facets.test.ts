import { describe, expect, it } from "@effect/vitest"
import { Effect, Schema } from "effect"
import { WarehouseQueryRequest } from "@maple/domain/http"
import { QueryEngineExecuteRequest, QuerySpec } from "@maple/domain/query-engine"
import { baselineWarehouseCapabilities, deriveWarehouseCapabilities } from "../capabilities"
import { tenant as executionTenant } from "../execution/executor-test-support"
import { makeQueries } from "../execution/query"
import { makeQueryEngineExecute } from "./query-engine"
import { makeWarehouseStub, tenant } from "./runtime-test-support"

const stores = {
	column: deriveWarehouseCapabilities({
		indexes: [],
		columns: [{ table: "logs", name: "DeploymentEnv" }],
	}),
	attribute: baselineWarehouseCapabilities(),
}
const window = { startTime: "2026-01-01 00:00:00", endTime: "2026-01-01 06:00:00" }

/**
 * The facets as the dashboard reads them: whole hours from the rollup and partial hours from raw
 * `logs`, or all of it from raw `logs` with an attribute filter.
 */
const dashboardSql =
	(attributeFilters: Array<{ key: string; mode: "exists" }>) => (store: keyof typeof stores) =>
		Effect.gen(function* () {
			const sent: Array<string> = []
			const warehouse = makeWarehouseStub({
				capabilities: stores[store],
				sqlQuery: (_tenant, sql) => Effect.sync(() => (sent.push(sql), [])),
			})
			yield* makeQueryEngineExecute(warehouse)(
				tenant,
				new QueryEngineExecuteRequest({
					...window,
					query: Schema.decodeSync(QuerySpec)({
						kind: "facets",
						source: "logs",
						filters: {
							environments: ["production"],
							attributeFilters,
						},
					}),
				}),
			)
			return sent
		})

/** The `logs_facets` pipe; a `contains` match keeps it on raw `logs`. */
const pipeSql = (store: keyof typeof stores) =>
	Effect.gen(function* () {
		const sent: Array<string> = []
		const queries = makeQueries(
			({ sql }) => Effect.sync(() => (sent.push(sql), [])),
			() => Effect.succeed(stores[store]),
		)
		yield* queries.query(
			executionTenant,
			new WarehouseQueryRequest({
				pipeName: "logs_facets",
				params: {
					start_time: window.startTime,
					end_time: window.endTime,
					deployment_env: "prod",
					deployment_env_match_mode: "contains",
				},
			}),
		)
		return sent
	})

describe.each([
	["dashboard", dashboardSql([])],
	["dashboard with an attribute filter", dashboardSql([{ key: "user.tier", mode: "exists" }])],
	["logs_facets pipe", pipeSql],
] as const)("log facets: %s", (_name, read) => {
	it.effect("reads the environment column where the store has it", () =>
		Effect.gen(function* () {
			const [sql] = yield* read("column")
			expect(sql).toContain("logs.DeploymentEnv")
			expect(sql).not.toContain("'deployment.environment")
		}),
	)

	it.effect("reads the attributes elsewhere", () =>
		Effect.gen(function* () {
			const [sql] = yield* read("attribute")
			expect(sql).toContain("'deployment.environment.name'")
			expect(sql).not.toContain("logs.DeploymentEnv")
		}),
	)
})

it.effect("takes the dashboard's whole hours from the rollup", () =>
	Effect.gen(function* () {
		const [sql] = yield* dashboardSql([])("column")
		expect(sql).toContain("logs_aggregates_hourly.DeploymentEnv")
	}),
)
