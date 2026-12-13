/**
 * Vercel integration: an org saves a Vercel access token for one team, and Maple keeps a log
 * drain, a trace drain and an AI Gateway drain on that team pointing at the ingest gateway
 * (Bearer org ingest key), plus opt-in Speed Insights, Web Analytics and audit log drains.
 * Each drain's endpoint carries `maple_org=<orgId>`, so Maple finds its own drains in the team's
 * list. Every write and every poll tick reconciles that list against the saved settings
 * (create, patch, delete duplicates), which makes the drains converge after any race or
 * interrupted request. Telemetry itself flows through the drains; nothing here reads it.
 */
import { abs } from "@maple/math"
import { randomUUID } from "node:crypto"
import {
	IntegrationsNotConnectedError,
	IntegrationsPersistenceError,
	IntegrationsUpstreamError,
	IntegrationsValidationError,
	type OrgId,
	UserId,
	VercelDeploymentSummary,
	VercelDiscoverResponse,
	VercelDrainStatus,
	VercelIntegrationStatus,
	VercelProjectStatus,
	VercelTeam,
	type VercelConnectRequest,
	type VercelDrainState,
	type VercelProjectScope,
	type VercelSettingsRequest,
} from "@maple/domain/http"
import { hashIngestKey } from "@maple/backend/platform/credential-tokens"
import { ingestKeyLookupHmacKey } from "@maple/backend/platform/Crypto"
import type { MapleDb } from "@maple/db/client"
import * as PG from "@maple-dev/effect-orm/postgres"
import {
	VercelConnections,
	VercelDeployments,
	VercelProjects,
	type VercelConnectionRow,
	type VercelDeploymentRow,
} from "@maple/db/tables"
import {
	Number as Num,
	Cause,
	Clock,
	Context,
	Duration,
	Effect,
	Layer,
	Option,
	Ref,
	Result,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { FetchHttpClient, HttpClient } from "effect/http"
import { sealSecret, secretKeyringFromEnv } from "@maple/backend/platform/SecretBox"
import { vercelTokenSlot } from "@maple/backend/platform/secret-slots"
import { Database } from "@maple/backend/platform/DatabaseLive"
import { makeDbExecute, makePersistenceErrorMapper } from "@maple/backend/platform/db-execute"
import { summarizeCause } from "@maple/backend/platform/describe-cause"
import { Env } from "@maple/backend/platform/Env"
import { OrgIngestKeysService } from "@maple/backend/services/org/OrgIngestKeysService"
import {
	deleteSourcesOf,
	integrationSourceName,
	publicSourceId,
	upsertWithSource,
} from "@maple/backend/services/integrations/integration-sources"
import { leaseStillOurs } from "./lease"
import {
	type Lease,
	type LeaseSpec,
	leaseFree,
	makeSourceReporter,
	type PollFailure,
	pollFailureOutcome,
	withLease,
} from "./poller"
import { releaseVercelCostSources, removeVercelCostSources } from "../cost/vercel-cost-sources"
import {
	createDrain,
	deleteDrain,
	listDeployments,
	listDrains,
	listProjects,
	listTeams,
	updateDrain,
	VercelApiError,
	type VercelDeploymentInfo,
	type VercelDrainBody,
	type VercelDrainInfo,
	type VercelListedDrain,
	type VercelProjectListing,
	type VercelTeamInfo,
} from "./vercel/api"
import { openVercelToken } from "./vercel/token"

/** What a connection forgets when it moves to another team: that team's drains and deployments. */
const NEW_TEAM_RESET = {
	logDrainId: null,
	traceDrainId: null,
	aiGatewayDrainId: null,
	speedInsightsDrainId: null,
	webAnalyticsDrainId: null,
	auditLogDrainId: null,
	logDrainState: null,
	traceDrainState: null,
	aiGatewayDrainState: null,
	speedInsightsDrainState: null,
	webAnalyticsDrainState: null,
	auditLogDrainState: null,
	drainKeyHash: null,
	deploymentsWatermarkAt: null,
} as const

const DISCOVERY_TTL_MS = Num.multiply(60, 60_000)
const LEASE_MS = Num.multiply(4, 60_000)
/** One org's pass must end inside its lease; what is left resumes next tick. */
const POLL_BUDGET = Duration.seconds(150)

/** Deployment state changes after creation, so each read re-covers the last hour. */
const DEPLOYMENT_LOOKBACK_MS = Num.multiply(60, 60_000)
const INITIAL_DEPLOYMENTS_MS = Num.multiply(Num.multiply(Num.multiply(7, 24), 60), 60_000)
const DEPLOYMENT_PAGES_PER_TICK = 5
const DEPLOYMENTS_KEPT_PER_PROJECT = 50
const ORG_CONCURRENCY = 3
/** Connect and sync run one poll inline; what does not finish is left to the cron. */
const SYNC_NOW_TIMEOUT = Duration.seconds(20)

const decodeUserId = Schema.decodeUnknownSync(UserId)
const SYSTEM_USER_ID = decodeUserId("system-vercel-integration")

const toPersistenceError = makePersistenceErrorMapper(IntegrationsPersistenceError, "Vercel database error")

type DrainKind = "logs" | "traces" | "aiGateway" | "speedInsights" | "webAnalytics" | "auditLog"
const DRAIN_KINDS: ReadonlyArray<DrainKind> = [
	"logs",
	"traces",
	"aiGateway",
	"speedInsights",
	"webAnalytics",
	"auditLog",
]

interface DrainSpec {
	/** Vercel's schema key and version. */
	readonly schema: string
	readonly version: string
	readonly name: string
	readonly path: string
	/** The connection's switch and the column with the drain's id. */
	readonly enabled: keyof VercelForwarding
	readonly storedId: keyof VercelConnectionRow
	/** Only logs and traces take the sampling rate: cost, Web Vitals and visitor counts stay exact. */
	readonly sampled: boolean
	/** Forwards the whole team whatever the project scope (the audit log has no projects). */
	readonly teamWide: boolean
	/** Opt-in, and may need a plan the team lacks: Vercel refusing it marks only this drain. */
	readonly optIn: boolean
}

const DRAINS = {
	logs: {
		schema: "log",
		version: "v1",
		name: "Maple logs",
		path: "/v1/logpush/vercel",
		enabled: "logsEnabled",
		storedId: "logDrainId",
		sampled: true,
		teamWide: false,
		optIn: false,
	},
	traces: {
		schema: "trace",
		version: "v1",
		name: "Maple traces",
		path: "/v1/traces",
		enabled: "tracesEnabled",
		storedId: "traceDrainId",
		sampled: true,
		teamWide: false,
		optIn: false,
	},
	aiGateway: {
		schema: "ai_gateway",
		version: "v1",
		name: "Maple AI Gateway",
		path: "/v1/vercel/ai-gateway",
		enabled: "aiGatewayEnabled",
		storedId: "aiGatewayDrainId",
		sampled: false,
		teamWide: false,
		optIn: false,
	},
	speedInsights: {
		schema: "speed_insights",
		version: "v1",
		name: "Maple Speed Insights",
		path: "/v1/vercel/speed-insights",
		enabled: "speedInsightsEnabled",
		storedId: "speedInsightsDrainId",
		sampled: false,
		teamWide: false,
		optIn: true,
	},
	webAnalytics: {
		schema: "analytics",
		version: "v2",
		name: "Maple Web Analytics",
		path: "/v1/vercel/web-analytics",
		enabled: "webAnalyticsEnabled",
		storedId: "webAnalyticsDrainId",
		sampled: false,
		teamWide: false,
		optIn: true,
	},
	auditLog: {
		schema: "audit_log",
		version: "v1",
		name: "Maple audit log",
		path: "/v1/vercel/audit-log",
		enabled: "auditLogEnabled",
		storedId: "auditLogDrainId",
		sampled: false,
		teamWide: true,
		optIn: true,
	},
} as const satisfies Record<DrainKind, DrainSpec>

const sampled = (kind: DrainKind, forwarding: VercelForwarding) =>
	DRAINS[kind].sampled && forwarding.samplingRate < 1

const drainScope = (kind: DrainKind, forwarding: VercelForwarding): VercelProjectScope =>
	DRAINS[kind].teamWide ? "all" : forwarding.projectScope

/** What the drains forward: the part of the connection a drain body is built from. */
export interface VercelForwarding {
	readonly projectScope: VercelProjectScope
	readonly projectIds: ReadonlyArray<string>
	readonly samplingRate: number
	readonly logsEnabled: boolean
	readonly tracesEnabled: boolean
	readonly aiGatewayEnabled: boolean
	readonly speedInsightsEnabled: boolean
	readonly webAnalyticsEnabled: boolean
	readonly auditLogEnabled: boolean
}

/** The connection fields a reconcile reads. */
type DrainOwner = Pick<VercelConnectionRow, "orgId" | "teamId" | (typeof DRAINS)[DrainKind]["storedId"]>

/** The drains' header values, and the hash stored once every drain carries them. */
interface DrainKey {
	readonly key: string
	readonly sourceId: string
	readonly hash: string
}

interface DrainOutcome {
	readonly id: string | null
	readonly state: VercelDrainState | null
	/** Created, patched or deleted something on this run. */
	readonly changed: boolean
	readonly error: VercelApiError | null
}

type DrainOutcomes = Readonly<Record<DrainKind, DrainOutcome>>

const firstError = (outcomes: DrainOutcomes) =>
	Arr.reduce<DrainKind, VercelApiError | null>(
		DRAIN_KINDS,
		null,
		(found, kind) => found ?? outcomes[kind].error,
	)

const drainState = (drain: VercelDrainInfo): VercelDrainState => {
	const status =
		drain.status === "enabled" || drain.status === "disabled" || drain.status === "errored"
			? drain.status
			: "unknown"
	return { status, lastError: status === "enabled" ? null : drain.disabledReason }
}

/** Failures that end the pass instead of being recorded on one drain. */
const isFatal = (error: VercelApiError) => error.kind === "unauthorized" || error.kind === "rate_limited"
/** Vercel declining a request it understood, e.g. a product or plan the team lacks. */
const isRefusal = (error: VercelApiError) =>
	error.status !== undefined && error.status >= 400 && error.status < 500 && !isFatal(error)
/** A token that cannot list its own team's projects or deployments has lost access. */
const isTokenRejection = (error: VercelApiError) =>
	error.kind === "unauthorized" || error.kind === "forbidden"

/** What a failure that ends the pass means, through the shared table; anything else is recorded. */
const vercelPollFailure = (error: VercelApiError): PollFailure =>
	isTokenRejection(error)
		? { _tag: "Rejected", reason: error.message }
		: error.kind === "rate_limited"
			? {
					_tag: "RateLimited",
					message: error.message,
					retryAfterMs:
						error.retryAfterSeconds === undefined
							? undefined
							: Num.multiply(error.retryAfterSeconds, 1000),
				}
			: { _tag: "Upstream", message: error.message }

type VercelLease = Lease<
	VercelConnectionRow,
	PG.UpdateSetOf<typeof VercelConnections>,
	IntegrationsPersistenceError
>

const tokenRejected = () =>
	new IntegrationsValidationError({
		message:
			"Vercel rejected this token. Create one at vercel.com/account/settings/tokens with access to the team.",
	})

const toListError = (error: VercelApiError) =>
	isTokenRejection(error)
		? tokenRejected()
		: new IntegrationsUpstreamError({
				message: error.message,
				...(error.status === undefined ? undefined : { status: error.status }),
			})

/** A refused drain in words the person connecting can act on; Vercel's own reason stays at the end. */
const toDrainError = (teamName: string, ingestUrl: string) => (error: VercelApiError) => {
	if (error.kind === "unauthorized") return tokenRejected()
	const reason = error.detail ?? error.message
	if (error.kind === "forbidden") {
		return new IntegrationsValidationError({
			message: `Vercel creates drains only on Pro and Enterprise teams. Upgrade ${teamName} in Vercel's team settings, then connect again. (Vercel: ${reason})`,
		})
	}
	if (error.status !== undefined && error.status >= 400 && error.status < 500 && error.status !== 429) {
		return new IntegrationsValidationError({
			message: Str.includes("delivery endpoint")(Str.toLowerCase(reason))
				? `Vercel could not reach Maple's ingest endpoint at ${ingestUrl} when it tested the drain. Try again in a few minutes; if it keeps failing, contact Maple support. (Vercel: ${reason})`
				: `Vercel refused the drain: ${reason}`,
		})
	}
	return new IntegrationsUpstreamError({
		message: error.message,
		...(error.status === undefined ? undefined : { status: error.status }),
	})
}

const validateForwarding = (forwarding: VercelForwarding) =>
	forwarding.projectScope === "some" && forwarding.projectIds.length === 0
		? Effect.fail(
				new IntegrationsValidationError({ message: "Pick at least one Vercel project to forward." }),
			)
		: Effect.void

const sameIds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
	a.length === b.length && Arr.join([...a].sort(), "\n") === Arr.join([...b].sort(), "\n")

/** One entry per id; listings that page by time can repeat an item at a page edge. */
const uniqueById = <A extends { readonly id: string }>(items: ReadonlyArray<A>) => [
	...new Map(Arr.map(items, (item) => [item.id, item])).values(),
]

const toSummary = (row: VercelDeploymentRow) =>
	new VercelDeploymentSummary({
		id: row.deploymentId,
		projectId: row.projectId,
		url: row.url,
		target: row.target,
		state: row.state,
		branch: row.branch,
		commitSha: row.commitSha,
		commitMessage: row.commitMessage,
		creator: row.creator,
		createdAt: row.createdAtVercel,
		buildingAt: row.buildingAt,
		readyAt: row.readyAt,
		errorCode: row.errorCode,
		errorMessage: row.errorMessage,
		inspectorUrl: row.inspectorUrl,
	})

export interface VercelPollOrgSummary {
	readonly orgId: OrgId
	readonly skipped: string | null
	readonly deploymentsUpserted: number
	readonly drainsRepaired: number
	readonly failures: number
}

export interface VercelPollAllOrgsSummary {
	readonly orgs: number
	readonly deploymentsUpserted: number
	readonly drainsRepaired: number
	readonly failures: number
	readonly skipped: number
}

export interface VercelIntegrationServiceApi {
	readonly getStatus: (orgId: OrgId) => Effect.Effect<VercelIntegrationStatus, IntegrationsPersistenceError>
	/** The teams a token sees, and the projects of `teamId` (or of the only team). Stores nothing. */
	readonly discover: (
		token: string,
		teamId: string | undefined,
	) => Effect.Effect<VercelDiscoverResponse, IntegrationsValidationError | IntegrationsUpstreamError>
	readonly connect: (
		orgId: OrgId,
		userId: UserId,
		request: VercelConnectRequest,
	) => Effect.Effect<
		VercelIntegrationStatus,
		IntegrationsValidationError | IntegrationsUpstreamError | IntegrationsPersistenceError
	>
	/** Saves what the drains forward and re-applies them on Vercel. */
	readonly updateSettings: (
		orgId: OrgId,
		request: VercelSettingsRequest,
	) => Effect.Effect<
		VercelIntegrationStatus,
		| IntegrationsNotConnectedError
		| IntegrationsValidationError
		| IntegrationsUpstreamError
		| IntegrationsPersistenceError
	>
	readonly sync: (orgId: OrgId) => Effect.Effect<VercelIntegrationStatus, IntegrationsPersistenceError>
	/** Deletes Maple's drains on Vercel (best effort), then every row. */
	readonly disconnect: (
		orgId: OrgId,
	) => Effect.Effect<
		{ readonly disconnected: boolean; readonly drainsRemoved: boolean },
		IntegrationsPersistenceError
	>
	/** Newest first; the whole team's when `projectId` is undefined. */
	readonly deployments: (
		orgId: OrgId,
		projectId: string | undefined,
		limit: number,
	) => Effect.Effect<ReadonlyArray<VercelDeploymentSummary>, IntegrationsPersistenceError>
	readonly pollOrg: (orgId: OrgId) => Effect.Effect<VercelPollOrgSummary, IntegrationsPersistenceError>
	readonly pollAllOrgs: Effect.Effect<VercelPollAllOrgsSummary, IntegrationsPersistenceError>
}

export class VercelIntegrationService extends Context.Service<
	VercelIntegrationService,
	VercelIntegrationServiceApi
>()("@maple/api/services/VercelIntegrationService", {
	make: Effect.gen(function* () {
		const database = yield* Database
		const env = yield* Env
		const httpClient = yield* HttpClient.HttpClient
		const ingestKeys = yield* OrgIngestKeysService
		const toConfigError = (message: string) => new IntegrationsPersistenceError({ message })
		const keyring = yield* secretKeyringFromEnv(env, toConfigError)
		const lookupHmacKey = yield* ingestKeyLookupHmacKey(env, toConfigError)
		const ingestUrl = Str.replace(/\/+$/, "")(env.MAPLE_INGEST_PUBLIC_URL)
		const dbExecute = makeDbExecute(database, "VercelIntegrationService", toPersistenceError)

		const loadConnection = (orgId: OrgId) =>
			dbExecute((db) =>
				db.run(
					PG.from(VercelConnections)
						.select()
						.where(($) => [$.orgId.eq(orgId)])
						.limit(1),
				),
			).pipe(Effect.map((rows) => rows[0] ?? null))

		/** Writes the org's connection while it is still on `teamId`; false when it is gone or moved. */
		const updateConnection = (
			orgId: OrgId,
			teamId: string,
			set: PG.UpdateSetOf<typeof VercelConnections>,
		) =>
			dbExecute((db) =>
				db.run(
					PG.update(VercelConnections)
						.set(set)
						.where(($) => [$.orgId.eq(orgId), $.teamId.eq(teamId)])
						.returning("id"),
				),
			).pipe(Effect.map((rows) => rows.length > 0))

		/**
		 * Runs `write` only while the org is connected to `teamId`. The share lock makes a concurrent
		 * disconnect wait for it, and a disconnect that ran first leaves nothing to lock.
		 */
		const whileConnected = <A, E, R>(
			orgId: OrgId,
			teamId: string,
			write: (db: MapleDb, connectionId: string) => Effect.Effect<A, E, R>,
		) =>
			dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						const [row] = yield* db.run(
							PG.from(VercelConnections)
								.select("id")
								.where(($) => [$.orgId.eq(orgId), $.teamId.eq(teamId)])
								.limit(1)
								.forShare(),
						)
						if (row === undefined) return false
						yield* write(db, row.id)
						return true
					}),
				),
			)

		const deleteRows = (orgId: OrgId) =>
			dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						// The connection row goes first: a poll holding its share lock finishes before this.
						const rows = yield* db.run(
							PG.deleteFrom(VercelConnections)
								.where(($) => [$.orgId.eq(orgId)])
								.returning("id", "sourceId"),
						)
						// The connection's source goes with it, and so does its cost source.
						yield* deleteSourcesOf(db, orgId, rows)
						yield* removeVercelCostSources(db, orgId)
						yield* db.run(PG.deleteFrom(VercelDeployments).where(($) => [$.orgId.eq(orgId)]))
						yield* db.run(PG.deleteFrom(VercelProjects).where(($) => [$.orgId.eq(orgId)]))
					}),
				),
			)

		const decryptToken = (connection: VercelConnectionRow) =>
			openVercelToken(
				keyring,
				connection,
				() => new IntegrationsPersistenceError({ message: "Failed to decrypt the Vercel token" }),
			)

		/**
		 * What the drains send as headers: the org's private ingest key and the connection's source
		 * (`x-maple-source-id`). `hash` covers both, since Vercel's listing does not show the headers
		 * a drain has.
		 */
		const drainKey = Effect.fnUntraced(function* (
			connection: Pick<VercelConnectionRow, "orgId" | "sourceId">,
			userId: UserId,
		) {
			const { orgId } = connection
			const keys = yield* ingestKeys.getOrCreate(orgId, userId).pipe(
				Effect.mapError(
					(error) =>
						new IntegrationsPersistenceError({
							message: `Ingest key unavailable: ${error.message}`,
						}),
				),
			)
			const sourceId = publicSourceId(connection.sourceId)
			const key = keys.privateKey
			return {
				key,
				sourceId,
				hash: hashIngestKey(`${key}:${sourceId}`, lookupHmacKey),
			} satisfies DrainKey
		})

		/** The delivery URL of the org's drain; the `maple_org` marker is how Maple finds it again. */
		const drainEndpoint = (kind: DrainKind, orgId: OrgId) =>
			`${ingestUrl}${DRAINS[kind].path}?maple_org=${encodeURIComponent(orgId)}`

		const drainBody = (
			kind: DrainKind,
			orgId: OrgId,
			forwarding: VercelForwarding,
			ingestKey: DrainKey,
			update: boolean,
			reenable: boolean,
		): VercelDrainBody => {
			const headers = {
				authorization: `Bearer ${ingestKey.key}`,
				"x-maple-source-id": ingestKey.sourceId,
			}
			const endpoint = drainEndpoint(kind, orgId)
			const scope = drainScope(kind, forwarding)
			const sampling = sampled(kind, forwarding)
				? [{ type: "head_sampling" as const, rate: forwarding.samplingRate }]
				: // An update must clear a rate set earlier; a create leaves it out.
					update
					? []
					: undefined
			return {
				name: DRAINS[kind].name,
				projects: scope,
				...(scope === "some"
					? { projectIds: forwarding.projectIds }
					: update
						? { projectIds: null }
						: undefined),
				schemas: { [DRAINS[kind].schema]: { version: DRAINS[kind].version } },
				delivery:
					kind === "traces"
						? { type: "otlphttp", endpoint: { traces: endpoint }, encoding: "proto", headers }
						: {
								type: "http",
								endpoint,
								// Logs arrive as NDJSON, the event drains as plain JSON.
								encoding: kind === "logs" ? "ndjson" : "json",
								compression: "none",
								headers,
							},
				...(sampling === undefined ? undefined : { sampling }),
				// Saving the settings turns a disabled drain back on; the poll leaves the owner's choice alone.
				...(update && reenable ? { status: "enabled" as const } : undefined),
			}
		}

		/** The listed drain differs from the settings in something a PATCH sets. */
		const drifted = (
			kind: DrainKind,
			orgId: OrgId,
			drain: VercelListedDrain,
			forwarding: VercelForwarding,
			reenable: boolean,
		) => {
			const [rule, ...more] = drain.sampling
			const samplingMatches = sampled(kind, forwarding)
				? rule !== undefined &&
					more.length === 0 &&
					rule.type === "head_sampling" &&
					abs(Num.subtract(rule.rate, forwarding.samplingRate)) < 1e-6 &&
					rule.env === undefined &&
					rule.requestPath === undefined
				: rule === undefined
			return (
				drain.endpoint !== drainEndpoint(kind, orgId) ||
				(reenable && drain.status === "disabled") ||
				!samplingMatches ||
				!sameIds(
					drain.projectIds,
					drainScope(kind, forwarding) === "some" ? forwarding.projectIds : [],
				)
			)
		}

		/** Maple's drains of one kind for this org: by endpoint marker, plus the id on record. */
		const ownDrains = (drains: ReadonlyArray<VercelListedDrain>, kind: DrainKind, owner: DrainOwner) => {
			const storedId = owner[DRAINS[kind].storedId]
			return Arr.filter(
				drains,
				(drain) =>
					drain.schemas.includes(DRAINS[kind].schema) &&
					(drain.endpoint === drainEndpoint(kind, owner.orgId) || drain.id === storedId),
			)
		}

		/** Deletes each drain on its own so one failure does not skip the rest; the first failure. */
		const deleteEach = (token: string, teamId: string, drainIds: ReadonlyArray<string>) =>
			Effect.forEach(drainIds, (drainId) =>
				deleteDrain(httpClient, token, teamId, drainId).pipe(
					Effect.as(null),
					Effect.catch((error) => Effect.succeed(error)),
				),
			).pipe(Effect.map((errors) => Option.getOrNull(Arr.findFirst(errors, (error) => error !== null))))

		const reconcileDrain = Effect.fn("VercelIntegrationService.reconcileDrain")(function* (
			kind: DrainKind,
			drains: ReadonlyArray<VercelListedDrain>,
			owner: DrainOwner & Pick<VercelConnectionRow, "drainKeyHash">,
			token: string,
			forwarding: VercelForwarding,
			ingestKey: DrainKey,
			reenable: boolean,
		) {
			const own = ownDrains(drains, kind, owner)
			const enabled = forwarding[DRAINS[kind].enabled]
			yield* Effect.annotateCurrentSpan({
				"maple.vercel.drain_kind": kind,
				"maple.vercel.drains_found": own.length,
			})
			if (!enabled) {
				const error = yield* deleteEach(
					token,
					owner.teamId,
					Arr.map(own, (drain) => drain.id),
				)
				return { id: null, state: null, changed: own.length > 0, error } satisfies DrainOutcome
			}
			const storedId = owner[DRAINS[kind].storedId]
			const kept =
				Option.getOrUndefined(Arr.findFirst(own, (drain) => drain.id === storedId)) ??
				Arr.reduce<VercelListedDrain, VercelListedDrain | undefined>(
					own,
					undefined,
					(newest, drain) =>
						newest === undefined || drain.createdAt > newest.createdAt ? drain : newest,
				)
			const extras = Arr.map(
				Arr.filter(own, (drain) => drain !== kept),
				(drain) => drain.id,
			)
			const extraError = yield* deleteEach(token, owner.teamId, extras)
			// Vercel may redact headers in the listing, so the stored hash says whether they are current.
			const rekey = owner.drainKeyHash !== ingestKey.hash
			// Every picked project was deleted on Vercel: there is nothing to forward, and no valid body.
			const nothingPicked =
				drainScope(kind, forwarding) === "some" && forwarding.projectIds.length === 0
			const write = nothingPicked
				? undefined
				: kept === undefined
					? createDrain(
							httpClient,
							token,
							owner.teamId,
							drainBody(kind, owner.orgId, forwarding, ingestKey, false, reenable),
						)
					: rekey || drifted(kind, owner.orgId, kept, forwarding, reenable)
						? updateDrain(
								httpClient,
								token,
								owner.teamId,
								kept.id,
								drainBody(kind, owner.orgId, forwarding, ingestKey, true, reenable),
							).pipe(Effect.map((drain) => ({ ...drain, id: kept.id })))
						: undefined
			if (write === undefined) {
				return {
					id: kept?.id ?? null,
					state: kept === undefined ? null : drainState(kept),
					changed: extras.length > 0,
					error: extraError,
				} satisfies DrainOutcome
			}
			const written = yield* Effect.result(write)
			if (
				Result.isFailure(written) &&
				kept === undefined &&
				DRAINS[kind].optIn &&
				isRefusal(written.failure)
			) {
				// Recorded on this drain only: the others converge, and the next run tries again.
				yield* Effect.annotateCurrentSpan("maple.vercel.drain_refused", written.failure.message)
				return {
					id: null,
					state: {
						status: "errored",
						lastError: written.failure.detail ?? written.failure.message,
					},
					changed: extras.length > 0,
					error: extraError,
				} satisfies DrainOutcome
			}
			if (Result.isFailure(written)) {
				return {
					id: kept?.id ?? null,
					state: {
						status: kept === undefined ? "missing" : drainState(kept).status,
						lastError: written.failure.message,
					},
					changed: extras.length > 0,
					error: written.failure,
				} satisfies DrainOutcome
			}
			return {
				id: written.success.id,
				state: drainState(written.success),
				changed: true,
				error: extraError,
			} satisfies DrainOutcome
		})

		/**
		 * Brings Maple's drains for the org on the team in line with `forwarding`: keeps one per
		 * enabled kind (the one on record, else the newest), deletes the rest, patches drift or a
		 * rotated key, creates what is missing. Two runs racing leave duplicates the next run deletes.
		 */
		const reconcileDrains = Effect.fn("VercelIntegrationService.reconcileDrains")(function* (
			owner: DrainOwner & Pick<VercelConnectionRow, "drainKeyHash">,
			token: string,
			forwarding: VercelForwarding,
			ingestKey: DrainKey,
			/** Settings saves turn disabled drains back on; the poll does not. */
			reenable: boolean,
		) {
			const drains = yield* listDrains(httpClient, token, owner.teamId)
			// One at a time, in `DRAINS` order.
			return yield* Effect.all(
				Rec.map(DRAINS, (_, kind) =>
					reconcileDrain(kind, drains, owner, token, forwarding, ingestKey, reenable),
				),
			)
		})

		/** Deletes every drain Maple made for the org on the team; true when none is left. */
		const removeDrains = Effect.fn("VercelIntegrationService.removeDrains")(function* (
			owner: DrainOwner,
			token: string,
		) {
			const removed = yield* listDrains(httpClient, token, owner.teamId).pipe(
				Effect.flatMap((drains) =>
					deleteEach(
						token,
						owner.teamId,
						Arr.flatMap(DRAIN_KINDS, (kind) =>
							Arr.map(ownDrains(drains, kind, owner), (drain) => drain.id),
						),
					),
				),
				Effect.flatMap((error) => (error === null ? Effect.succeed(true) : Effect.fail(error))),
				Effect.catch((error) =>
					Effect.logWarning("vercel drain removal failed", {
						orgId: owner.orgId,
						teamId: owner.teamId,
						error: error.message,
					}).pipe(Effect.as(false)),
				),
			)
			yield* Effect.annotateCurrentSpan("maple.vercel.drains_removed", removed)
			return removed
		})

		/** Records what a reconcile found; the key hash only once every drain carries the key. */
		const saveOutcomes = (owner: DrainOwner, outcomes: DrainOutcomes, keyHash: string, now: number) =>
			updateConnection(owner.orgId, owner.teamId, {
				logDrainId: outcomes.logs.id,
				logDrainState: outcomes.logs.state,
				traceDrainId: outcomes.traces.id,
				traceDrainState: outcomes.traces.state,
				aiGatewayDrainId: outcomes.aiGateway.id,
				aiGatewayDrainState: outcomes.aiGateway.state,
				speedInsightsDrainId: outcomes.speedInsights.id,
				speedInsightsDrainState: outcomes.speedInsights.state,
				webAnalyticsDrainId: outcomes.webAnalytics.id,
				webAnalyticsDrainState: outcomes.webAnalytics.state,
				auditLogDrainId: outcomes.auditLog.id,
				auditLogDrainState: outcomes.auditLog.state,
				...(firstError(outcomes) === null ? { drainKeyHash: keyHash } : undefined),
				updatedAt: now,
			})

		/**
		 * Upserts the discovered projects. Deletes the ones (and their deployments) that are gone,
		 * but only from a complete listing: a capped one never saw the projects past the cap.
		 */
		const storeProjects = Effect.fn("VercelIntegrationService.storeProjects")(function* (
			orgId: OrgId,
			teamId: string,
			listing: VercelProjectListing,
			now: number,
		) {
			const projects = uniqueById(listing.projects)
			yield* Effect.annotateCurrentSpan("maple.vercel.projects", projects.length)
			return yield* whileConnected(orgId, teamId, (db, connectionId) =>
				Effect.gen(function* () {
					if (projects.length > 0) {
						yield* db.run(
							PG.insertInto(VercelProjects)
								.values(
									Arr.map(projects, (project) => ({
										id: randomUUID(),
										orgId,
										connectionId,
										projectId: project.id,
										name: project.name,
										framework: project.framework,
										productionDeploymentId: project.productionDeploymentId,
										createdAt: now,
										updatedAt: now,
									})),
								)
								.onConflictDoUpdate({
									target: ["orgId", "projectId"],
									set: (_, excluded) => ({
										connectionId: excluded.connectionId,
										name: excluded.name,
										framework: excluded.framework,
										productionDeploymentId: excluded.productionDeploymentId,
										updatedAt: excluded.updatedAt,
									}),
								}),
						)
					}
					if (!listing.complete) return
					const seen = Arr.map(projects, (project) => project.id)
					yield* db.run(
						PG.deleteFrom(VercelProjects).where(($) => [
							$.orgId.eq(orgId),
							$.projectId.notIn(...seen),
						]),
					)
					yield* db.run(
						PG.deleteFrom(VercelDeployments).where(($) => [
							$.orgId.eq(orgId),
							$.projectId.notIn(...seen),
						]),
					)
				}),
			)
		})

		/** Upserts deployments, then keeps the newest {@link DEPLOYMENTS_KEPT_PER_PROJECT} per project. */
		const storeDeployments = Effect.fn("VercelIntegrationService.storeDeployments")(function* (
			orgId: OrgId,
			teamId: string,
			listed: ReadonlyArray<VercelDeploymentInfo>,
			now: number,
		) {
			const deployments = uniqueById(listed)
			if (deployments.length === 0) return
			yield* whileConnected(orgId, teamId, (db, connectionId) =>
				Effect.gen(function* () {
					yield* db.run(
						PG.insertInto(VercelDeployments)
							.values(
								Arr.map(deployments, (d) => ({
									id: randomUUID(),
									orgId,
									connectionId,
									projectId: d.projectId,
									deploymentId: d.id,
									url: d.url,
									target: d.target,
									state: d.state,
									branch: d.branch,
									commitSha: d.commitSha,
									commitMessage: d.commitMessage,
									creator: d.creator,
									errorCode: d.errorCode,
									errorMessage: d.errorMessage,
									createdAtVercel: d.createdAt,
									buildingAt: d.buildingAt,
									readyAt: d.readyAt,
									inspectorUrl: d.inspectorUrl,
									updatedAt: now,
								})),
							)
							.onConflictDoUpdate({
								target: ["orgId", "deploymentId"],
								set: (_, excluded) => ({
									connectionId: excluded.connectionId,
									projectId: excluded.projectId,
									url: excluded.url,
									target: excluded.target,
									state: excluded.state,
									errorCode: excluded.errorCode,
									errorMessage: excluded.errorMessage,
									buildingAt: excluded.buildingAt,
									readyAt: excluded.readyAt,
									inspectorUrl: excluded.inspectorUrl,
									updatedAt: excluded.updatedAt,
								}),
							}),
					)
					const touched = [...new Set(Arr.map(deployments, (d) => d.projectId))]
					const rows = yield* db.run(
						PG.from(VercelDeployments)
							.select("id", "projectId")
							.where(($) => [$.orgId.eq(orgId), $.projectId.in_(...touched)])
							.orderBy(($) => [[$.createdAtVercel, "desc"]]),
					)
					const kept = new Map<string, number>()
					const stale = Arr.map(
						Arr.filter(rows, (row) => {
							const count = Num.increment(kept.get(row.projectId) ?? 0)
							kept.set(row.projectId, count)
							return count > DEPLOYMENTS_KEPT_PER_PROJECT
						}),
						(row) => row.id,
					)
					if (stale.length > 0) {
						yield* db.run(
							PG.deleteFrom(VercelDeployments).where(($) => [
								$.orgId.eq(orgId),
								$.id.in_(...stale),
							]),
						)
					}
				}),
			)
		})

		const getStatus = Effect.fn("VercelIntegrationService.getStatus")(function* (orgId: OrgId) {
			const connection = yield* loadConnection(orgId)
			if (connection === null) {
				return new VercelIntegrationStatus({
					connected: false,
					team: null,
					projectScope: "all",
					projectIds: [],
					samplingRate: 1,
					logsEnabled: true,
					tracesEnabled: true,
					aiGatewayEnabled: true,
					speedInsightsEnabled: false,
					webAnalyticsEnabled: false,
					auditLogEnabled: false,
					drains: {
						logs: null,
						traces: null,
						aiGateway: null,
						speedInsights: null,
						webAnalytics: null,
						auditLog: null,
					},
					projects: [],
					authFailed: false,
					connectedAt: null,
					lastSuccessAt: null,
					lastError: null,
				})
			}
			const [projects, latest] = yield* dbExecute((db) =>
				Effect.all([
					db.run(
						PG.from(VercelProjects)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.connectionId.eq(connection.id)]),
					),
					db.run(
						PG.from(VercelDeployments)
							.select()
							.where(($) => [$.orgId.eq(orgId), $.connectionId.eq(connection.id)])
							.distinctOn("projectId")
							.orderBy(["projectId", "asc"], ["createdAtVercel", "desc"]),
					),
				]),
			)
			const productionIds = Arr.flatMap(projects, (project) =>
				project.productionDeploymentId === null ? [] : [project.productionDeploymentId],
			)
			const production =
				productionIds.length === 0
					? []
					: yield* dbExecute((db) =>
							db.run(
								PG.from(VercelDeployments)
									.select()
									.where(($) => [$.orgId.eq(orgId), $.deploymentId.in_(...productionIds)]),
							),
						)
			const latestByProject = new Map(Arr.map(latest, (row) => [row.projectId, row]))
			const byDeploymentId = new Map(Arr.map(production, (row) => [row.deploymentId, row]))
			const drainStatus = (id: string | null, state: VercelDrainState | null) =>
				id === null && state === null
					? null
					: new VercelDrainStatus({
							id,
							status: state?.status ?? "unknown",
							lastError: state?.lastError ?? null,
						})
			return new VercelIntegrationStatus({
				connected: true,
				team: new VercelTeam({
					id: connection.teamId,
					slug: connection.teamSlug,
					name: connection.teamName,
				}),
				projectScope: connection.projectScope,
				projectIds: connection.projectIds,
				samplingRate: connection.samplingRate,
				logsEnabled: connection.logsEnabled,
				tracesEnabled: connection.tracesEnabled,
				aiGatewayEnabled: connection.aiGatewayEnabled,
				speedInsightsEnabled: connection.speedInsightsEnabled,
				webAnalyticsEnabled: connection.webAnalyticsEnabled,
				auditLogEnabled: connection.auditLogEnabled,
				drains: {
					logs: drainStatus(connection.logDrainId, connection.logDrainState),
					traces: drainStatus(connection.traceDrainId, connection.traceDrainState),
					aiGateway: drainStatus(connection.aiGatewayDrainId, connection.aiGatewayDrainState),
					speedInsights: drainStatus(
						connection.speedInsightsDrainId,
						connection.speedInsightsDrainState,
					),
					webAnalytics: drainStatus(
						connection.webAnalyticsDrainId,
						connection.webAnalyticsDrainState,
					),
					auditLog: drainStatus(connection.auditLogDrainId, connection.auditLogDrainState),
				},
				projects: Arr.map(
					[...projects].sort((a, b) => Str.localeCompare(b.name)(a.name)),
					(project) => {
						const productionRow =
							project.productionDeploymentId === null
								? undefined
								: byDeploymentId.get(project.productionDeploymentId)
						const latestRow = latestByProject.get(project.projectId)
						return new VercelProjectStatus({
							id: project.projectId,
							name: project.name,
							framework: project.framework,
							forwarded:
								connection.projectScope === "all" ||
								connection.projectIds.includes(project.projectId),
							productionDeployment:
								productionRow === undefined ? null : toSummary(productionRow),
							latestDeployment: latestRow === undefined ? null : toSummary(latestRow),
						})
					},
				),
				authFailed: connection.authFailedAt !== null,
				connectedAt: connection.createdAt,
				lastSuccessAt: connection.lastSuccessAt,
				lastError: connection.lastError,
			})
		})

		const discover = Effect.fn("VercelIntegrationService.discover")(function* (
			token: string,
			teamId: string | undefined,
		) {
			const teams = yield* listTeams(httpClient, token).pipe(Effect.mapError(toListError))
			const team =
				teamId === undefined
					? teams.length === 1
						? teams[0]
						: undefined
					: Option.getOrUndefined(Arr.findFirst(teams, (t) => t.id === teamId))
			if (teamId !== undefined && team === undefined) {
				return yield* new IntegrationsValidationError({
					message: "This token cannot see that Vercel team.",
				})
			}
			const projects =
				team === undefined
					? []
					: (yield* listProjects(httpClient, token, team.id).pipe(Effect.mapError(toListError)))
							.projects
			return new VercelDiscoverResponse({
				teams: Arr.map(teams, (t) => new VercelTeam(t)),
				projects: Arr.map(projects, (project) => ({
					id: project.id,
					name: project.name,
					framework: project.framework,
				})).sort((a, b) => Str.localeCompare(b.name)(a.name)),
			})
		})

		const findTeam = (teams: ReadonlyArray<VercelTeamInfo>, teamId: string) =>
			Effect.fromOption(
				Arr.findFirst(teams, (team) => team.id === teamId),
				() => new IntegrationsValidationError({ message: "This token cannot see that Vercel team." }),
			)

		/** Compare-and-set on this tick's lease; `sameTeam` also keeps it off a reconnect elsewhere. */
		const writeClaimed =
			(sameTeam: boolean) =>
			(claimed: VercelConnectionRow, set: PG.UpdateSetOf<typeof VercelConnections>) =>
				dbExecute((db) =>
					db.run(
						PG.update(VercelConnections)
							.set(set)
							.where(($) => [
								$.id.eq(claimed.id),
								sameTeam ? $.teamId.eq(claimed.teamId) : undefined,
								leaseStillOurs($.leaseUntil, claimed.leaseUntil),
							])
							.returning("id"),
					),
				).pipe(Effect.map((rows) => rows.length > 0))

		/** The connection row is the tick's lease; a rate limit's back-off is its hold. */
		const vercelLease = (
			connectionId: string,
		): LeaseSpec<
			VercelConnectionRow,
			PG.UpdateSetOf<typeof VercelConnections>,
			IntegrationsPersistenceError
		> => ({
			leaseMs: LEASE_MS,
			claim: (leaseUntil, now) =>
				dbExecute((db) =>
					db.run(
						PG.update(VercelConnections)
							.set({ leaseUntil, updatedAt: now })
							.where(($) => [
								$.id.eq(connectionId),
								leaseFree($.leaseUntil, $.holdUntil, now, LEASE_MS),
							])
							.returning(),
					),
				).pipe(Effect.map((rows) => rows[0] ?? null)),
			write: writeClaimed(true),
			release: (holdUntil, now) => ({ leaseUntil: null, holdUntil, updatedAt: now }),
			// A reconnect to another team mid-tick still gets the row back.
			releaseWrite: writeClaimed(false),
		})

		const reportTick = makeSourceReporter(dbExecute, "vercel")

		/**
		 * Saves the connection before touching a drain, so a request cut short after a create still
		 * leaves a row whose next poll finds that drain by its marker.
		 */
		const connect = Effect.fn("VercelIntegrationService.connect")(function* (
			orgId: OrgId,
			userId: UserId,
			request: VercelConnectRequest,
		) {
			yield* Effect.annotateCurrentSpan({ orgId, "maple.vercel.team_id": request.teamId })
			const forwarding: VercelForwarding = {
				projectScope: request.projectScope,
				projectIds: request.projectIds,
				samplingRate: request.samplingRate,
				logsEnabled: request.logsEnabled,
				tracesEnabled: request.tracesEnabled,
				aiGatewayEnabled: request.aiGatewayEnabled ?? true,
				speedInsightsEnabled: request.speedInsightsEnabled ?? false,
				webAnalyticsEnabled: request.webAnalyticsEnabled ?? false,
				auditLogEnabled: request.auditLogEnabled ?? false,
			}
			yield* validateForwarding(forwarding)
			const token = request.token
			const team = yield* listTeams(httpClient, token).pipe(
				Effect.mapError(toListError),
				Effect.flatMap((teams) => findTeam(teams, request.teamId)),
			)
			const projects = yield* listProjects(httpClient, token, team.id).pipe(
				Effect.mapError(toListError),
			)
			const existing = yield* loadConnection(orgId)
			const sameTeam = existing !== null && existing.teamId === team.id
			// The old team's drains go with the old token, best effort: the new team is saved regardless.
			const previousTeamCleared =
				existing === null || sameTeam
					? true
					: yield* decryptToken(existing).pipe(
							Effect.flatMap((oldToken) => removeDrains(existing, oldToken)),
							Effect.catch((error) =>
								Effect.logWarning("vercel drain removal failed", {
									orgId,
									teamId: existing.teamId,
									error: error.message,
								}).pipe(Effect.as(false)),
							),
						)
			const encrypted = yield* sealSecret(
				keyring,
				vercelTokenSlot,
				{ orgId },
				token,
				(message) => new IntegrationsPersistenceError({ message }),
			)
			const now = yield* Clock.currentTimeMillis
			const fields = {
				teamId: team.id,
				teamSlug: team.slug,
				teamName: team.name,
				tokenCiphertext: encrypted.ciphertext,
				tokenIv: encrypted.iv,
				tokenTag: encrypted.tag,
				connectedByUserId: userId,
				...forwarding,
				authFailedAt: null,
				discoveredAt: now,
				lastError: null,
				lastErrorAt: null,
				updatedAt: now,
			}
			// A reconnect keeps the connection id and so its source.
			const connection = yield* dbExecute((db) =>
				db.transaction(
					Effect.gen(function* () {
						// Held until the upsert, so a concurrent disconnect cannot delete the reused source.
						// The team is read here, not before: a reconnect that committed since may have moved it.
						const [locked] = yield* db.run(
							PG.from(VercelConnections)
								.select("sourceId", "teamId")
								.where(($) => [$.orgId.eq(orgId)])
								.limit(1)
								.forUpdate(),
						)
						const keepsTeam = locked !== undefined && locked.teamId === team.id
						const saved = yield* upsertWithSource(
							db,
							orgId,
							{
								platform: "vercel",
								name: integrationSourceName.vercel({ teamName: team.name }),
							},
							now,
							Effect.succeed(locked?.sourceId ?? null),
							(sourceId) =>
								db
									.run(
										PG.insertInto(VercelConnections)
											.values({
												id: randomUUID(),
												orgId,
												sourceId,
												...fields,
												createdAt: now,
											})
											.onConflictDoUpdate({
												target: ["orgId"],
												// A new team starts its drains and deployment history over.
												set: () =>
													keepsTeam ? fields : { ...fields, ...NEW_TEAM_RESET },
											})
											.returning(),
									)
									.pipe(Effect.map(([row]) => row)),
						)
						// A cost source reads one team: the new team's spend would overwrite its days.
						// The same team with a new token keeps it, and makes it due again at once.
						yield* keepsTeam
							? Effect.asVoid(releaseVercelCostSources(db, orgId, now))
							: Effect.asVoid(removeVercelCostSources(db, orgId))
						return saved
					}),
				),
			)
			if (connection === undefined) {
				return yield* new IntegrationsPersistenceError({
					message: "Failed to save the Vercel connection",
				})
			}
			yield* storeProjects(orgId, team.id, projects, now)
			const ingestKey = yield* drainKey(connection, userId)
			const reconciled = yield* Effect.result(
				reconcileDrains(connection, token, forwarding, ingestKey, true),
			)
			if (Result.isSuccess(reconciled)) {
				if (!(yield* saveOutcomes(connection, reconciled.success, ingestKey.hash, now))) {
					// Disconnected or moved team while this ran: take back what it may have created.
					yield* removeDrains(connection, token)
				}
			}
			const failure = Result.isFailure(reconciled) ? reconciled.failure : firstError(reconciled.success)
			if (failure !== null) {
				// A first connect Vercel refuses leaves nothing behind; an existing one keeps its row.
				if (existing === null) {
					yield* removeDrains(connection, token)
					yield* deleteRows(orgId)
				}
				return yield* toDrainError(connection.teamName, ingestUrl)(failure)
			}
			yield* pollNow(orgId)
			const status = yield* getStatus(orgId)
			return previousTeamCleared || existing === null
				? status
				: new VercelIntegrationStatus({
						...status,
						lastError: `Maple could not delete its drains on the previous team (${existing.teamSlug}); remove them in that team's drain settings.`,
					})
		})

		const updateSettings = Effect.fn("VercelIntegrationService.updateSettings")(function* (
			orgId: OrgId,
			request: VercelSettingsRequest,
		) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const connection = yield* loadConnection(orgId)
			if (connection === null) {
				return yield* new IntegrationsNotConnectedError({ message: "Vercel is not connected" })
			}
			const forwarding: VercelForwarding = {
				projectScope: request.projectScope ?? connection.projectScope,
				projectIds: request.projectIds ?? connection.projectIds,
				samplingRate: request.samplingRate ?? connection.samplingRate,
				logsEnabled: request.logsEnabled ?? connection.logsEnabled,
				tracesEnabled: request.tracesEnabled ?? connection.tracesEnabled,
				aiGatewayEnabled: request.aiGatewayEnabled ?? connection.aiGatewayEnabled,
				speedInsightsEnabled: request.speedInsightsEnabled ?? connection.speedInsightsEnabled,
				webAnalyticsEnabled: request.webAnalyticsEnabled ?? connection.webAnalyticsEnabled,
				auditLogEnabled: request.auditLogEnabled ?? connection.auditLogEnabled,
			}
			yield* validateForwarding(forwarding)
			const now = yield* Clock.currentTimeMillis
			// Saved first: whatever the drains end up as, the next poll converges them on this.
			yield* updateConnection(orgId, connection.teamId, { ...forwarding, updatedAt: now })
			const token = yield* decryptToken(connection)
			const ingestKey = yield* drainKey(connection, SYSTEM_USER_ID)
			const outcomes = yield* reconcileDrains(connection, token, forwarding, ingestKey, true).pipe(
				Effect.mapError(toDrainError(connection.teamName, ingestUrl)),
			)
			if (!(yield* saveOutcomes(connection, outcomes, ingestKey.hash, now))) {
				// Disconnected or moved team while this ran: take back what it may have created.
				yield* removeDrains(connection, token)
			}
			const failure = firstError(outcomes)
			if (failure !== null) return yield* toDrainError(connection.teamName, ingestUrl)(failure)
			return yield* getStatus(orgId)
		})

		const disconnect = Effect.fn("VercelIntegrationService.disconnect")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const connection = yield* loadConnection(orgId)
			if (connection === null) return { disconnected: false, drainsRemoved: true }
			const drainsRemoved = yield* decryptToken(connection).pipe(
				Effect.flatMap((token) => removeDrains(connection, token)),
				Effect.catch((error) =>
					Effect.logWarning("vercel drain removal failed", { orgId, error: error.message }).pipe(
						Effect.as(false),
					),
				),
			)
			yield* deleteRows(orgId)
			return { disconnected: true, drainsRemoved }
		})

		const deployments = Effect.fn("VercelIntegrationService.deployments")(function* (
			orgId: OrgId,
			projectId: string | undefined,
			limit: number,
		) {
			const rows = yield* dbExecute((db) =>
				db.run(
					PG.from(VercelDeployments)
						.select()
						.where(($) => [
							$.orgId.eq(orgId),
							projectId === undefined ? undefined : $.projectId.eq(projectId),
						])
						.orderBy(["createdAtVercel", "desc"])
						.limit(limit),
				),
			)
			return Arr.map(rows, toSummary)
		})

		const pollOrg = Effect.fn("VercelIntegrationService.pollOrg")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			const skip = (reason: string): VercelPollOrgSummary => ({
				orgId,
				skipped: reason,
				deploymentsUpserted: 0,
				drainsRepaired: 0,
				failures: 0,
			})
			const connection = yield* loadConnection(orgId)
			if (connection === null) return skip("not connected")
			if (connection.authFailedAt !== null) return skip("token rejected")
			const now = yield* Clock.currentTimeMillis
			const polled = yield* withLease(vercelLease(connection.id), now, (lease) =>
				pollClaimed(orgId, lease, skip),
			)
			if (Option.isSome(polled)) return polled.value
			// A rate limit's hold reads apart from an overlapping tick's lease on the span.
			return skip(connection.holdUntil !== null && connection.holdUntil > now ? "held" : "lease held")
		})

		/** One org's pass under its connection's lease. */
		const pollClaimed = Effect.fnUntraced(function* (
			orgId: OrgId,
			lease: VercelLease,
			skip: (reason: string) => VercelPollOrgSummary,
		) {
			const claimed = lease.row
			const now = lease.now
			yield* Effect.annotateCurrentSpan("maple.vercel.team_id", claimed.teamId)

			// Lands only while the org is still on the claimed team: a reconnect elsewhere is not overwritten.
			const write = (set: PG.UpdateSetOf<typeof VercelConnections>) =>
				lease.write({ ...set, updatedAt: now })
			const errorsRef = yield* Ref.make<ReadonlyArray<string>>([])
			const recordError = (message: string) => Ref.update(errorsRef, (errors) => [...errors, message])

			/** Ends the pass for a token or rate-limit failure; returns whether it did. */
			const stopFor = (error: VercelApiError) =>
				Effect.gen(function* () {
					const failure = vercelPollFailure(error)
					if (failure._tag === "Rejected") {
						// Only against the token that failed: a token saved meanwhile is not paused.
						yield* dbExecute((db) =>
							db.run(
								PG.update(VercelConnections)
									.set({
										authFailedAt: now,
										lastError: error.message,
										lastErrorAt: now,
										updatedAt: now,
									})
									.where(($) => [
										$.orgId.eq(orgId),
										$.tokenCiphertext.eq(claimed.tokenCiphertext),
									]),
							),
						)
						yield* reportTick(claimed.sourceId, pollFailureOutcome(failure), now)
						return true
					}
					if (failure._tag === "RateLimited") {
						yield* lease.holdFor(failure)
						yield* write({ lastError: error.message, lastErrorAt: now })
						return true
					}
					return false
				})

			const body = Effect.gen(function* () {
				const token = yield* decryptToken(claimed)
				let forwarding: VercelForwarding = claimed

				if (
					claimed.discoveredAt === null ||
					Num.subtract(now, claimed.discoveredAt) >= DISCOVERY_TTL_MS
				) {
					const projects = yield* Effect.result(listProjects(httpClient, token, claimed.teamId))
					if (Result.isSuccess(projects)) {
						yield* storeProjects(orgId, claimed.teamId, projects.success, now)
						// Vercel drops a deleted project from the drain; forget it too, or the drain reads as drifted forever.
						const listed = new Set(Arr.map(projects.success.projects, (project) => project.id))
						const kept = Arr.filter(claimed.projectIds, (id) => listed.has(id))
						const prune = projects.success.complete && kept.length < claimed.projectIds.length
						if (prune) forwarding = { ...claimed, projectIds: kept }
						yield* write(prune ? { discoveredAt: now, projectIds: kept } : { discoveredAt: now })
					} else if (yield* stopFor(projects.failure)) {
						return { ...skip(projects.failure.kind), failures: 1 }
					} else {
						yield* recordError(projects.failure.message)
					}
				}

				const since =
					claimed.deploymentsWatermarkAt === null
						? Num.subtract(now, INITIAL_DEPLOYMENTS_MS)
						: Num.subtract(claimed.deploymentsWatermarkAt, DEPLOYMENT_LOOKBACK_MS)
				let deploymentsUpserted = 0
				const listed = yield* Effect.result(
					listDeployments(httpClient, token, claimed.teamId, since, DEPLOYMENT_PAGES_PER_TICK),
				)
				if (Result.isSuccess(listed)) {
					yield* storeDeployments(orgId, claimed.teamId, listed.success, now)
					deploymentsUpserted = listed.success.length
					const newest = Num.ReducerMax.combineAll([
						claimed.deploymentsWatermarkAt ?? 0,
						...Arr.map(listed.success, (d) => d.createdAt),
					])
					if (newest > 0) yield* write({ deploymentsWatermarkAt: newest })
				} else if (yield* stopFor(listed.failure)) {
					return { ...skip(listed.failure.kind), failures: 1 }
				} else {
					yield* recordError(listed.failure.message)
				}

				let drainsRepaired = 0
				const ingestKey = yield* Effect.result(drainKey(claimed, SYSTEM_USER_ID))
				if (Result.isFailure(ingestKey)) {
					yield* recordError(ingestKey.failure.message)
				} else {
					const reconciled = yield* Effect.result(
						reconcileDrains(claimed, token, forwarding, ingestKey.success, false),
					)
					if (Result.isFailure(reconciled)) {
						// A drain 403 is the team's plan, not the token: only these two end the pass.
						if (isFatal(reconciled.failure) && (yield* stopFor(reconciled.failure))) {
							return { ...skip(reconciled.failure.kind), failures: 1 }
						}
						yield* recordError(reconciled.failure.message)
					} else {
						const outcomes = reconciled.success
						if (!(yield* saveOutcomes(claimed, outcomes, ingestKey.success.hash, now))) {
							// Disconnected or moved team while this ran: take back what it may have created.
							yield* removeDrains(claimed, token)
							return skip("disconnected")
						}
						const all = Arr.map(DRAIN_KINDS, (kind) => outcomes[kind])
						drainsRepaired = Arr.filter(all, (o) => o.changed).length
						const drainErrors = Arr.flatMap(all, (o) => (o.error === null ? [] : [o.error]))
						const stoppedOn = yield* Effect.findFirst(drainErrors, (error) =>
							Effect.gen(function* () {
								if (isFatal(error) && (yield* stopFor(error))) return true
								yield* recordError(error.message)
								return false
							}),
						)
						if (Option.isSome(stoppedOn)) {
							return { ...skip(stoppedOn.value.kind), drainsRepaired, failures: 1 }
						}
					}
				}

				const errors = yield* Ref.get(errorsRef)
				const lastError = errors.length === 0 ? null : Str.slice(0, 500)(errors[0] ?? "")
				yield* write(
					lastError === null
						? { lastSuccessAt: now, lastError: null, lastErrorAt: null }
						: { lastError, lastErrorAt: now },
				)
				yield* reportTick(
					claimed.sourceId,
					lastError === null
						? { _tag: "Ok" }
						: pollFailureOutcome({ _tag: "Upstream", message: lastError }),
					now,
				)
				yield* Effect.annotateCurrentSpan({
					"maple.vercel.deployments_upserted": deploymentsUpserted,
					"maple.vercel.drains_repaired": drainsRepaired,
					"maple.vercel.failures": errors.length,
				})
				return {
					orgId,
					skipped: null,
					deploymentsUpserted,
					drainsRepaired,
					failures: errors.length,
				} satisfies VercelPollOrgSummary
			})

			return yield* body.pipe(
				Effect.timeoutOrElse({
					duration: POLL_BUDGET,
					orElse: () =>
						write({
							lastError: "The Vercel sync ran out of time; it resumes on the next tick.",
							lastErrorAt: now,
						}).pipe(Effect.as({ ...skip("timed out"), failures: 1 })),
				}),
			)
		})

		const pollAllOrgs = Effect.gen(function* () {
			const connections = yield* dbExecute((db) =>
				db.run(
					PG.from(VercelConnections)
						.select("orgId")
						.where(($) => [$.authFailedAt.isNull()]),
				),
			)
			const summaries = yield* Effect.forEach(
				connections,
				(row) =>
					pollOrg(row.orgId).pipe(
						Effect.catchCause((cause) =>
							Cause.hasInterruptsOnly(cause)
								? Effect.interrupt
								: Effect.logWarning("vercel org poll failed", {
										orgId: row.orgId,
										error: summarizeCause(cause),
									}).pipe(
										Effect.as<VercelPollOrgSummary>({
											orgId: row.orgId,
											skipped: "org poll failed",
											deploymentsUpserted: 0,
											drainsRepaired: 0,
											failures: 1,
										}),
									),
						),
					),
				{ concurrency: ORG_CONCURRENCY },
			)
			return {
				orgs: connections.length,
				deploymentsUpserted: Arr.reduce(summaries, 0, (sum, s) =>
					Num.sum(sum, s.deploymentsUpserted),
				),
				drainsRepaired: Arr.reduce(summaries, 0, (sum, s) => Num.sum(sum, s.drainsRepaired)),
				failures: Arr.reduce(summaries, 0, (sum, s) => Num.sum(sum, s.failures)),
				skipped: Arr.filter(summaries, (s) => s.skipped !== null).length,
			} satisfies VercelPollAllOrgsSummary
		}).pipe(Effect.withSpan("VercelIntegrationService.pollAllOrgs"))

		/** Best effort: a failed or slow poll still leaves the connection for the cron to catch up. */
		const pollNow = (orgId: OrgId) =>
			pollOrg(orgId).pipe(
				Effect.timeoutOption(SYNC_NOW_TIMEOUT),
				Effect.catchCause((cause) =>
					Cause.hasInterruptsOnly(cause)
						? Effect.interrupt
						: Effect.logWarning("vercel on-demand poll failed", {
								orgId,
								error: summarizeCause(cause),
							}),
				),
				Effect.asVoid,
			)

		const sync = Effect.fn("VercelIntegrationService.sync")(function* (orgId: OrgId) {
			yield* Effect.annotateCurrentSpan({ orgId })
			yield* pollNow(orgId)
			return yield* getStatus(orgId)
		})

		return {
			getStatus,
			discover,
			connect,
			updateSettings,
			sync,
			disconnect,
			deployments,
			pollOrg,
			pollAllOrgs,
		} satisfies VercelIntegrationServiceApi
	}),
}) {
	static readonly layer = Layer.effect(this, this.make).pipe(
		Layer.provide(FetchHttpClient.layer),
		Layer.provide(OrgIngestKeysService.layer),
	)
}
