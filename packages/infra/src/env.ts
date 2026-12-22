import * as Config from "effect/Config"
import * as Option from "effect/Option"
import * as Redacted from "effect/Redacted"
import { requiredTrimmed, trimmedOption } from "./config-helpers.ts"
import type { MapleDomains, MapleStage } from "./cloudflare/stage.ts"
import {
	PRD_DOMAINS,
	prdOrigin,
	resolveDeploymentEnvironment,
	resolveWorkerName,
} from "./cloudflare/stage.ts"
import { DEFAULT_MAPLE_REGION, type MapleRegion } from "./region.ts"
import type { SecretBinding } from "./secret.ts"
import * as Secrets from "./secrets.ts"
import { Array as Arr, String as Str } from "effect"

/**
 * Deploy-time Worker env, as effect `Config`s: never read `process.env`, which misses alchemy's
 * `.env` / `--env-file` provider. Values are trimmed (blank = absent), absent optional keys are
 * omitted (never `""`). A secret is a class from `./secrets.ts`, resolved through
 * `resolveWorkerEnv` (`./secret-guard.ts`), which is what holds a deployable to its grants.
 */

export type PlainEnv = Record<string, string>
/** A union-valued record: a plain value or a secret per key. */
export type WorkerEnv = Record<string, string | Redacted.Redacted>

const entry = <A>(key: string, value: Option.Option<A>): Record<string, A> =>
	Option.match(value, { onNone: () => ({}), onSome: (v) => ({ [key]: v }) })

/** Merge several partial-record configs into one. */
export const merge = (...parts: ReadonlyArray<Config.Config<Partial<WorkerEnv>>>): Config.Config<WorkerEnv> =>
	Config.all(parts).pipe(
		Config.map(
			(records: ReadonlyArray<Partial<WorkerEnv>>) => Object.assign({}, ...records) as WorkerEnv,
		),
	)

/** Required plain value, trimmed; blank fails with a `ConfigError`. */
export const requiredPlain = requiredTrimmed

/** Required plain value as a single-entry record, for spreading into a group. */
export const requirePlainEntry = (key: string): Config.Config<PlainEnv> =>
	requiredPlain(key).pipe(Config.map((value) => ({ [key]: value })))

/** Optional plain value, omitted when unset. `fallback` applies only if the key is absent. */
export const optionalPlain = (key: string, fallback?: string): Config.Config<PlainEnv> =>
	trimmedOption(key).pipe(
		Config.map((value) => {
			const resolved =
				Option.getOrUndefined(value) ??
				Option.getOrUndefined(Option.map(Option.fromUndefinedOr(fallback), Str.trim))
			return resolved ? { [key]: resolved } : {}
		}),
	)

/**
 * An optional secret by name, for a registry that declares its own keys (the chat connectors').
 * Maple's own secrets are the classes in `./secrets.ts`, never a name passed here.
 */
const registrySecret = (key: string): Config.Config<SecretBinding> =>
	trimmedOption(key).pipe(Config.map((value) => entry(key, Option.map(value, Redacted.make))))

/** The first present-and-non-blank of `keys`, else `fallback`. For build vars with a `VITE_` twin. */
export const plainFrom = (keys: ReadonlyArray<string>, fallback: string): Config.Config<string> =>
	Config.all(Arr.map(keys, trimmedOption)).pipe(
		Config.map((values: ReadonlyArray<Option.Option<string>>) =>
			Option.getOrElse(Option.firstSomeOf(values), () => fallback),
		),
	)

/** Optional value whose default also applies to a BLANK var (unlike `Config.withDefault`). */
export const plainWithDefault = (key: string, fallback: string): Config.Config<PlainEnv> =>
	trimmedOption(key).pipe(Config.map((value) => ({ [key]: Option.getOrElse(value, () => fallback) })))

/**
 * A value the stack chooses; the environment cannot override it. Load-bearing for
 * `MAPLE_ENVIRONMENT`: a stray `production` on a preview would enable emails and alerting crons.
 */
export const derived = (key: string, value: string): Config.Config<PlainEnv> =>
	Config.succeed({ [key]: value })

/**
 * The deployed revision: the first set of `preferred`, `COMMIT_SHA`, `GITHUB_SHA`, else `""`. An
 * unstamped build makes the error evaluator reopen fixed issues on any occurrence.
 */
export const commitSha = (...preferred: ReadonlyArray<string>): Config.Config<string> =>
	plainFrom([...preferred, "COMMIT_SHA", "GITHUB_SHA"], "")

