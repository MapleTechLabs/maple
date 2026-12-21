// The Maple stack: each Worker is its app's `src/worker.ts`; the ECS services (ingest,
// electric, scraper) are `create*` factories. Decision history lives in docs/infra.md.
import { appendFileSync } from "node:fs"
import path from "node:path"
import * as Alchemy from "alchemy"
import * as AWS from "@alchemy.run/aws"
import * as Cloudflare from "@alchemy.run/cloudflare"
import * as Command from "alchemy/Command"
import * as Neon from "@alchemy.run/neon"
import * as Output from "alchemy/Output"
import * as Planetscale from "@alchemy.run/planetscale"
import * as RemovalPolicy from "alchemy/RemovalPolicy"
import { ConfigError } from "effect/Config"
import { SourceError } from "effect/ConfigProvider"
import * as Effect from "effect/Effect"
import * as Layer from "effect/Layer"
import * as Redacted from "effect/Redacted"
import { AwsRegionMismatchError, resolveAwsRegion } from "@maple/infra/aws"
import { withSecretGuard } from "@maple/infra/secret-guard"
import {
	AlertingWorker,
	ApiWorker,
	AuditArchiveBucket,
	AiWorker,
	OrgEraserWorker,
	PollersWorker,
	SandboxWorker,
	SecurityAuditWorker,
	declareStatusDomainsOrigin,
	formatMapleDeployment,
	formatMapleStage,
	ManagedMapleDb,
	type MapleDbConsumer,
	type MapleDbLogin,
	type MapleDbResources,
	type MapleDeployment,
	MapleStack,
	type MapleStackContext,
	parseMapleDeploymentEffect,
	prdOrigin,
	resolveMapleDomains,
	shouldMintShadowToken,
	resolvePlanetscaleDatabase,
	resolveWorkerName,
} from "@maple/infra/cloudflare"
import { DB_ACCESS_ROLES, INGEST_GATEWAY_ROLE, POLLERS_ROLE, roleMembershipSql } from "@maple/db/roles"
import { INGEST_APPEND_TOKEN } from "@maple/domain/tinybird/ingest-token"
import { DbRoleMembership, mapleDbProviders } from "@maple/infra/role-membership"
import { deployedDomains, type MapleProfile, resolveMapleProfile } from "@maple/infra/profile"
import * as Acm from "@maple/infra/acm"
import { createAwsSecurityBaseline } from "@maple/infra/security-baseline"
import { optionalPlain, plainWithDefault, requiredPlain } from "@maple/infra/env"
import * as Portless from "@maple/alchemy-portless"
import { DEV_PROCESS_APPS, selectedDevApps, type DevApp } from "@maple/infra/dev-urls"
import {
	selfMapleProviders,
	uploadWebSourceMaps,
	uploadWorkerSourceMaps,
} from "@maple/infra/self-source-maps"
import { selfRecordDeploys } from "@maple/infra/self-deployments"
import { declareSelfMonitoring } from "@maple/infra/self-monitoring"
import { currentTinybirdRevision, TinybirdDeployment, tinybirdProviders } from "@maple/infra/tinybird"
import MapleAiLive, { MapleAi } from "./apps/ai/src/worker.ts"
import Alerting from "./apps/alerting/src/worker.ts"
import Pollers from "./apps/pollers/src/worker.ts"
import SecurityAudit from "./apps/security-audit/src/worker.ts"
import OrgEraser from "./apps/org-eraser/src/worker.ts"
import ChatBotLive, { ChatBot } from "./apps/chat-bot/src/worker.ts"
import MapleApi from "./apps/api/src/worker.ts"
import MapleSandbox from "./apps/sandbox/alchemy.run.ts"
import { createMapleElectric } from "./apps/electric/alchemy.run.ts"
import ElectricSync from "./apps/electric-sync/src/worker.ts"
import StatusWorker from "./apps/status/src/worker.ts"
import AuditArchiveWorker from "./apps/audit-archive/src/worker.ts"
import { createMapleIngest } from "./apps/ingest/alchemy.run.ts"
import { createShadowWorker } from "./apps/smart-alerts/alchemy.run.ts"
import { createMapleScraper } from "./apps/scraper/alchemy.run.ts"
import Landing from "./apps/landing/src/worker.ts"
import LocalUi from "./apps/local-ui/src/worker.ts"
import Web from "./apps/web/src/worker.ts"
import { WEB_SERVICE_NAME } from "./apps/web/src/platform/service-identity.ts"
import { WEB_SOURCE_MAPS_DIR } from "./apps/web/source-maps-dir.ts"
import { Array as Arr, String as Str } from "effect"

