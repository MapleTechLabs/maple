// `Env` beside the secrets services read as their own services, all from the test's ConfigProvider,
// so a test that sets `GITHUB_APP_PRIVATE_KEY` in its config still hands it to the GitHub client.
import { ConfigProvider, Layer, Record as Rec } from "effect"
import {
	ApnsPrivateKey,
	AutumnWebhookSecret,
	ClerkWebhookSecret,
	CloudflareOAuthClientSecret,
	GcpServiceAccountKey,
	GithubAppClientSecret,
	GithubAppPrivateKey,
	GithubAppWebhookSecret,
	LinearOAuthClientSecret,
	PlanetScaleOAuthClientSecret,
	PreviewSigninKey,
	ProductEventsIngestKey,
	SandboxInternalServiceToken,
	ScraperInternalToken,
	SearchConsoleClientSecret,
	StatusDomainsApiToken,
	StripeSecretKey,
	SupabaseOAuthClientSecret,
	SupportSlackBotToken,
} from "@maple/infra/secrets"
import { CredentialLookupKey } from "@maple/backend-platform/CredentialLookupKey"
import { Env } from "@maple/backend-platform/Env"
import { SessionAuthConfig } from "@maple/backend-platform/SessionAuthConfig"
import { WarehouseConfig } from "@maple/backend-platform/WarehouseConfig"

const RuntimeSecretsTestLive = Layer.mergeAll(
	ApnsPrivateKey.layer,
	AutumnWebhookSecret.layer,
	ClerkWebhookSecret.layer,
	CloudflareOAuthClientSecret.layer,
	GcpServiceAccountKey.layer,
	GithubAppClientSecret.layer,
	GithubAppPrivateKey.layer,
	GithubAppWebhookSecret.layer,
	LinearOAuthClientSecret.layer,
	PlanetScaleOAuthClientSecret.layer,
	PreviewSigninKey.layer,
	ProductEventsIngestKey.layer,
	SandboxInternalServiceToken.layer,
	ScraperInternalToken.layer,
	SearchConsoleClientSecret.layer,
	StatusDomainsApiToken.layer,
	StripeSecretKey.layer,
	SupabaseOAuthClientSecret.layer,
	SupportSlackBotToken.layer,
)

/** `Env` and every capability config for tests, with every runtime secret service a Worker root provides. */
export const EnvTestLive = Layer.mergeAll(
	Env.layer,
	CredentialLookupKey.layer,
	SessionAuthConfig.layer,
	WarehouseConfig.layer,
	RuntimeSecretsTestLive,
)

const DEFAULT_TEST_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString("base64")

/** Minimal valid `Env` config map for tests; pass only the domain-specific overrides a test cares about. */
export const testEnvConfig = (overrides: Readonly<Record<string, unknown>> = {}): Record<string, unknown> => {
	const merged = new Map<string, unknown>([
		["PORT", "3472"],
		["TINYBIRD_HOST", "https://api.tinybird.co"],
		["TINYBIRD_TOKEN", "test-token"],
		["MAPLE_AUTH_MODE", "self_hosted"],
		["MAPLE_ROOT_PASSWORD", "test-root-password"],
		["MAPLE_DEFAULT_ORG_ID", "default"],
		["MAPLE_INGEST_KEY_ENCRYPTION_KEY", DEFAULT_TEST_ENCRYPTION_KEY],
		["MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY", "maple-test-lookup-secret"],
		["MAPLE_INGEST_PUBLIC_URL", "https://ingest.test/"],
		["MAPLE_APP_BASE_URL", "http://127.0.0.1:3471"],
		["MAPLE_API_BASE_URL", "http://127.0.0.1:3472"],
	])
	for (const [key, value] of Rec.toEntries(overrides)) {
		if (value === undefined) merged.delete(key)
		else merged.set(key, value)
	}
	return Rec.fromEntries(merged)
}

/** `EnvTestLive` backed by `testEnvConfig(overrides)`. */
export const testEnvLayer = (overrides: Readonly<Record<string, unknown>> = {}) =>
	EnvTestLive.pipe(
		Layer.provideMerge(ConfigProvider.layer(ConfigProvider.fromUnknown(testEnvConfig(overrides)))),
	)