/** {@link commitSha} as `{ COMMIT_SHA }`, omitted when unknown. */
export const commitShaEnv = (...preferred: ReadonlyArray<string>): Config.Config<PlainEnv> =>
	commitSha(...preferred).pipe(Config.map((sha): PlainEnv => (sha === "" ? {} : { COMMIT_SHA: sha })))

/** The one sender address notification emails use; the `send_email` binding allows only it. */
export const NOTIFICATIONS_SENDER_ADDRESS = "notifications@noreply.maple.dev"

/**
 * Dev only: on a deploy a pin would point every session at one tenant. The local stack's pin names
 * a seeded org the dev user is not a member of, so it admits non-members.
 */
export const devOrgOverrideEnv = (stage: MapleStage): Config.Config<WorkerEnv> =>
	stage.kind === "dev"
		? merge(
				optionalPlain("MAPLE_ORG_ID_OVERRIDE"),
				plainWithDefault("MAPLE_ORG_ID_OVERRIDE_ADMITS_NONMEMBERS", "true"),
			)
		: merge()

/** Which auth mode the deploy runs, and the Clerk directory (members, org names) behind it. */
const identityEnv: Config.Config<WorkerEnv> = merge(
	plainWithDefault("MAPLE_AUTH_MODE", "self_hosted"),
	derived("CLERK_TELEMETRY_DISABLED", "1"),
	plainWithDefault("MAPLE_DEFAULT_ORG_ID", "default"),
	Secrets.ClerkSecretKey.optional,
)

/** What verifies and issues sessions (`SessionAuthConfig`), for Workers that serve signed-in requests. */
export const sessionEnv: Config.Config<WorkerEnv> = merge(
	Secrets.MapleRootPassword.optional,
	Secrets.MapleSessionSigningSecret.optional,
	optionalPlain("CLERK_PUBLISHABLE_KEY"),
	Secrets.ClerkJwtKey.optional,
)

/** Session auth for a Worker outside the shared service graph (electric-sync). */
export const authEnv: Config.Config<WorkerEnv> = merge(identityEnv, sessionEnv)

/** `SIGNING_KEY` + `WORKSPACE_ID` are required for raw-SQL alerts too. */
const tinybirdEnv: Config.Config<WorkerEnv> = merge(
	requirePlainEntry("TINYBIRD_HOST"),
	Secrets.TinybirdToken.required,
	Secrets.TinybirdSigningKey.optional,
	optionalPlain("TINYBIRD_WORKSPACE_ID"),
	optionalPlain("TINYBIRD_RAW_SQL_JWT_RPS_LIMIT"),
)

/**
 * The managed ClickHouse read endpoint; `WarehouseQueryService` reads through it when
 * `CLICKHOUSE_URL` is set. Shared by every Worker that queries, so they all read one warehouse.
 */
const clickhouseEnv: Config.Config<WorkerEnv> = merge(
	optionalPlain("CLICKHOUSE_URL"),
	plainWithDefault("CLICKHOUSE_PROVIDER", "tinybird"),
	optionalPlain("CLICKHOUSE_USER"),
	optionalPlain("CLICKHOUSE_DATABASE"),
	Secrets.ClickhousePassword.optional,
	optionalPlain("CLICKHOUSE_ACCESS_CLIENT_ID"),
	Secrets.ClickhouseAccessClientSecret.optional,
)

/** Warehouse access (`WarehouseConfig`), for Workers that query it or write rows to it. */
export const warehouseEnv: Config.Config<WorkerEnv> = merge(
	tinybirdEnv,
	// One upstream for every Worker that queries, so each reads the warehouse the dashboard reads.
	clickhouseEnv,
	// Dev-only; the runtime ignores it outside MAPLE_ENVIRONMENT=development.
	optionalPlain("MAPLE_IGNORE_ORG_CLICKHOUSE"),
)

/** The keyring stored secrets are sealed and opened with. */
const secretKeyringEnv: Config.Config<WorkerEnv> = merge(
	Secrets.IngestKeyEncryptionKey.required,
	Secrets.IngestKeyDecryptionKeys.optional,
)

/**
 * The HMAC key credentials are looked up by and unsubscribe links are signed with
 * (`CredentialLookupKey`), for Workers that resolve or mint them.
 */
export const credentialLookupEnv: Config.Config<WorkerEnv> = Secrets.IngestKeyLookupHmacKey.required