// Infisical defines CLOUDFLARE_DEFAULT_ACCOUNT_ID; alchemy reads CLOUDFLARE_ACCOUNT_ID.
if (!process.env.CLOUDFLARE_ACCOUNT_ID && process.env.CLOUDFLARE_DEFAULT_ACCOUNT_ID) {
	process.env.CLOUDFLARE_ACCOUNT_ID = process.env.CLOUDFLARE_DEFAULT_ACCOUNT_ID
}

// Inter-app URLs must be plain strings at plan time (`worker.url` is a lazy Output), so
// deployed stages use custom domains and dev stages fall back to env-supplied URLs.
const resolveUrl = (domain: string | undefined, envKey: string, fallback = "") =>
	domain
		? Effect.succeed(`https://${domain}`)
		: Effect.map(plainWithDefault(envKey, fallback), (record) => record[envKey] ?? fallback)

/** A typed deploy-setting failure as the `ConfigError` the stack can surface; the original is the cause. */
const asConfigError = (error: { readonly message: string }) =>
	Effect.fail(new ConfigError(new SourceError({ message: error.message, cause: error })))

/** Append `key=value` lines to the GitHub Actions step-output file, if any. */
const appendStepOutputs = (lines: string[]): void => {
	const file = process.env.GITHUB_OUTPUT
	if (file) {
		appendFileSync(file, `${Arr.join(lines, "\n")}\n`)
	}
}

/**
 * `alchemy dev` sets ALCHEMY_DEV on its exec child. Not stage-derived: a dev
 * stage can still be deployed, and this must stay false when it is.
 */
const isDevServer = process.env.ALCHEMY_DEV === "true"

/** The apps this dev run serves; undefined on a deploy, which is never partial. */
const devApps = isDevServer ? selectedDevApps() : undefined

/** Every resource is declared on every run; a subset run only leaves the others unserved. */
const workerDev = (app: DevApp) =>
	devApps === undefined ? undefined : devApps.has(app) ? Portless.workerDev(app) : Portless.workerUnserved

/** Inter-app URLs handed to the Workers as env, so `.env.local` cannot override them. */
const devEnv = devApps
	? {
			MAPLE_API_BASE_URL: Portless.routeUrl("api"),
			MAPLE_APP_BASE_URL: Portless.routeUrl("web"),
			MAPLE_ELECTRIC_SYNC_URL: Portless.routeUrl("electric-sync"),
			MAPLE_INGEST_URL: Portless.routeUrl("ingest"),
			MAPLE_STATUS_PAGE_BASE_URL: Portless.routeUrl("status"),
		}
	: undefined

/** A Hyperdrive config for every consumer of one shared config. */
const sharedHyperdrive = (connection: Cloudflare.Hyperdrive.Connection) => ({
	api: connection,
	ai: connection,
	"chat-bot": connection,
	alerting: connection,
	pollers: connection,
	"security-audit": connection,
})

/**
 * A PR's own Neon branch, migrated by its deploy, behind one Hyperdrive config. Branches fork the
 * `NEON_PROJECT_ID` project's empty default branch, whose project must allow logical replication.
 */
