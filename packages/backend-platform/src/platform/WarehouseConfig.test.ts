import { expect, it } from "@effect/vitest"
import { ConfigProvider, Effect, Exit, Layer } from "effect"
import { WarehouseConfig } from "./WarehouseConfig"

const build = (config: Record<string, string>) =>
	Layer.build(
		WarehouseConfig.layer.pipe(
			Layer.provide(
				ConfigProvider.layer(
					ConfigProvider.fromUnknown({
						TINYBIRD_HOST: "https://api.tinybird.co",
						TINYBIRD_TOKEN: "test-token",
						...config,
					}),
				),
			),
		),
	).pipe(Effect.scoped)

const refusal = (config: Record<string, string>) =>
	Effect.flip(build(config)).pipe(Effect.map((error) => error.message))

it.effect("refuses a warehouse config that cannot serve reads safely", () =>
	Effect.gen(function* () {
		// Single-org self-hosted has nothing to isolate.
		expect(Exit.isSuccess(yield* Effect.exit(build({})))).toBe(true)

		// No session credentials in play: the check is the warehouse's own.
		expect(yield* refusal({ MAPLE_AUTH_MODE: "clerk" })).toContain("needs TINYBIRD_SIGNING_KEY")
		expect(yield* refusal({ TINYBIRD_SIGNING_KEY: "key" })).toContain("configured together")
		expect(yield* refusal({ TINYBIRD_RAW_SQL_JWT_RPS_LIMIT: "0" })).toContain("positive integer")
		expect(yield* refusal({ CLICKHOUSE_PROVIDER: "other" })).toContain("CLICKHOUSE_PROVIDER")
		expect(
			yield* refusal({
				CLICKHOUSE_PROVIDER: "clickhouse",
				CLICKHOUSE_URL: "http://clickhouse.test",
				CLICKHOUSE_ACCESS_CLIENT_ID: "id",
				CLICKHOUSE_ACCESS_CLIENT_SECRET: "secret",
			}),
		).toContain("https://")
	}),
)