/** Public URLs for links, defaulting to the deploy's own hostnames (else production's). */
export const appUrlsEnv = (domains: MapleDomains = {}): Config.Config<WorkerEnv> =>
	merge(
		// Derived where the deploy has its own gateway: a preview must hand out its own endpoint.
		domains.ingest
			? derived("MAPLE_INGEST_PUBLIC_URL", `https://${domains.ingest}`)
			: plainWithDefault("MAPLE_INGEST_PUBLIC_URL", prdOrigin("ingest")),
		plainWithDefault("MAPLE_APP_BASE_URL", `https://${domains.web ?? PRD_DOMAINS.web}`),
		// Products besides Maple served by this API (JSON, `@maple/domain/product`): configuration,
		// not a secret. Absent means Maple only; each product deploys its own app.
		optionalPlain("MAPLE_PRODUCTS"),
		// Canonical API origin for self-published URLs (MCP `server.json`, email one-click
		// unsubscribe), never forwarded headers.
		domains.api
			? derived("MAPLE_API_BASE_URL", `https://${domains.api}`)
			: plainWithDefault("MAPLE_API_BASE_URL", prdOrigin("api")),
		plainWithDefault("EMAIL_FROM", `Maple <${NOTIFICATIONS_SENDER_ADDRESS}>`),
	)

/**
 * The hostname customers CNAME a status page's custom domain to. It is also the zone's Cloudflare
 * for SaaS fallback origin, declared by the US prd deploy (`declareStatusDomainsOrigin` in
 * `cloudflare/status-pages.ts`), and shared by every stage and instance on the zone.
 */
export const STATUS_DOMAINS_CNAME_TARGET = "status-domains.maple.dev"

/**
 * Status page custom domains (docs/status-page-custom-domains.md): the zone and a token that may
 * edit its custom hostnames and Worker routes. Either unset (every dev stage by default) leaves
 * custom domains unavailable. The status Worker's name is where per-hostname routes point. Bound
 * by api and alerting only, the two Workers that build `CloudflareCustomHostnames`.
 */
export const statusDomainsEnv = (
	stage: MapleStage,
	region: MapleRegion = DEFAULT_MAPLE_REGION,
): Config.Config<WorkerEnv> =>
	merge(
		optionalPlain("MAPLE_STATUS_DOMAINS_ZONE_ID"),
		Secrets.StatusDomainsApiToken.optional,
		plainWithDefault("MAPLE_STATUS_DOMAINS_CNAME_TARGET", STATUS_DOMAINS_CNAME_TARGET),
		derived("MAPLE_STATUS_WORKER_NAME", resolveWorkerName("status", stage, region)),
	)

/** The Worker's own OTLP export, stamped with its revision ({@link commitShaEnv}). */
export const selfObservabilityEnv = (
	stage: MapleStage,
	region: MapleRegion = DEFAULT_MAPLE_REGION,
): Config.Config<WorkerEnv> =>
	merge(
		// Optional on dev only (absent = self-observability off). Bound as MAPLE_INGEST_KEY.
		stage.kind === "dev" ? Secrets.OtelIngestKey.optional : Secrets.OtelIngestKey.required,
		optionalPlain("MAPLE_ENDPOINT"),
		derived("MAPLE_ENVIRONMENT", resolveDeploymentEnvironment(stage)),
		// Read for Durable Object jurisdiction (`layerChatSessions`).
		derived("MAPLE_REGION", region),
		// Tells the instances apart in the shared internal org.
		derived("OTEL_RESOURCE_ATTRIBUTES", `maple.region=${region}`),
		commitShaEnv(),
	)

/**
 * prd services deployed together that must report the same revision. Not ingest or scraper:
 * each reports the last commit that touched its own directory (`INGEST_COMMIT_SHA`,
 * `SCRAPER_COMMIT_SHA`). Fed directly into `declareSelfMonitoring` (`@maple/infra/self-monitoring`)
 * to generate the "Prod revision skew" alert rule SQL in Alchemy.
 */
export const PRD_LOCKSTEP_REVISION_SERVICES = [
	"alerting",
	"audit-archive",
	"electric-sync",
	"maple-ai",
	"maple-api",
	"maple-chat-bot",
	"maple-security-audit",
	"maple-web",
	"org-eraser",
	"pollers",
	"status",
] as const

/** Each declared config key as an optional plain value or secret; unset means unavailable. */
export const configKeysEnv = (
	keys: ReadonlyArray<{ readonly name: string; readonly secret: boolean }>,
): Config.Config<WorkerEnv> =>
	merge(...Arr.map(keys, (key) => (key.secret ? registrySecret(key.name) : optionalPlain(key.name))))