const declarePreviewDb = ({ stage, region }: MapleDeployment, profile: MapleProfile) =>
	Effect.gen(function* () {
		const branch = yield* Neon.Branch("maple-db-preview", {
			project: { projectId: yield* requiredPlain("NEON_PROJECT_ID") },
			name: formatMapleStage(stage),
			migrations: "packages/db/drizzle",
		})
		const hyperdrive = yield* Cloudflare.Hyperdrive.Connection("db-preview", {
			name: resolveWorkerName("db", stage, region),
			origin: branch.origin,
			caching: { disabled: true },
		})
		// The branch owner logs in everywhere; with logical replication on it may replicate.
		const login = (url: Output.Output<string>): MapleDbLogin => ({
			id: branch.branchId,
			url: Output.map(url, Redacted.make),
		})
		return {
			branch: branch.branchName,
			hyperdrives: sharedHyperdrive(hyperdrive),
			ingest: login(branch.pooledConnectionUri),
			electric: profile.deploys.electric ? login(branch.connectionUri) : undefined,
		} satisfies MapleDbResources
	})

/**
 * The gateway's login with no built-in role, granted `maple_ingest` (its tables and health columns
 * only) before the fleet uses it: the task env carries the id the grant echoes. Default on prd;
 * set `MAPLE_INGEST_DB_SCOPED_ROLE=0` (or `false`) only as an emergency rollback to the all-tables
 * login (docs/infra.md).
 */
const scopedIngestLogin = (database: string, schema: Planetscale.PostgresBranch) =>
	Effect.gen(function* () {
		const login = yield* Planetscale.PostgresRole("ingest-gateway-scoped", {
			database,
			branch: schema,
			inheritedRoles: [],
		})
		const membership = yield* DbRoleMembership("ingest-gateway-membership", {
			database,
			branch: schema.name,
			groupRole: INGEST_GATEWAY_ROLE,
			loginId: login.id,
			login: login.username,
			url: login.connectionUrlPooled,
		})
		// The URL comes back from the grant, so a failed grant never reaches the task secret.
		return { id: membership.loginId, url: membership.url }
	})

/**
 * The pollers' login with no built-in role, granted `maple_pollers` (`POLLERS_GRANTS`) before its
 * Hyperdrive config connects with it: the origin waits for the grant.
 */
const scopedPollersOrigin = (database: string, schema: Planetscale.PostgresBranch) =>
	Effect.gen(function* () {
		const login = yield* Planetscale.PostgresRole("db-pollers-scoped-role", {
			database,
			branch: schema,
			inheritedRoles: [],
		})
		const membership = yield* DbRoleMembership("db-pollers-membership", {
			database,
			branch: schema.name,
			groupRole: POLLERS_ROLE,
			loginId: login.id,
			login: login.username,
			url: login.connectionUrl,
		})
		return Output.all(login.origin, membership.loginId).pipe(Output.map(([origin]) => origin))
	})

/**
 * prd's `main` branch (its deploy applies migrations), the ECS services' roles, and declared
 * per-consumer PlanetScale roles + Hyperdrive configs sized from `profile.dbPools`.
 */
