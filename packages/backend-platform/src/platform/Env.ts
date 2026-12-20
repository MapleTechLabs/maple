import type { ChatConnectorConfig, ConnectorConfig } from "@maple/chat-platform"
import { chatConnectorConfig, chatConnectorOutboundConfig } from "@maple/chat-platform/config"
import { optionalRedacted, optionalString, stringWithDefault } from "@maple/infra/config-helpers"
import { Config, Context, Effect, Layer, Option, Redacted, Result, Schema, String as Str } from "effect"
import { type MapleRegion, parseMapleRegion } from "@maple/domain/organization-regions"
import { parseProducts, type Products } from "@maple/domain/product"
import { type SecretKeyring, secretKeyringFrom } from "./SecretBox"
import { ingestKeyLookupHmacKeyFrom } from "./credential-tokens"
import { parseAuthMode } from "@maple/auth/auth-mode"
import { rootPasswordProblem } from "@maple/auth/root-password"

/** Fatal misconfiguration discovered at startup: fails the layer build, so the worker refuses to boot. */
class EnvValidationError extends Schema.TaggedError<EnvValidationError>()(
	"@maple/backend/lib/EnvValidationError",
	{ message: Schema.String },
) {}

export interface EnvConfig {
	readonly PORT: number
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
	readonly SHADOW_INTERNAL_TOKEN: Option.Option<Redacted.Redacted>
	readonly MAPLE_ROOT_PASSWORD: Option.Option<Redacted.Redacted>
	readonly MAPLE_SESSION_SIGNING_SECRET: Option.Option<Redacted.Redacted>
	readonly MAPLE_DEFAULT_ORG_ID: string
	readonly MAPLE_INGEST_KEY_ENCRYPTION_KEY: Redacted.Redacted
	/** Comma-separated keys accepted for opening stored secrets only (docs/secret-encryption.md). */
	readonly MAPLE_INGEST_KEY_DECRYPTION_KEYS: Option.Option<Redacted.Redacted>
	readonly MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: Redacted.Redacted
	/**
	 * Keyed HMAC for dashboard share-link tokens. Optional here, and required by
	 * `alchemy.run.ts`, so a deploy without it fails loudly while the many test
	 * suites that never touch sharing need no stub. Absent at runtime, every
	 * share operation fails with `ShareNotConfiguredError` rather than silently
	 * hashing under a fallback key.
	 */
	readonly MAPLE_SHARE_TOKEN_HMAC_KEY: Option.Option<Redacted.Redacted>
	readonly MAPLE_INGEST_PUBLIC_URL: string
	readonly MAPLE_APP_BASE_URL: string
	/** Products besides Maple, as JSON (`@maple/domain/product`); parsed into `EnvApi.products`. */
	readonly MAPLE_PRODUCTS: Option.Option<string>
	/**
	 * This worker's own canonical public origin, e.g. `https://api.maple.dev`.
	 * Anything the API publishes about itself — the MCP `server.json` remote URL,
	 * the discovery index — must be built from this, never from the request's
	 * `Host`/`X-Forwarded-*` headers, which a client controls.
	 */
	readonly MAPLE_API_BASE_URL: string
	/** Deployment environment (`production`, `pr-<n>`, `development`) — set by alchemy from the stage. */
	readonly MAPLE_ENVIRONMENT: string
	/** The regional instance this worker belongs to, derived by the stack from the stage (`prd-eu` → `eu`). */
	readonly MAPLE_REGION: MapleRegion
	/** Route every org to the managed warehouse; honoured only in development. */
	readonly MAPLE_IGNORE_ORG_CLICKHOUSE: boolean
	readonly CLERK_SECRET_KEY: Option.Option<Redacted.Redacted>
	readonly CLERK_PUBLISHABLE_KEY: Option.Option<string>
	readonly CLERK_JWT_KEY: Option.Option<Redacted.Redacted>
	readonly MAPLE_ORG_ID_OVERRIDE: Option.Option<string>
	/** Dev-only opt-in: the org pin admits a non-member with their session role. */
	readonly MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS: boolean
	/**
	 * Self-observability ingest key (`@maple-dev/effect-sdk` reads the same variable
	 * for OTLP export). Also the default credential for server-side product events.
	 */
	readonly MAPLE_INGEST_KEY: Option.Option<Redacted.Redacted>
	/** Ingest gateway base URL for the SDK's OTLP export; product events reuse it, falling back to MAPLE_INGEST_PUBLIC_URL. */
	readonly MAPLE_ENDPOINT: Option.Option<string>
	readonly INTERNAL_SERVICE_TOKEN: Option.Option<Redacted.Redacted>
	/** The org Maple's own team and telemetry live in; the only one that reads agent feedback across orgs. */
	readonly MAPLE_INTERNAL_ORG_ID: Option.Option<string>
	readonly EMAIL_FROM: string
	/**
	 * Resolved config for every chat connector the registry ships, keyed by the
	 * name the connector declared. The catalog stays platform-neutral on purpose:
	 * the names live in the connector directory, and a connector whose values are
	 * absent is simply reported as unavailable.
	 */
	readonly CHAT_CONNECTOR_CONFIG: ChatConnectorConfig
	/**
	 * The deployment-wide config every chat connector's OUTBOUND half declared, for posting an
	 * alert and listing where one can go. Same neutrality as the install map; absent names are
	 * left out, and the platform's refusal reports the gap.
	 */
	readonly CHAT_CONNECTOR_OUTBOUND_CONFIG: ConnectorConfig
	/**
	 * Apple Push Notification service — token auth for the iOS app. These two and
	 * `ApnsPrivateKey` must be set for push to be live; otherwise the fan-out is a no-op and
	 * device registration still works (so a later key drop needs no client
	 * change).
	 */
	readonly APNS_TEAM_ID: Option.Option<string>
	readonly APNS_KEY_ID: Option.Option<string>
}

