/**
 * The errors hub's reads: the day window, the totals, the sidebar's facets, the issue pages, the
 * rows' volume and trend, and the investigations joined onto them.
 */
import { V2ErrorIssueListQuery, V2ErrorIssueServiceCount, V2Investigation } from "@maple/domain/http/v2"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import {
	getErrorsByType,
	getErrorsFacets,
	getErrorsSpark,
	getErrorsSummary,
} from "@maple/web-data/warehouse/errors"
import { Query } from "effect/ui"
import { Number as Num, Array as Arr, Clock, Effect, Schema } from "effect"
import { resolveWindow, TimeWindow } from "../data/time-range"
import { MapleApiV2Client } from "../platform/api-clients"
import {
	BusiestIssues,
	busiestMatches,
	ErrorsSummary,
	IssuePage,
	RANK_LOOKUP_LIMIT,
	SparkSeries,
	VolumeRow,
} from "../pages/errors/hub-data"
import { ErrorIssueInvestigationsTag } from "./error-issue"
import { warehouseRead } from "./warehouse"

/** Every issue read; a write re-reads them. */
export const ErrorIssuesTag = Query.Tag("errorIssues")
/** Every warehouse read of the hub; Reload re-reads them over a fresh window. */
export const ErrorsWarehouseTag = Query.Tag("errorsWarehouse")

/** The trend window, the hub's fixed day, and the clock it was read at. */
export const ErrorsWindow = Schema.Struct({ window: TimeWindow, nowMs: Schema.Number })
export type ErrorsWindow = typeof ErrorsWindow.Type

/** A clock read: the first snaps to the minute, each Reload (`refreshVersion`) reads up to now. */
export class ResolveErrorsWindow extends Query.Service<ResolveErrorsWindow>()("maple/ResolveErrorsWindow", {
	args: { preset: Schema.String, timeZone: Schema.String, refreshVersion: Schema.Number },
	success: ErrorsWindow,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: resolveWindow({ preset, snap: refreshVersion === 0, timeZone }, nowMs),
			nowMs,
		})),
	)
}

/** The warehouse side's filters: the window plus the sidebar's service and environment. */
export const WarehouseFilters = Schema.Struct({
	orgId: Schema.String,
	startTime: Schema.String,
	endTime: Schema.String,
	services: Schema.optional(Schema.Array(Schema.String)),
	deploymentEnvs: Schema.optional(Schema.Array(Schema.String)),
})
export type WarehouseFilters = typeof WarehouseFilters.Type

const dataOf = ({ startTime, endTime, services, deploymentEnvs }: WarehouseFilters) => ({
	startTime,
	endTime,
	services,
	deploymentEnvs,
})

export class GetErrorsSummary extends Query.Service<GetErrorsSummary>()("maple/GetErrorsSummary", {
	args: WarehouseFilters,
	success: Schema.NullOr(ErrorsSummary),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ErrorsWarehouseTag],
}) {
	static readonly layer = this.toLayer((filters) =>
		warehouseRead(Effect.map(getErrorsSummary({ data: dataOf(filters) }), (response) => response.data)),
	)
}

/** Open issues per service: the sidebar's Service section. */
export class ListErrorServiceCounts extends Query.Service<ListErrorServiceCounts>()(
	"maple/ListErrorServiceCounts",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(V2ErrorIssueServiceCount),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ErrorIssuesTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) => () =>
				client.errorIssues
					.serviceCounts()
					.pipe(
						Effect.mapBoth({ onSuccess: (response) => response.data, onFailure: toLoadFailure }),
					),
		),
	)
}

/** The environments seen over the window: the sidebar's Environment section. */
export class ListErrorEnvironments extends Query.Service<ListErrorEnvironments>()(
	"maple/ListErrorEnvironments",
	{
		args: { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String },
		success: Schema.Array(Schema.String),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ErrorsWarehouseTag],
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime }) =>
		warehouseRead(
			Effect.map(getErrorsFacets({ data: { startTime, endTime } }), (response) =>
				Arr.map(response.data.deploymentEnvs, (env) => env.name),
			),
		),
	)
}

/**
 * The impact sort's head: the window's busiest fingerprints, then their issues.
 * `listKey` comes back with them, so rows kept from another filter are told apart.
 */
