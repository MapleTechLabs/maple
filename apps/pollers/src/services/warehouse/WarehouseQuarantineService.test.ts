import { assert, describe, it } from "@effect/vitest"
import { WarehouseConfig } from "@maple/backend-platform/WarehouseConfig"
import { Array as Arr, ConfigProvider, Effect, Layer } from "effect"
import { HttpClient, HttpClientResponse } from "effect/http"
import { WarehouseQuarantineService } from "./WarehouseQuarantineService"

const run = (response: () => Response, env: Record<string, string> = {}) => {
	const urls: Array<string> = []
	const http = HttpClient.make((request) =>
		Effect.sync(() => {
			urls.push(request.url)
			return HttpClientResponse.fromWeb(request, response())
		}),
	)
	const layer = WarehouseQuarantineService.layer.pipe(
		Layer.provide([WarehouseConfig.layer, Layer.succeed(HttpClient.HttpClient, http)]),
		Layer.provide(
			ConfigProvider.layer(
				ConfigProvider.fromUnknown({
					TINYBIRD_HOST: "https://tinybird.test",
					TINYBIRD_TOKEN: "token",
					MAPLE_AUTH_MODE: "self_hosted",
					...env,
				}),
			),
		),
	)
	return WarehouseQuarantineService.use((service) => service.runTick()).pipe(
		Effect.provide(layer),
		Effect.map((summary) => ({ summary, urls })),
	)
}

describe("WarehouseQuarantineService", () => {
	it.effect("totals the last hour's quarantined rows and names their datasources", () =>
		Effect.gen(function* () {
			const { summary, urls } = yield* run(() =>
				Response.json({
					data: [
						{ datasource: "metrics_gauge", quarantined: 3679 },
						{ datasource: "session_replays", quarantined: 1 },
					],
				}),
			)
			assert.deepStrictEqual(summary, {
				quarantinedRows: 3680,
				datasources: ["metrics_gauge=3679", "session_replays=1"],
			})
			assert.deepStrictEqual(urls, ["https://tinybird.test/v0/sql"])
		}),
	)

	it.effect("totals every datasource and names only the largest twenty", () =>
		Effect.gen(function* () {
			const data = Arr.makeBy(21, (i) => ({ datasource: `ds_${i}`, quarantined: 5 }))
			const { summary } = yield* run(() => Response.json({ data }))
			assert.strictEqual(summary.quarantinedRows, 105)
			assert.strictEqual(summary.datasources.length, 20)
		}),
	)

	it.effect("reports nothing when no row was quarantined", () =>
		Effect.gen(function* () {
			const { summary } = yield* run(() => Response.json({ data: [] }))
			assert.deepStrictEqual(summary, { quarantinedRows: 0, datasources: [] })
		}),
	)

	it.effect("fails when the warehouse refuses the read, so a broken check is not a quiet zero", () =>
		Effect.gen(function* () {
			const error = yield* Effect.flip(
				run(() => Response.json({ error: "forbidden" }, { status: 403 })),
			)
			assert.include(String(error), "forbidden")
		}),
	)

	it.effect("asks nothing of a plain ClickHouse warehouse", () =>
		Effect.gen(function* () {
			const { summary, urls } = yield* run(() => Response.json({ data: [] }), {
				CLICKHOUSE_URL: "https://clickhouse.test",
				CLICKHOUSE_PROVIDER: "clickhouse",
			})
			assert.strictEqual(summary.quarantinedRows, 0)
			assert.deepStrictEqual(urls, [])
		}),
	)
})