/** Linear OAuth client: api installs it, alerting refreshes the org's token at delivery time. */
export const linearOAuthEnv: Config.Config<WorkerEnv> = merge(
	optionalPlain("LINEAR_OAUTH_CLIENT_ID"),
	Secrets.LinearOAuthClientSecret.optional,
)

/** Google Search Console OAuth client: api connects, pollers' importer refreshes, maple-ai reports it. */
export const searchConsoleOAuthEnv: Config.Config<WorkerEnv> = merge(
	optionalPlain("GOOGLE_SEARCH_CONSOLE_CLIENT_ID"),
	Secrets.SearchConsoleClientSecret.optional,
)

/**
 * What every Worker running Maple's service graph reads (`Env`): identity, the secret keyring,
 * public URLs, self-telemetry and billing. The rest is per capability, added by the Workers that
 * have it: `warehouseEnv`, `sessionEnv`, `credentialLookupEnv`, `githubAppSourceEnv`.
 * MAPLE_ENVIRONMENT stays stage-derived: it gates the non-prod cron skip and `EmailService.emailAllowed`.
 */
export const coreServerEnv = (
	stage: MapleStage,
	region: MapleRegion,
	domains: MapleDomains,
): Config.Config<WorkerEnv> =>
	merge(
		identityEnv,
		secretKeyringEnv,
		appUrlsEnv(domains),
		selfObservabilityEnv(stage, region),
		// Without it billing and the BYOK entitlement fail open.
		Secrets.AutumnSecretKey.optional,
	)

/** Cloudflare account integration (account OAuth — Authorization Code + PKCE). */
export const cloudflareOAuthEnv: Config.Config<WorkerEnv> = merge(
	optionalPlain("CLOUDFLARE_OAUTH_CLIENT_ID"),
	Secrets.CloudflareOAuthClientSecret.optional,
	optionalPlain("CLOUDFLARE_OAUTH_SCOPES"),
	optionalPlain("CLOUDFLARE_OAUTH_AUTHORIZE_URL"),
	optionalPlain("CLOUDFLARE_OAUTH_TOKEN_URL"),
	optionalPlain("CLOUDFLARE_OAUTH_REVOKE_URL"),
	optionalPlain("MAPLE_CLOUDFLARE_API_BASE_URL"),
)

/** PlanetScale integration (OAuth application — confidential client, no PKCE). */
export const planetScaleOAuthEnv: Config.Config<WorkerEnv> = merge(
	optionalPlain("PLANETSCALE_OAUTH_CLIENT_ID"),
	Secrets.PlanetScaleOAuthClientSecret.optional,
	optionalPlain("PLANETSCALE_OAUTH_AUTHORIZE_URL"),
	optionalPlain("PLANETSCALE_OAUTH_TOKEN_URL"),
	optionalPlain("PLANETSCALE_OAUTH_TOKEN_INFO_URL"),
	optionalPlain("MAPLE_PLANETSCALE_API_BASE_URL"),
)

/** Supabase integration (Management API OAuth app: confidential client with PKCE). */
export const supabaseOAuthEnv: Config.Config<WorkerEnv> = merge(
	optionalPlain("SUPABASE_OAUTH_CLIENT_ID"),
	Secrets.SupabaseOAuthClientSecret.optional,
	optionalPlain("MAPLE_SUPABASE_API_BASE_URL"),
)

/**
 * The GitHub App as a repository reader. The install flow's client id/secret and the webhook
 * secret stay api-only.
 */
export const githubAppSourceEnv: Config.Config<WorkerEnv> = merge(
	optionalPlain("GITHUB_APP_ID"),
	optionalPlain("GITHUB_APP_SLUG"),
	Secrets.GithubAppPrivateKey.optional,
	optionalPlain("GITHUB_API_BASE_URL"),
)

/** Apple push (iOS app) — token auth; see `packages/backend/src/platform/Apns.ts`. */
export const apnsEnv: Config.Config<WorkerEnv> = merge(
	optionalPlain("APNS_TEAM_ID"),
	optionalPlain("APNS_KEY_ID"),
	Secrets.ApnsPrivateKey.optional,
	// App Attest for device credentials: App ID = <APNS_TEAM_ID>.<MAPLE_IOS_BUNDLE_ID>.
	optionalPlain("MAPLE_IOS_BUNDLE_ID"),
	optionalPlain("MAPLE_APP_ATTEST_ALLOW_DEVELOPMENT"),
)