const portConfig = Config.Number("PORT").pipe(Config.withDefault(3472))

const envConfig = Config.all({
	PORT: portConfig,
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
	MAPLE_AUTH_MODE: stringWithDefault("MAPLE_AUTH_MODE", "self_hosted"),
	SHADOW_INTERNAL_TOKEN: optionalRedacted("SHADOW_INTERNAL_TOKEN"),
	MAPLE_ROOT_PASSWORD: optionalRedacted("MAPLE_ROOT_PASSWORD"),
	MAPLE_SESSION_SIGNING_SECRET: optionalRedacted("MAPLE_SESSION_SIGNING_SECRET"),
	MAPLE_DEFAULT_ORG_ID: stringWithDefault("MAPLE_DEFAULT_ORG_ID", "default"),
	MAPLE_INGEST_KEY_ENCRYPTION_KEY: Config.Redacted("MAPLE_INGEST_KEY_ENCRYPTION_KEY"),
	MAPLE_INGEST_KEY_DECRYPTION_KEYS: optionalRedacted("MAPLE_INGEST_KEY_DECRYPTION_KEYS"),
	MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: Config.Redacted("MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY"),
	MAPLE_SHARE_TOKEN_HMAC_KEY: optionalRedacted("MAPLE_SHARE_TOKEN_HMAC_KEY"),
	MAPLE_INGEST_PUBLIC_URL: stringWithDefault("MAPLE_INGEST_PUBLIC_URL", "http://127.0.0.1:3474"),
	MAPLE_APP_BASE_URL: stringWithDefault("MAPLE_APP_BASE_URL", "http://127.0.0.1:3471"),
	MAPLE_PRODUCTS: optionalString("MAPLE_PRODUCTS"),
	MAPLE_API_BASE_URL: stringWithDefault("MAPLE_API_BASE_URL", "http://127.0.0.1:3472"),
	MAPLE_ENVIRONMENT: stringWithDefault("MAPLE_ENVIRONMENT", "development"),
	MAPLE_REGION: stringWithDefault("MAPLE_REGION", "us").pipe(Config.map(parseMapleRegion)),
	MAPLE_IGNORE_ORG_CLICKHOUSE: stringWithDefault("MAPLE_IGNORE_ORG_CLICKHOUSE", "false").pipe(
		Config.map((value) => value === "1" || value === "true"),
	),
	CLERK_SECRET_KEY: optionalRedacted("CLERK_SECRET_KEY"),
	CLERK_PUBLISHABLE_KEY: optionalString("CLERK_PUBLISHABLE_KEY"),
	CLERK_JWT_KEY: optionalRedacted("CLERK_JWT_KEY"),
	MAPLE_ORG_ID_OVERRIDE: optionalString("MAPLE_ORG_ID_OVERRIDE"),
	MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS: stringWithDefault(
		"MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS",
		"false",
	).pipe(Config.map((value) => value === "1" || value === "true")),
	MAPLE_INGEST_KEY: optionalRedacted("MAPLE_INGEST_KEY"),
	MAPLE_ENDPOINT: optionalString("MAPLE_ENDPOINT"),
	INTERNAL_SERVICE_TOKEN: optionalRedacted("INTERNAL_SERVICE_TOKEN"),
	MAPLE_INTERNAL_ORG_ID: optionalString("MAPLE_INTERNAL_ORG_ID"),
	EMAIL_FROM: stringWithDefault("EMAIL_FROM", "Maple <notifications@noreply.maple.dev>"),
	CHAT_CONNECTOR_CONFIG: chatConnectorConfig,
	CHAT_CONNECTOR_OUTBOUND_CONFIG: chatConnectorOutboundConfig,
	APNS_TEAM_ID: optionalString("APNS_TEAM_ID"),
	APNS_KEY_ID: optionalString("APNS_KEY_ID"),
})