const declarePrdDb = ({ stage, region }: MapleDeployment, profile: MapleProfile) =>
	Effect.gen(function* () {
		const database = resolvePlanetscaleDatabase(region)
		const schema = yield* Planetscale.PostgresBranch("maple-db-main", {
			database,
			name: "main",
			migrations: "packages/db/drizzle",
		}).pipe(RemovalPolicy.retain())
		// Runtime logins read and write rows but own nothing; migrations run as the branch owner.
		// Changing roles is a create-first replace (the ingest role's id is in the task env).
		// Defaults to the scoped `maple_ingest` role on prd unless explicitly opted out.
		const scopedRoleOpt = (yield* optionalPlain("MAPLE_INGEST_DB_SCOPED_ROLE"))
			.MAPLE_INGEST_DB_SCOPED_ROLE
		const normalizedScopedRoleOpt = Str.toLowerCase(Str.trim(scopedRoleOpt ?? ""))
		const useScopedIngestRole = !Arr.contains(["0", "false", "no", "off"], normalizedScopedRoleOpt)
		const ingest = useScopedIngestRole
			? yield* scopedIngestLogin(database, schema)
			: yield* Planetscale.PostgresRole("ingest-gateway", {
					database,
					branch: schema,
					inheritedRoles: [...DB_ACCESS_ROLES.readWrite],
				}).pipe(Effect.map((role) => ({ id: role.id, url: role.connectionUrlPooled })))
		// Id must not be `"electric"` (the ECS service's id): alchemy keys state by id alone.
		// Stays on `postgres`: PlanetScale grants REPLICATION only alongside it.
		const electricRole = profile.deploys.electric
			? yield* Planetscale.PostgresRole("electric-db-role", {
					database,
					branch: schema,
					inheritedRoles: ["postgres"],
					withReplication: true,
				})
			: undefined
		const resources = {
			branch: schema.name,
			ingest,
			electric: electricRole && { id: electricRole.id, url: electricRole.connectionUrl },
		}
		if (profile.database !== "declared" || profile.dbPools === undefined)
			return { ...resources, hyperdrives: undefined } satisfies MapleDbResources
		// Distinct ids on purpose: alchemy keys state by id alone, across resource types.
		const readWriteOrigin = (consumer: MapleDbConsumer) =>
			Effect.map(
				Planetscale.PostgresRole(`db-${consumer}-role`, {
					database,
					branch: schema,
					inheritedRoles: [...DB_ACCESS_ROLES.readWrite],
				}),
				(role) => role.origin,
			)
		// Opt-in, unlike the gateway's: unset keeps the all-tables login (docs/infra.md).
		const pollersScopedOpt = (yield* optionalPlain("MAPLE_POLLERS_DB_SCOPED_ROLE"))
			.MAPLE_POLLERS_DB_SCOPED_ROLE
		const useScopedPollersRole = Arr.contains(
			["1", "true", "yes", "on"],
			Str.toLowerCase(Str.trim(pollersScopedOpt ?? "")),
		)
		const hyperdrive = (consumer: MapleDbConsumer, originConnectionLimit: number) =>
			Effect.gen(function* () {
				const origin =
					consumer === "pollers" && useScopedPollersRole
						? yield* scopedPollersOrigin(database, schema)
						: yield* readWriteOrigin(consumer)
				return yield* Cloudflare.Hyperdrive.Connection(`db-${consumer}`, {
					name: resolveWorkerName(`db-${consumer}`, stage, region),
					origin,
					caching: { disabled: true },
					originConnectionLimit,
				})
			})
		const { dbPools } = profile
		const api = yield* hyperdrive("api", dbPools.api)
		const ai = dbPools.ai === undefined ? undefined : yield* hyperdrive("ai", dbPools.ai)
		const alerting = yield* hyperdrive("alerting", dbPools.alerting)
		const pollers =
			dbPools.pollers === undefined ? undefined : yield* hyperdrive("pollers", dbPools.pollers)
		return {
			...resources,
			hyperdrives: {
				...sharedHyperdrive(api),
				...(ai === undefined ? undefined : { ai }),
				alerting,
				pollers: pollers ?? alerting,
			},
		} satisfies MapleDbResources
	})

const declareMapleDb = (deployment: MapleDeployment, profile: MapleProfile) =>
	!profile.migratesDatabase
		? Effect.undefined
		: profile.database === "preview"
			? declarePreviewDb(deployment, profile)
			: declarePrdDb(deployment, profile)

