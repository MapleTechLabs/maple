import { optionalRedacted, optionalString, stringWithDefault } from "@maple/infra/config-helpers"
import { Config, Context, Effect, Layer, Option, Redacted, String as Str } from "effect"
import { EnvValidationError, readAuthMode } from "./boot-config"
import { logOncePerIsolate } from "../observability/log-once"

/** The managed warehouse's credentials and endpoints. */
export interface WarehouseConfigApi {
	readonly TINYBIRD_HOST: string
	readonly TINYBIRD_TOKEN: Redacted.Redacted
	readonly TINYBIRD_SIGNING_KEY: Option.Option<Redacted.Redacted>
	readonly TINYBIRD_WORKSPACE_ID: Option.Option<string>
	/** Optional Tinybird-enforced RPS ceiling, bucketed independently per org. */
	readonly TINYBIRD_RAW_SQL_JWT_RPS_LIMIT: Option.Option<number>
	readonly CLICKHOUSE_URL: Option.Option<string>
	readonly CLICKHOUSE_PROVIDER: string
	readonly CLICKHOUSE_USER: string
	readonly CLICKHOUSE_PASSWORD: Option.Option<Redacted.Redacted>
	readonly CLICKHOUSE_DATABASE: string
	/** A Cloudflare Access service token, for an env-level ClickHouse behind an Access application. */
	readonly CLICKHOUSE_ACCESS_CLIENT_ID: Option.Option<string>
	readonly CLICKHOUSE_ACCESS_CLIENT_SECRET: Option.Option<Redacted.Redacted>
	readonly MAPLE_AUTH_MODE: string
}

const warehouseConfig = Config.all({
	TINYBIRD_HOST: Config.String("TINYBIRD_HOST"),
	TINYBIRD_TOKEN: Config.Redacted("TINYBIRD_TOKEN"),
	TINYBIRD_SIGNING_KEY: optionalRedacted("TINYBIRD_SIGNING_KEY"),
	TINYBIRD_WORKSPACE_ID: optionalString("TINYBIRD_WORKSPACE_ID"),
	TINYBIRD_RAW_SQL_JWT_RPS_LIMIT: Config.option(Config.Number("TINYBIRD_RAW_SQL_JWT_RPS_LIMIT")),
	CLICKHOUSE_URL: optionalString("CLICKHOUSE_URL"),
	CLICKHOUSE_PROVIDER: stringWithDefault("CLICKHOUSE_PROVIDER", "tinybird"),
	CLICKHOUSE_USER: stringWithDefault("CLICKHOUSE_USER", "default"),
	CLICKHOUSE_PASSWORD: optionalRedacted("CLICKHOUSE_PASSWORD"),
	CLICKHOUSE_DATABASE: stringWithDefault("CLICKHOUSE_DATABASE", "default"),
	CLICKHOUSE_ACCESS_CLIENT_ID: optionalString("CLICKHOUSE_ACCESS_CLIENT_ID"),
	CLICKHOUSE_ACCESS_CLIENT_SECRET: optionalRedacted("CLICKHOUSE_ACCESS_CLIENT_SECRET"),
})

