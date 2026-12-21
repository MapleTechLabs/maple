import type { ChatConnectorConfig, ConnectorConfig } from "@maple/chat-platform"
import { chatConnectorConfig, chatConnectorOutboundConfig } from "@maple/chat-platform/config"
import { optionalRedacted, optionalString, stringWithDefault } from "@maple/infra/config-helpers"
import { Config, Context, Effect, Layer, Option, Redacted, Result } from "effect"
import { type MapleRegion, parseMapleRegion } from "@maple/domain/organization-regions"
import { parseProducts, type Products } from "@maple/domain/product"
import { type SecretKeyring, secretKeyringFrom } from "./SecretBox"
import { EnvValidationError, readAuthMode, refuseBlankDefaultOrg } from "./boot-config"

export interface EnvConfig {
	readonly PORT: number
	readonly MAPLE_AUTH_MODE: string
	readonly SHADOW_INTERNAL_TOKEN: Option.Option<Redacted.Redacted>
	readonly MAPLE_DEFAULT_ORG_ID: string
	readonly MAPLE_INGEST_KEY_ENCRYPTION_KEY: Redacted.Redacted
	/** Comma-separated keys accepted for opening stored secrets only (docs/secret-encryption.md). */
	readonly MAPLE_INGEST_KEY_DECRYPTION_KEYS: Option.Option<Redacted.Redacted>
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
	SHADOW_INTERNAL_TOKEN: optionalRedacted("SHADOW_INTERNAL_TOKEN"),
	MAPLE_DEFAULT_ORG_ID: stringWithDefault("MAPLE_DEFAULT_ORG_ID", "default"),
	MAPLE_INGEST_KEY_ENCRYPTION_KEY: Config.Redacted("MAPLE_INGEST_KEY_ENCRYPTION_KEY"),
	MAPLE_INGEST_KEY_DECRYPTION_KEYS: optionalRedacted("MAPLE_INGEST_KEY_DECRYPTION_KEYS"),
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
	const env = yield* envConfig
	const authMode = yield* readAuthMode
	yield* refuseBlankDefaultOrg(env.MAPLE_DEFAULT_ORG_ID)

	if (authMode === "clerk" && Option.isNone(env.CLERK_SECRET_KEY)) {
		return yield* new EnvValidationError({
			message: "CLERK_SECRET_KEY is required when MAPLE_AUTH_MODE=clerk",
		})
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
	})
})

/** The config, plus the keys every service that encrypts or hashes would otherwise parse itself. */
export interface EnvApi extends EnvConfig {
	/** The products besides Maple this deploy serves, from `MAPLE_PRODUCTS`; empty by default. */
	readonly products: Products
	/** The keys stored secrets are sealed and opened with; read through `secretKeyringFromEnv`. */
	readonly secretKeyring: Result.Result<SecretKeyring, string>
}

/**
 * What Maple's service graph reads in every Worker. A capability only some Workers have is its own
 * service, so a graph that uses it does not build without it: `WarehouseConfig`,
 * `SessionAuthConfig`, `CredentialLookupKey`.
 */
export class Env extends Context.Service<Env, EnvApi>()("@maple/backend/lib/Env") {
	static readonly layer = Layer.effect(this, makeEnv)
}