const makeEnv = Effect.gen(function* () {
	const env: EnvConfig = yield* envConfig

	if (Str.trim(env.MAPLE_DEFAULT_ORG_ID).length === 0) {
		return yield* new EnvValidationError({ message: "MAPLE_DEFAULT_ORG_ID cannot be empty" })
	}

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

	const parsedAuthMode = parseAuthMode(env.MAPLE_AUTH_MODE)
	if (Result.isFailure(parsedAuthMode)) {
		return yield* new EnvValidationError({ message: parsedAuthMode.failure })
	}
	const authMode = parsedAuthMode.success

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
		yield* Effect.logWarning(
			"TINYBIRD_TOKEN and TINYBIRD_SIGNING_KEY are identical; use a least-privilege runtime token instead of the workspace admin token",
		)
	}

	if (authMode !== "clerk" && Option.isNone(env.MAPLE_ROOT_PASSWORD)) {
		return yield* new EnvValidationError({
			message: "MAPLE_ROOT_PASSWORD is required when MAPLE_AUTH_MODE=self_hosted",
		})
	}

	if (authMode === "clerk" && Option.isNone(env.CLERK_SECRET_KEY)) {
		return yield* new EnvValidationError({
			message: "CLERK_SECRET_KEY is required when MAPLE_AUTH_MODE=clerk",
		})
	}

	if (authMode !== "clerk" && Option.isSome(env.MAPLE_ROOT_PASSWORD)) {
		const problem = rootPasswordProblem(Redacted.value(env.MAPLE_ROOT_PASSWORD.value))
		if (problem !== undefined) return yield* new EnvValidationError({ message: problem })
		if (Option.isNone(env.MAPLE_SESSION_SIGNING_SECRET)) {
			yield* Effect.logWarning(
				"MAPLE_SESSION_SIGNING_SECRET is not set; session tokens are signed from the root password. Set it to `openssl rand -base64 32`.",
			)
		}
	}

	// A bad product list fails the boot: its orgs' links and origins would silently go to Maple.
	const products = parseProducts(Option.getOrUndefined(env.MAPLE_PRODUCTS), env.MAPLE_APP_BASE_URL)
	if (Result.isFailure(products)) {
		return yield* new EnvValidationError({ message: products.failure })
	}

	return Env.of({
		...env,
		MAPLE_AUTH_MODE: authMode,
		products: products.success,
		secretKeyring: secretKeyringFrom({
			primary: Redacted.value(env.MAPLE_INGEST_KEY_ENCRYPTION_KEY),
			decryptOnly: Option.map(env.MAPLE_INGEST_KEY_DECRYPTION_KEYS, Redacted.value),
		}),
		ingestKeyLookupHmacKey: ingestKeyLookupHmacKeyFrom(
			Redacted.value(env.MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY),
		),
	})
})

/**
 * Whether the managed read backend is Tinybird (its query API, or its ClickHouse gateway) and not a
 * vanilla ClickHouse. Only Tinybird has a per-org token, so only there do org-scoped reads apply.
 */
export const managedReadsAreTinybird = (
	env: Pick<EnvConfig, "CLICKHOUSE_URL" | "CLICKHOUSE_PROVIDER">,
): boolean => Option.isNone(env.CLICKHOUSE_URL) || env.CLICKHOUSE_PROVIDER === "tinybird"

/**
 * Whether a tenant read runs on an org-scoped token: managed reads are Tinybird and the signing key
 * is set. Multi-org deployments must set it (checked at boot); single-org self-hosted may not.
 */
export const orgScopedReadsApply = (
	env: Pick<EnvConfig, "CLICKHOUSE_URL" | "CLICKHOUSE_PROVIDER" | "TINYBIRD_SIGNING_KEY">,
): boolean => managedReadsAreTinybird(env) && Option.isSome(env.TINYBIRD_SIGNING_KEY)

/** The config, plus the keys every service that encrypts or hashes would otherwise parse itself. */
export interface EnvApi extends EnvConfig {
	/** The products besides Maple this deploy serves, from `MAPLE_PRODUCTS`; empty by default. */
	readonly products: Products
	/** The keys stored secrets are sealed and opened with; read through `secretKeyringFromEnv`. */
	readonly secretKeyring: Result.Result<SecretKeyring, string>
	/** `MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY`, trimmed; read through `ingestKeyLookupHmacKey`. */
	readonly ingestKeyLookupHmacKey: Result.Result<string, string>
}

export class Env extends Context.Service<Env, EnvApi>()("@maple/backend/lib/Env") {
	static readonly layer = Layer.effect(this, makeEnv)
}