/** What this deploy is, read by the Worker classes' props. */
const MapleStackLive = Layer.effect(
	MapleStack,
	Effect.gen(function* () {
		// The stage string (`prd`, `prd-eu`) names the instance; alchemy keys state by it.
		const stage = yield* Alchemy.Stage
		const deployment = yield* parseMapleDeploymentEffect(stage)
		// The `preview:web` label: Workers and seeded branches only, no AWS (docs/pr-previews.md).
		const webOnlyPreview =
			deployment.stage.kind === "pr" &&
			(yield* optionalPlain("MAPLE_PREVIEW_WEB_ONLY")).MAPLE_PREVIEW_WEB_ONLY === "1"
		// The `preview:collector` label: one preview tests the collector (scripts/ingest-preview-verify.sh).
		const forceCollector =
			(yield* optionalPlain("MAPLE_DEPLOY_AWS_COLLECTOR")).MAPLE_DEPLOY_AWS_COLLECTOR === "1"
		const profile = resolveMapleProfile(deployment, { webOnlyPreview, forceCollector })
		const domains = deployedDomains(resolveMapleDomains(deployment), profile)
		const { MAPLE_SHADOW_PHASE } = yield* optionalPlain("MAPLE_SHADOW_PHASE")
		const shadowToken = shouldMintShadowToken(deployment, MAPLE_SHADOW_PHASE)
			? yield* Alchemy.makeRandom("SmartAlertsServiceToken")
			: undefined
		const clusterTriggerSecrets = {
			alerting: yield* Alchemy.makeRandom("AlertingClusterSecret"),
			pollers: yield* Alchemy.makeRandom("PollersClusterSecret"),
			orgEraser: yield* Alchemy.makeRandom("OrgEraserClusterSecret"),
		}
		const context: MapleStackContext = {
			...(shadowToken === undefined ? undefined : { shadowToken }),
			clusterTriggerSecrets,
			...deployment,
			domains,
			profile,
			urls: {
				api: devEnv?.MAPLE_API_BASE_URL ?? (yield* resolveUrl(domains.api, "MAPLE_API_BASE_URL")),
				// Web's browser SDK posts here; without the dev branch, local telemetry
				// would go to production ingest.
				ingest:
					devEnv?.MAPLE_INGEST_URL ??
					(yield* resolveUrl(domains.ingest, "VITE_INGEST_URL", prdOrigin("ingest"))),
				electricSync:
					devEnv?.MAPLE_ELECTRIC_SYNC_URL ??
					(yield* resolveUrl(domains.sync, "MAPLE_ELECTRIC_SYNC_URL")),
				status:
					devEnv?.MAPLE_STATUS_PAGE_BASE_URL ??
					(yield* resolveUrl(domains.status, "MAPLE_STATUS_PAGE_BASE_URL")),
			},
			workerDev,
			devEnv,
			db: yield* declareMapleDb(deployment, profile),
		}
		return context
	}),
)

const serveWorker = (app: DevApp, worker: Cloudflare.Worker) =>
	devApps?.has(app)
		? Effect.asVoid(Portless.Route(`${app}-route`, { name: app, port: Portless.workerPort(worker.url) }))
		: Effect.void

/** A non-Worker app's own `dev` script under `Command.Dev`, which is a no-op on deploys. */
const createDevProcess = (app: DevApp, route: Portless.Route) =>
	Command.Dev(`${app}-dev`, {
		command: "bun run --silent dev",
		cwd: path.join(import.meta.dirname, "apps", app),
		env: {
			PORT: Output.map(Output.asOutput(route.port), String),
			PORTLESS_URL: Portless.routeUrl(app),
			MAPLE_API_URL: Portless.routeUrl("api"),
			// The scraper's default is a fixed port; ingest's dev script listens on its route's port.
			MAPLE_INGEST_URL: Portless.routeUrl("ingest"),
			// The alchemy CLI sets NODE_ENV=production and children inherit it; vite and
			// astro read it for `import.meta.env.DEV`/`PROD`, so dev servers must override it.
			NODE_ENV: "development",
		},
	})

/** Both clouds, unconditionally: stack options are evaluated before the stage is readable. */
const providers =
	// `Acm.providers` needs the AWS credentials, so it is the layer provided TO.
	Acm.providers.pipe(
		Layer.provideMerge(Cloudflare.providers()),
		Layer.provideMerge(AWS.providers()),
		// Its credential lookup runs when the layer is built, and `bun dev` never yields the branch.
		// The scoped logins' membership grants reuse the hosted database's credentials.
		Layer.provideMerge(
			isDevServer
				? Layer.empty
				: mapleDbProviders({ grantSql: roleMembershipSql }).pipe(
						Layer.provideMerge(Planetscale.providers()),
					),
		),
		// Previews only; prd and dev deploys carry no NEON_API_KEY.
		Layer.provideMerge(!isDevServer && process.env.NEON_API_KEY ? Neon.providers() : Layer.empty),
		// Warehouse schema deploy and scoped append-token resolution (non-dev deploys).
		Layer.provideMerge(isDevServer ? Layer.empty : tinybirdProviders),
		Layer.provideMerge(Portless.providers()),
		// Uploads web & Worker source maps and reconciles self-monitoring rules/monitors.
		Layer.provideMerge(selfMapleProviders),
	)