export class ListBusiestErrorIssues extends Query.Service<ListBusiestErrorIssues>()(
	"maple/ListBusiestErrorIssues",
	{
		args: {
			...WarehouseFilters.fields,
			listKey: Schema.String,
			limit: Schema.Number,
			query: V2ErrorIssueListQuery,
		},
		success: BusiestIssues,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [ErrorsWarehouseTag, ErrorIssuesTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ listKey, limit, query, ...filters }) =>
					Effect.gen(function* () {
						const ranked = yield* warehouseRead(
							getErrorsByType({ data: { ...dataOf(filters), limit } }),
						)
						const ranking = Arr.map(ranked.data, ({ fingerprintHash, count }) => ({
							fingerprintHash,
							count,
						}))
						const issues = yield* busiestMatches(ranking, (hashes) =>
							client.errorIssues
								.list({
									query: {
										...query,
										limit: RANK_LOOKUP_LIMIT,
										fingerprint_hash: Arr.join(hashes, ","),
									},
								})
								.pipe(
									Effect.mapBoth({
										onSuccess: (page) => page.data,
										onFailure: toLoadFailure,
									}),
								),
						)
						return { listKey, ranking, issues }
					}),
		),
	)
}

/** One page of the issue list; `query.cursor` names a later page. */
export class ListErrorIssuesPage extends Query.Service<ListErrorIssuesPage>()("maple/ListErrorIssuesPage", {
	args: { orgId: Schema.String, query: V2ErrorIssueListQuery },
	success: IssuePage,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ErrorIssuesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ query }) =>
					client.errorIssues.list({ query }).pipe(
						Effect.mapBoth({
							onSuccess: (response) => ({
								data: response.data,
								hasMore: response.has_more,
								nextCursor: response.next_cursor,
							}),
							onFailure: toLoadFailure,
						}),
					),
		),
	)
}

export const FingerprintArgs = Schema.Struct({
	...WarehouseFilters.fields,
	fingerprintHashes: Schema.Array(Schema.String),
})
export type FingerprintArgs = typeof FingerprintArgs.Type

export const SparkArgs = Schema.Struct({ ...FingerprintArgs.fields, bucketSeconds: Schema.Number })
export type SparkArgs = typeof SparkArgs.Type

/** Window counts for the rows on screen, asked for by fingerprint. */
export class GetErrorsVolume extends Query.Service<GetErrorsVolume>()("maple/GetErrorsVolume", {
	args: FingerprintArgs,
	success: Schema.Array(VolumeRow),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ErrorsWarehouseTag],
}) {
	static readonly layer = this.toLayer(({ fingerprintHashes, ...filters }) =>
		warehouseRead(
			Effect.map(
				getErrorsByType({
					data: {
						...dataOf(filters),
						fingerprintHashes: [...fingerprintHashes],
						limit: Num.ReducerMax.combine(1, fingerprintHashes.length),
					},
				}),
				(response) => response.data,
			),
		),
	)
}

/** The rows' trend, one series per fingerprint. */
export class GetErrorsSpark extends Query.Service<GetErrorsSpark>()("maple/GetErrorsSpark", {
	args: SparkArgs,
	success: Schema.Array(SparkSeries),
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [ErrorsWarehouseTag],
}) {
	static readonly layer = this.toLayer(({ fingerprintHashes, bucketSeconds, ...filters }) =>
		warehouseRead(
			Effect.map(
				getErrorsSpark({
					data: { ...dataOf(filters), fingerprintHashes: [...fingerprintHashes], bucketSeconds },
				}),
				(response) => response.data,
			),
		),
	)
}

/** The latest investigations, joined onto rows by issue. */
export class ListErrorInvestigations extends Query.Service<ListErrorInvestigations>()(
	"maple/ListErrorInvestigations",
	{
		args: { orgId: Schema.String, limit: Schema.Number },
		success: Schema.Array(V2Investigation),
		error: LoadFailure,
		staleTime: "1 minute",
		tags: [ErrorIssueInvestigationsTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ limit }) =>
					client.investigations.list({ query: { limit } }).pipe(
						Effect.mapBoth({
							onSuccess: (response) => response.data,
							onFailure: toLoadFailure,
						}),
					),
		),
	)
}
