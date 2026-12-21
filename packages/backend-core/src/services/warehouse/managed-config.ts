import { Effect, Option, Redacted, String as Str } from "effect"
import { WarehouseConfigError } from "@maple/domain/http"
import type { WarehouseConfigApi } from "@maple/backend-platform/WarehouseConfig"

export type ManagedWarehouseEnv = Pick<
	WarehouseConfigApi,
	| "CLICKHOUSE_URL"
	| "CLICKHOUSE_PROVIDER"
	| "CLICKHOUSE_USER"
	| "CLICKHOUSE_PASSWORD"
	| "CLICKHOUSE_DATABASE"
	| "CLICKHOUSE_ACCESS_CLIENT_ID"
	| "CLICKHOUSE_ACCESS_CLIENT_SECRET"
	| "TINYBIRD_HOST"
	| "TINYBIRD_TOKEN"
>

// The managed (env-level) READ upstream: the Tinybird CH-gateway or vanilla
// ClickHouse when CLICKHOUSE_URL is set, otherwise the managed Tinybird SDK.
export const resolveManagedConfig = Effect.fn("WarehouseQueryService.resolveManagedConfig")(function* (
	env: ManagedWarehouseEnv,
) {
	if (Option.isSome(env.CLICKHOUSE_URL)) {
		const configuredUrl = env.CLICKHOUSE_URL.value
		const clickhouseUrl = yield* Effect.try({
			try: () => new URL(configuredUrl),
			catch: () =>
				new WarehouseConfigError({
					pipeName: "resolveManagedConfig",
					message: "CLICKHOUSE_URL is invalid",
				}),
		})
		if (clickhouseUrl.username.length > 0 || clickhouseUrl.password.length > 0) {
			return yield* new WarehouseConfigError({
				pipeName: "resolveManagedConfig",
				message: "CLICKHOUSE_URL must not contain embedded credentials",
			})
		}
		yield* Effect.annotateCurrentSpan("db.client", "clickhouse")
		const kind =
			env.CLICKHOUSE_PROVIDER === "tinybird" ? ("tinybird-gateway" as const) : ("clickhouse" as const)
		return {
			config: {
				kind,
				url: Str.replace(/\/$/, "")(clickhouseUrl.toString()),
				username: env.CLICKHOUSE_USER,
				password: Option.match(env.CLICKHOUSE_PASSWORD, {
					onNone: () => (kind === "tinybird-gateway" ? Redacted.value(env.TINYBIRD_TOKEN) : ""),
					onSome: Redacted.value,
				}),
				database: env.CLICKHOUSE_DATABASE,
				...Option.match(
					Option.all([env.CLICKHOUSE_ACCESS_CLIENT_ID, env.CLICKHOUSE_ACCESS_CLIENT_SECRET]),
					{
						onNone: () => ({}),
						onSome: ([id, secret]) => ({
							headers: {
								"CF-Access-Client-Id": id,
								"CF-Access-Client-Secret": Redacted.value(secret),
							},
						}),
					},
				),
			},
			clientCacheKey: "read:managed",
		}
	}

	yield* Effect.annotateCurrentSpan("db.client", "tinybird-sdk")
	return {
		config: {
			kind: "tinybird" as const,
			host: env.TINYBIRD_HOST,
			token: Redacted.value(env.TINYBIRD_TOKEN),
		},
		clientCacheKey: "read:managed",
	}
})