const makeWarehouseConfig = Effect.gen(function* () {
	const env = yield* warehouseConfig
	const authMode = yield* readAuthMode

	if (env.CLICKHOUSE_PROVIDER !== "clickhouse" && env.CLICKHOUSE_PROVIDER !== "tinybird") {
		return yield* new EnvValidationError({
			message: "CLICKHOUSE_PROVIDER must be either 'clickhouse' or 'tinybird'",
		})
	}

	if (
		Option.isSome(env.CLICKHOUSE_ACCESS_CLIENT_ID) !== Option.isSome(env.CLICKHOUSE_ACCESS_CLIENT_SECRET)
	) {
		return yield* new EnvValidationError({
			message:
				"CLICKHOUSE_ACCESS_CLIENT_ID and CLICKHOUSE_ACCESS_CLIENT_SECRET must be configured together",
		})
	}
	if (
		Option.isSome(env.CLICKHOUSE_ACCESS_CLIENT_ID) &&
		(Option.isNone(env.CLICKHOUSE_URL) || env.CLICKHOUSE_PROVIDER !== "clickhouse")
	) {
		return yield* new EnvValidationError({
			message: "CLICKHOUSE_ACCESS_CLIENT_ID needs CLICKHOUSE_URL with CLICKHOUSE_PROVIDER=clickhouse",
		})
	}
	// The service token rides every request, so it must never cross plain HTTP.
	if (
		Option.isSome(env.CLICKHOUSE_ACCESS_CLIENT_ID) &&
		Option.isSome(env.CLICKHOUSE_URL) &&
		!Str.startsWith("https://")(Str.toLowerCase(Str.trim(env.CLICKHOUSE_URL.value)))
	) {
		return yield* new EnvValidationError({
			message: "CLICKHOUSE_URL must use https:// when CLICKHOUSE_ACCESS_CLIENT_ID is configured",
		})
	}

	const hasTinybirdSigningKey = Option.isSome(env.TINYBIRD_SIGNING_KEY)
	const hasTinybirdWorkspaceId = Option.isSome(env.TINYBIRD_WORKSPACE_ID)
	if (hasTinybirdSigningKey !== hasTinybirdWorkspaceId) {
		return yield* new EnvValidationError({
			message:
				"TINYBIRD_SIGNING_KEY and TINYBIRD_WORKSPACE_ID must be configured together for Tinybird raw SQL",
		})
	}

	// At boot, not at the first query: with several orgs on one Tinybird workspace, every tenant read
	// runs on an org-scoped token so Tinybird itself keeps it to its org. Single-org self-hosted has
	// nothing to isolate and may leave the key unset.
	if (authMode !== "self_hosted" && managedReadsAreTinybird(env) && !hasTinybirdSigningKey) {
		return yield* new EnvValidationError({
			message:
				"A multi-org deployment reading Tinybird needs TINYBIRD_SIGNING_KEY and TINYBIRD_WORKSPACE_ID: every tenant read runs on an org-scoped token",
		})
	}

	if (
		Option.isSome(env.TINYBIRD_RAW_SQL_JWT_RPS_LIMIT) &&
		(!Number.isSafeInteger(env.TINYBIRD_RAW_SQL_JWT_RPS_LIMIT.value) ||
			env.TINYBIRD_RAW_SQL_JWT_RPS_LIMIT.value <= 0)
	) {
		return yield* new EnvValidationError({
			message: "TINYBIRD_RAW_SQL_JWT_RPS_LIMIT must be a positive integer when configured",
		})
	}

	if (
		Option.isSome(env.TINYBIRD_SIGNING_KEY) &&
		Redacted.value(env.TINYBIRD_TOKEN) === Redacted.value(env.TINYBIRD_SIGNING_KEY.value)
	) {
		yield* logOncePerIsolate(
			"WarehouseConfig.shared_token",
			Effect.logWarning(
				"TINYBIRD_TOKEN and TINYBIRD_SIGNING_KEY are identical; use a least-privilege runtime token instead of the workspace admin token",
			),
		)
	}

	return WarehouseConfig.of({ ...env, MAPLE_AUTH_MODE: authMode })
})

/**
 * Whether the managed read backend is Tinybird (its query API, or its ClickHouse gateway) and not a
 * vanilla ClickHouse. Only Tinybird has a per-org token, so only there do org-scoped reads apply.
 */
export const managedReadsAreTinybird = (
	env: Pick<WarehouseConfigApi, "CLICKHOUSE_URL" | "CLICKHOUSE_PROVIDER">,
): boolean => Option.isNone(env.CLICKHOUSE_URL) || env.CLICKHOUSE_PROVIDER === "tinybird"

/**
 * Whether a tenant read runs on an org-scoped token: managed reads are Tinybird and the signing key
 * is set. Multi-org deployments must set it (checked at boot); single-org self-hosted may not.
 */
export const orgScopedReadsApply = (
	env: Pick<WarehouseConfigApi, "CLICKHOUSE_URL" | "CLICKHOUSE_PROVIDER" | "TINYBIRD_SIGNING_KEY">,
): boolean => managedReadsAreTinybird(env) && Option.isSome(env.TINYBIRD_SIGNING_KEY)

/** The managed warehouse, for a Worker that queries it. */
export class WarehouseConfig extends Context.Service<WarehouseConfig, WarehouseConfigApi>()(
	"@maple/backend/lib/WarehouseConfig",
) {
	static readonly layer = Layer.effect(this, makeWarehouseConfig)
}
