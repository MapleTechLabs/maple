import {
	IntegrationsPersistenceError,
	type OrgId,
	type UserId,
	type VercelDrainState,
	type VercelProjectScope,
} from "@maple/domain/http"
import { hashIngestKey } from "@maple/backend/platform/credential-tokens"
import type { VercelConnectionRow } from "@maple/db/tables"
import { Effect, Number as Num, Option, Result, Array as Arr, Record as Rec } from "effect"
import type { HttpClient } from "effect/http"
import type { OrgIngestKeysService } from "@maple/backend/services/org/OrgIngestKeysService"
import { publicSourceId } from "@maple/backend/services/integrations/integration-sources"
import {
	createDrain,
	deleteDrain,
	listDrains,
	updateDrain,
	type VercelApiError,
	type VercelDrainBody,
	type VercelDrainInfo,
	type VercelListedDrain,
} from "./api"

type DrainKind = "logs" | "traces" | "aiGateway" | "speedInsights" | "webAnalytics" | "auditLog"
export const DRAIN_KINDS: ReadonlyArray<DrainKind> = [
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
export type DrainOwner = Pick<
	VercelConnectionRow,
	"orgId" | "teamId" | (typeof DRAINS)[DrainKind]["storedId"]
>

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

export type DrainOutcomes = Readonly<Record<DrainKind, DrainOutcome>>

export const firstError = (outcomes: DrainOutcomes) =>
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
export const isFatal = (error: VercelApiError) =>
	error.kind === "unauthorized" || error.kind === "rate_limited"
/** Vercel declining a request it understood, e.g. a product or plan the team lacks. */
const isRefusal = (error: VercelApiError) =>
	error.status !== undefined && error.status >= 400 && error.status < 500 && !isFatal(error)
const samplingRateMatches = (actual: number, desired: number) => {
	const delta = Num.subtract(actual, desired)
	return delta > -1e-6 && delta < 1e-6
}

const sameIds = (a: ReadonlyArray<string>, b: ReadonlyArray<string>) =>
	a.length === b.length && Arr.join([...a].sort(), "\n") === Arr.join([...b].sort(), "\n")

export const makeVercelDrains = (
	httpClient: HttpClient.HttpClient,
	ingestKeys: typeof OrgIngestKeysService.Service,
	lookupHmacKey: string,
	ingestUrl: string,
) => {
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
			...Option.match(Option.fromUndefinedOr(sampling), {
				onNone: () => undefined,
				onSome: (sampling) => ({ sampling }),
			}),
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
				samplingRateMatches(rule.rate, forwarding.samplingRate) &&
				rule.env === undefined &&
				rule.requestPath === undefined
			: rule === undefined
		return (
			drain.endpoint !== drainEndpoint(kind, orgId) ||
			(reenable && drain.status === "disabled") ||
			!samplingMatches ||
			!sameIds(drain.projectIds, drainScope(kind, forwarding) === "some" ? forwarding.projectIds : [])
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
			Arr.reduce<VercelListedDrain, VercelListedDrain | undefined>(own, undefined, (newest, drain) =>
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
		const nothingPicked = drainScope(kind, forwarding) === "some" && forwarding.projectIds.length === 0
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

	return { drainKey, reconcileDrains, removeDrains }
}