export default Alchemy.Stack(
	"maple",
	{
		// AWS_ACCOUNT_ID is REQUIRED in CI: without it alchemy's STS lookup deadlocks
		// silently (docs/infra.md).
		providers,
		// ALCHEMY_LOCAL_STATE=1 uses .alchemy/ file state instead of the account-wide store.
		// Prd deploys record themselves on Maple's Deployments page (`MAPLE_DEPLOYMENTS_API_KEY`).
		state: process.env.ALCHEMY_LOCAL_STATE ? Alchemy.localState() : selfRecordDeploys(Cloudflare.state()),
	},
	Effect.gen(function* () {
		const { stage, region, domains, profile, urls, db, shadowToken } = yield* MapleStack

		// A mismatched AWS_REGION would split the ACM cert from its ALB and cross the
		// EU residency boundary.
		const { AWS_REGION } = yield* optionalPlain("AWS_REGION")
		const expectedAwsRegion = resolveAwsRegion(region)
		if (AWS_REGION && AWS_REGION !== expectedAwsRegion) {
			return yield* new AwsRegionMismatchError({
				message: `AWS_REGION="${AWS_REGION}" does not match the "${region}" instance (expects "${expectedAwsRegion}").`,
				awsRegion: AWS_REGION,
				mapleRegion: region,
				expectedAwsRegion,
			})
		}

		// Warehouse schema deploy (when `MAPLE_TINYBIRD_ALCHEMY_DEPLOY=1`) and scoped append token
		// resolution, ordered ahead of the ingest fleet at apply time.
		const warehouse =
			!isDevServer && profile.deploys.ingest
				? yield* TinybirdDeployment("maple-warehouse", {
						host: yield* requiredPlain("TINYBIRD_HOST"),
						projectDir: import.meta.dirname,
						revision: yield* currentTinybirdRevision,
						deploySchema:
							(yield* optionalPlain("MAPLE_TINYBIRD_ALCHEMY_DEPLOY"))
								.MAPLE_TINYBIRD_ALCHEMY_DEPLOY === "1",
						allowDestructive: stage.kind === "pr",
						appendTokenName: INGEST_APPEND_TOKEN,
					})
				: undefined

		// Every stage that deploys a fleet has its hostname and a declared database (profile.test.ts).
		const ingest =
			profile.deploys.ingest && domains.ingest && db
				? yield* createMapleIngest({
						stage,
						region,
						hostname: domains.ingest,
						profile,
						dbLogin: db.ingest,
						...(warehouse === undefined
							? undefined
							: { tinybirdAppendToken: warehouse.appendToken }),
					})
				: undefined

		// Account audit controls (CloudTrail, Config, GuardDuty): prd instances only.
		const { awsSecurityBaseline } = profile.deploys
		const securityBaseline =
			awsSecurityBaseline === "none"
				? undefined
				: yield* createAwsSecurityBaseline({ stage, region, baseline: awsSecurityBaseline })

		// Yielded here first so its `MAPLE_PG_URL` read happens outside any Worker init,
		// where alchemy would bind it as a secret.
		if (profile.database === "managed") yield* ManagedMapleDb

		const uploadMaps = (fqn: string, service: string, worker: Cloudflare.Worker) =>
			isDevServer ? Effect.void : uploadWorkerSourceMaps({ fqn, service, after: worker.versionId })

		// Yielded before ai and api, which bind it as `SANDBOX`.
		const sandbox = profile.deploys.sandbox ? yield* MapleSandbox : undefined
		// Yielded before api, which binds it. The Live layer registers the chat Durable
		// Object class in the bundle's exports.
		// oxlint-disable-next-line effecttsgo/strict-effect-provide
		const ai = yield* Effect.provide(MapleAi, MapleAiLive).pipe((withLive) =>
			sandbox === undefined ? withLive : Effect.provideService(withLive, SandboxWorker, sandbox),
		)
		yield* serveWorker("ai", ai)
		yield* uploadMaps("ai", "maple-ai", ai)
		// Dedicated security-audit Worker: hosts SecurityAuditWorkflow and `/api/security-audit/*` writes/settings.
		const securityAudit = yield* sandbox === undefined
			? SecurityAudit
			: Effect.provideService(SecurityAudit, SandboxWorker, sandbox)
		yield* serveWorker("security-audit", securityAudit)
		yield* uploadMaps("security-audit", "maple-security-audit", securityAudit)

		// Yielded before api so api can bind private Service Bindings for immediate Effect Cluster wakes.
		const alerting = yield* Effect.provideService(Alerting, AiWorker, ai)
		yield* serveWorker("alerting", alerting)
		yield* uploadMaps("alerting", "alerting", alerting)

		// Third-party integration pollers, syncs and digests, split out of alerting.
		const pollers = yield* Pollers
		yield* serveWorker("pollers", pollers)
		yield* uploadMaps("pollers", "pollers", pollers)

		// Erases deleted orgs' data via Effect Cluster; never served publicly, it alone holds the warehouse delete token.
		const orgEraser = yield* OrgEraser
		yield* uploadMaps("org-eraser", "org-eraser", orgEraser)

		// The sandbox too where one deploys: api's VCS sync runs the repository scans in it.
		const api = yield* Effect.provideService(MapleApi, AiWorker, ai).pipe(
			Effect.provideService(SecurityAuditWorker, securityAudit),
			Effect.provideService(AlertingWorker, alerting),
			Effect.provideService(PollersWorker, pollers),
			Effect.provideService(OrgEraserWorker, orgEraser),
			(withWorkers) =>
				sandbox === undefined
					? withWorkers
					: Effect.provideService(withWorkers, SandboxWorker, sandbox),
		)
		yield* serveWorker("api", api)
		yield* uploadMaps("api", "maple-api", api)

		// Sole consumer of the audit queue: writes the write-once copy, then feeds api's
		// warehouse consumer. The bucket is yielded here so its retention read stays out of Worker init.
		yield* AuditArchiveBucket
		const auditArchive = yield* AuditArchiveWorker
		yield* uploadMaps("audit-archive", "audit-archive", auditArchive)

		// prd's electric-sync reads `ELECTRIC_URL` from the secret store, so its cutover is
		// separate; a preview's points at this one. Electric runs in ingest's VPC, hence `ingest &&`.
		const electric =
			ingest && db?.electric && domains.electric
				? yield* createMapleElectric({
						stage,
						region,
						hostname: domains.electric,
						profile,
						network: ingest.network,
						dbLogin: db.electric,
						cloudflareRanges: ingest.cloudflareRanges,
					})
				: undefined

		// The scraper runs in ingest's VPC and posts to its public hostname.
		if (ingest && profile.deploys.scraper && domains.api && domains.ingest) {
			yield* createMapleScraper({
				stage,
				region,
				profile,
				network: ingest.network,
				apiUrl: `https://${domains.api}`,
				ingestUrl: `https://${domains.ingest}`,
			})
		}

		if (ingest && stage.kind === "prd" && region === "us") {
			yield* createShadowWorker(ingest.network, stage, region, shadowToken)
		}

		const electricSync = yield* ElectricSync
		yield* serveWorker("electric-sync", electricSync)
		yield* uploadMaps("electric-sync", "electric-sync", electricSync)

		// Public status pages, served from edge storage alone so they outlive a Maple outage.
		const statusWorker = yield* StatusWorker
		yield* serveWorker("status", statusWorker)
		yield* uploadMaps("status", "status", statusWorker)
		// Custom domains' CNAME target and the zone's fallback origin: one per zone, owned by US prd.
		if (!isDevServer && stage.kind === "prd" && region === "us") yield* declareStatusDomainsOrigin

		// A vite-source Worker: alchemy owns its build and dev server. Binds api as `API`.
		const web = yield* Effect.provideService(Web, ApiWorker, api)
		yield* serveWorker("web", web)
		// Its source maps, moved out of the deployed assets by the Vite plugin (apps/web/vite.config.ts),
		// uploaded after the build under the service and release its telemetry reports.
		if (!isDevServer)
			yield* uploadWebSourceMaps({
				dir: path.resolve(import.meta.dirname, WEB_SOURCE_MAPS_DIR),
				service: WEB_SERVICE_NAME,
				after: web.hash,
			})

		// StaticSites run their production build even on `alchemy dev`, so dev uses
		// `DEV_PROCESS_APPS` instead. Shared across instances: deployed by `us` alone.
		const sharedApps = !isDevServer && profile.deploys.sharedApps
		const landing = sharedApps ? yield* Landing : undefined

		const localUi = sharedApps ? yield* LocalUi : undefined

		// Chat-platform ingress. Its Live layer registers its Durable Object classes.
		// oxlint-disable-next-line effecttsgo/strict-effect-provide
		const chatBot = yield* Effect.provide(ChatBot, ChatBotLive)
		yield* serveWorker("chat-bot", chatBot)
		yield* uploadMaps("chat-bot", "maple-chat-bot", chatBot)

		// Maple's own prd alert rules and uptime monitors via `@maple-dev/alchemy` (inert without MAPLE_OPS_API_KEY).
		if (!isDevServer) yield* declareSelfMonitoring({ stage, region, domains })

		// Dev only. Non-Worker processes get their port from the route; Workers bind
		// theirs in `precreate`, so their route follows the Worker.
		for (const app of DEV_PROCESS_APPS) {
			if (!devApps?.has(app)) continue
			const route = yield* Portless.Route(`${app}-route`, { name: app })
			yield* createDevProcess(app, route)
		}

		const summary = {
			stage: formatMapleDeployment({ stage, region }),
			region,
			apiUrl: urls.api,
			ingestUrl: urls.ingest,
			electricSyncUrl: urls.electricSync,
			webUrl: domains.web ? `https://${domains.web}` : "",
			landingUrl: domains.landing ? `https://${domains.landing}` : "",
			localUiUrl: domains.local ? `https://${domains.local}` : "",
		}

		// Plan-time strings only.
		yield* Effect.sync(() =>
			appendStepOutputs([
				`web_url=${summary.webUrl}`,
				`api_url=${summary.apiUrl}`,
				`sync_url=${summary.electricSyncUrl}`,
				`ingest_url=${ingest && domains.ingest ? `https://${domains.ingest}` : ""}`,
			]),
		)

		return {
			...summary,
			// The ALB itself, behind `domains.ingest`.
			ingestServiceUrl: ingest?.serviceUrl,
			ingestCollectorEndpoint: ingest?.collectorEndpoint,
			electricServiceUrl: electric?.serviceUrl,
			auditTrailArn: securityBaseline?.trailArn,
			guardDutyDetectorId: securityBaseline?.guardDutyDetectorId,
			apiWorker: api.workerName,
			electricSyncWorker: electricSync.workerName,
			webWorker: web?.workerName,
			landingWorker: landing?.workerName,
			localUiWorker: localUi?.workerName,
			alertingWorker: alerting.workerName,
			pollersWorker: pollers.workerName,
			securityAuditWorker: securityAudit.workerName,
			orgEraserWorker: orgEraser.workerName,
			chatBotWorker: chatBot.workerName,
		}
	}).pipe(
		// The stack IS the entry point: the one place `MapleStack` is provided.
		// oxlint-disable-next-line effecttsgo/strict-effect-provide
		Effect.provide(MapleStackLive),
		// Default-deny, over the stack layer's build too: a catalog secret read outside a
		// deployable's scope fails the deploy.
		withSecretGuard,
		// `Alchemy.Stack` admits only `ConfigError`.
		Effect.catchTags({
			"@maple/infra/MapleStageError": asConfigError,
			"@maple/infra/AwsRegionMismatchError": asConfigError,
			"@maple/infra/CloudflareRangesError": asConfigError,
			"@maple/infra/TinybirdDeployError": asConfigError,
		}),
	),
)
