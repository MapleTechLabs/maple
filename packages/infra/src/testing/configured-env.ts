/**
 * Test support: the env a deploy hands a Worker, resolved exactly as the Worker's props resolve it
 * (`resolveWorkerEnv`), so a test can build the Worker's real layer graph from that and nothing else.
 */
import { Array as Arr, type Config, ConfigProvider, Effect, Order, Record as Rec, Redacted } from "effect"
import type { MapleDomains, MapleStage } from "../cloudflare/stage.ts"
import type { MapleRegion } from "../region.ts"
import type { SecretConsumer } from "../secret.ts"
import { resolveWorkerEnv } from "../secret-guard.ts"
import * as Catalog from "../secrets.ts"

const secrets = Rec.values(Catalog)
const KEY = Buffer.alloc(32, 7).toString("base64")

/** The least a self-hosted, single-org dev stage sets. */
const SELF_HOSTED = {
	TINYBIRD_HOST: "https://warehouse.invalid",
	TINYBIRD_TOKEN: "offline-token",
	MAPLE_ROOT_PASSWORD: "offline-root-password",
	MAPLE_INGEST_KEY_ENCRYPTION_KEY: KEY,
	MAPLE_INGEST_KEY_LOOKUP_HMAC_KEY: "offline-lookup-key",
	MAPLE_SHARE_TOKEN_HMAC_KEY: "offline-share-key",
	SANDBOX_INTERNAL_SERVICE_TOKEN: "offline-sandbox-token",
}

/** A multi-org deploy whose environment holds every secret in the catalog. */
const CLERK = {
	...Rec.fromIterableWith(secrets, (secret): [string, string] => [
		secret.envKey,
		`offline-${secret.envKey}`,
	]),
	...SELF_HOSTED,
	MAPLE_INGEST_KEY_DECRYPTION_KEYS: Buffer.alloc(32, 8).toString("base64"),
	MAPLE_AUTH_MODE: "clerk",
	TINYBIRD_WORKSPACE_ID: "offline-workspace",
	CLICKHOUSE_URL: "https://clickhouse.invalid",
	CLICKHOUSE_PROVIDER: "clickhouse",
	CLICKHOUSE_ACCESS_CLIENT_ID: "offline-access-client",
}

/** The same deploy reading Tinybird, where a multi-org Worker refuses to boot without the signing key. */
const CLERK_TINYBIRD = {
	...CLERK,
	CLICKHOUSE_URL: "",
	CLICKHOUSE_PROVIDER: "",
	CLICKHOUSE_ACCESS_CLIENT_ID: "",
	CLICKHOUSE_ACCESS_CLIENT_SECRET: "",
}

interface DeployCase {
	readonly name: string
	readonly stage: MapleStage
	readonly region: MapleRegion
	readonly domains: MapleDomains
	readonly environment: Record<string, string>
}

/** Every kind of deploy a Worker must boot on. */
export const DEPLOY_CASES: ReadonlyArray<DeployCase> = [
	{ name: "prd", stage: { kind: "prd" }, region: "us", domains: {}, environment: CLERK_TINYBIRD },
	{ name: "prd-eu", stage: { kind: "prd" }, region: "eu", domains: {}, environment: CLERK },
	{ name: "preview", stage: { kind: "pr", prNumber: 1 }, region: "us", domains: {}, environment: CLERK },
	{
		name: "self-hosted dev",
		stage: { kind: "dev", name: "test" },
		region: "us",
		domains: {},
		environment: SELF_HOSTED,
	},
]

/** The env `consumer` is bound, as its runtime reads it. */
export const configuredEnv = <A extends Record<string, unknown>>(
	consumer: SecretConsumer,
	config: Config.Config<A>,
	environment: Record<string, string>,
) =>
	resolveWorkerEnv(consumer, config).pipe(
		Effect.provideService(ConfigProvider.ConfigProvider, ConfigProvider.fromUnknown(environment)),
		Effect.map((env): Record<string, unknown> =>
			Rec.map(env, (value) => (Redacted.isRedacted(value) ? Redacted.value(value) : value)),
		),
	)

const sorted = Arr.sort(Order.String)

/** The catalog secrets among `envs`' keys, by bound name. */
export const boundSecrets = (envs: ReadonlyArray<Record<string, unknown>>) =>
	sorted(
		Arr.filter(
			Arr.map(secrets, (secret) => secret.boundAs),
			(name) => Arr.some(envs, (env) => Rec.has(env, name)),
		),
	)

/** The secrets the catalog grants `consumer`, by bound name. */
export const grantedSecrets = (consumer: SecretConsumer) =>
	sorted(
		Arr.map(
			Arr.filter(secrets, (secret) => secret.meta.consumers.includes(consumer)),
			(secret) => secret.boundAs,
		),
	)
