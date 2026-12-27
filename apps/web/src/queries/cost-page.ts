/**
 * `/cost`'s reads: the org's sources, the window, its totals, daily series, breakdown and the rail's
 * facets, the service links, and what the add-source steps read of each connection.
 */
import { Command, Query } from "effect/ui"
import { CostCurrency, CostFilters } from "@maple/domain/cost"
import {
	CostBreakdownResponse,
	CostBreakdownSortBy,
	CostServiceLinkListResponse,
	CostSourcesResponse,
	CostTimeseriesResponse,
	CostTotalsResponse,
	GcpCostStatus,
	GithubCostInstallations,
	PlanetScaleCostStatus,
	VercelCostStatus,
} from "@maple/domain/http"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import {
	getCostBreakdown,
	getCostSources,
	getCostTimeseries,
	getCostTotals,
} from "@maple/web-data/warehouse/cost"
import { parseWarehouseDateTime, zonedDateParts } from "@maple/query-client/datetime"
import { Array as Arr, Clock, Effect, Schema, Option, String as Str } from "effect"
import { resolveWindow, TimeWindow, type WindowRequest } from "../data/time-range"
import { readRecentServiceNames } from "../pages/alerts/model/shared/services"
import { MapleInternalApiClient } from "../platform/api-clients"
import { COST_GROUP_BYS } from "../route/search"
import { CostFacets, perDimension } from "../pages/cost/shared/derive"
import { warehouseRead } from "./warehouse"

/** Every read of the window's cost: Try again and a source's write ask for them again. */
export const CostDataTag = Query.Tag("cost/data")
export const CostSourcesTag = Query.Tag("cost/sources")
export const CostLinksTag = Query.Tag("cost/links")

/**
 * The UTC days a range names, as cost is kept by UTC day. A preset counts UTC days, and a picked
 * range keeps the calendar dates it was picked as, whatever the zone they were picked in.
 */
export const costWindow = (
	request: WindowRequest & { readonly timeZone: string },
	nowMs: number,
): TimeWindow => {
	const window = resolveWindow({ ...request, timeZone: "UTC" }, nowMs)
	if (request.startTime === undefined || request.endTime === undefined) return window
	const dateOf = (value: string) => {
		const { year, month, day } = zonedDateParts(parseWarehouseDateTime(value), request.timeZone)
		return Arr.join(
			Arr.map([year, month, day], (part) => Str.padStart(2, "0")(String(part))),
			"-",
		)
	}
	return {
		startTime: `${dateOf(window.startTime)} 00:00:00`,
		endTime: `${dateOf(window.endTime)} 23:59:59`,
	}
}

/** The window the URL's range names, and the clock it was read at. Reload reads up to now. */
export class ResolveCostWindow extends Query.Service<ResolveCostWindow>()("maple/ResolveCostWindow", {
	args: {
		startTime: Schema.optional(Schema.String),
		endTime: Schema.optional(Schema.String),
		preset: Schema.String,
		timeZone: Schema.String,
		refreshVersion: Schema.Number,
	},
	success: Schema.Struct({ window: TimeWindow, nowMs: Schema.Number }),
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) => ({
			window: costWindow({ startTime, endTime, preset, snap: refreshVersion === 0, timeZone }, nowMs),
			nowMs,
		})),
	)
}

/** The org's cost sources: they decide between the on-ramp, the first-sync wait and the reads. */
export class ListCostSources extends Query.Service<ListCostSources>()("maple/ListCostSources", {
	args: { orgId: Schema.String },
	success: CostSourcesResponse,
	error: LoadFailure,
	staleTime: "30 seconds",
	tags: [CostSourcesTag],
}) {
	static readonly layer = this.toLayer(() => warehouseRead(getCostSources()))
}

const WindowFields = {
	orgId: Schema.String,
	/** Bumped when a source is removed: the cost on show included its cost, so it is not shown again. */
	generation: Schema.Number,
	startTime: Schema.String,
	endTime: Schema.String,
	filters: Schema.optional(CostFilters),
	/** Unset, a read sums the currency most of the window's cost is in. */
	currency: Schema.optional(CostCurrency),
}
export const CostWindowArgs = Schema.Struct(WindowFields)
export type CostWindowArgs = typeof CostWindowArgs.Type

type ReadKeyArgs = Readonly<{
	generation: number
	groupBy?: string | undefined
	currency?: string | undefined
}>

/**
 * What a window read's answer was read for: its generation, its currency, and its grouping where it
 * has one. A read whose args move (another grouping, a removal) comes back holding the answer it had;
 * the page shows an answer only under the key it was read for. A filter or another window keeps the
 * rows on show.
 */
export const readKey = (args: ReadKeyArgs): string =>
	`${args.generation}:${args.currency ?? ""}:${args.groupBy ?? ""}`

/** A window read's answer with the key it was read for. */
export const Keyed = <S extends Schema.Top>(value: S) => Schema.Struct({ key: Schema.String, value })

/** `read`'s answer under the key of `args`. */
export const keyedRead = <A, E, R>(
	args: ReadKeyArgs,
	read: Effect.Effect<A, E, R>,
): Effect.Effect<{ readonly key: string; readonly value: A }, E, R> =>
	Effect.map(read, (value) => ({ key: readKey(args), value }))

/** An unset filter or currency stays out of the body: an `undefined` key would encode as null. */
const windowOf = (args: CostWindowArgs) => ({
	startTime: args.startTime,
	endTime: args.endTime,
	...Option.match(Option.fromUndefinedOr(args.filters), {
		onNone: () => undefined,
		onSome: (filters) => ({ filters }),
	}),
	...Option.match(Option.fromUndefinedOr(args.currency), {
		onNone: () => undefined,
		onSome: (currency) => ({ currency }),
	}),
})

export class GetCostTotals extends Query.Service<GetCostTotals>()("maple/GetCostTotals", {
	args: WindowFields,
	success: Keyed(CostTotalsResponse),
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [CostDataTag],
}) {
	static readonly layer = this.toLayer((args) =>
		keyedRead(args, warehouseRead(getCostTotals({ data: windowOf(args) }))),
	)
}

const GroupBy = Schema.Literals(COST_GROUP_BYS)

export const CostTimeseriesArgs = Schema.Struct({ ...WindowFields, groupBy: GroupBy, limit: Schema.Number })
export type CostTimeseriesArgs = typeof CostTimeseriesArgs.Type

export class GetCostTimeseries extends Query.Service<GetCostTimeseries>()("maple/GetCostTimeseries", {
	args: CostTimeseriesArgs.fields,
	success: Keyed(CostTimeseriesResponse),
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [CostDataTag],
}) {
	static readonly layer = this.toLayer((args) =>
		keyedRead(
			args,
			warehouseRead(
				getCostTimeseries({ data: { ...windowOf(args), groupBy: args.groupBy, limit: args.limit } }),
			),
		),
	)
}

export const CostBreakdownArgs = Schema.Struct({
	...WindowFields,
	groupBy: GroupBy,
	sortBy: CostBreakdownSortBy,
	limit: Schema.Number,
})
export type CostBreakdownArgs = typeof CostBreakdownArgs.Type

export class GetCostBreakdown extends Query.Service<GetCostBreakdown>()("maple/GetCostBreakdown", {
	args: CostBreakdownArgs.fields,
	success: Keyed(CostBreakdownResponse),
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [CostDataTag],
}) {
	static readonly layer = this.toLayer((args) =>
		keyedRead(
			args,
			warehouseRead(
				getCostBreakdown({
					data: {
						...windowOf(args),
						groupBy: args.groupBy,
						sortBy: args.sortBy,
						limit: args.limit,
					},
				}),
			),
		),
	)
}

/** Per dimension, the filters its own facet reads under: every other dimension's, never its own. */
export const CostFacetsArgs = Schema.Struct({
	orgId: Schema.String,
	generation: Schema.Number,
	startTime: Schema.String,
	endTime: Schema.String,
	filters: Schema.Struct(perDimension(() => Schema.optional(CostFilters))),
	currency: Schema.optional(CostCurrency),
	limit: Schema.Number,
})
export type CostFacetsArgs = typeof CostFacetsArgs.Type

/** The filter rail's values: one breakdown per dimension, read side by side. */
export class GetCostFacets extends Query.Service<GetCostFacets>()("maple/GetCostFacets", {
	args: CostFacetsArgs.fields,
	success: Keyed(CostFacets),
	error: LoadFailure,
	staleTime: "1 minute",
	tags: [CostDataTag],
}) {
	static readonly layer = this.toLayer((args) =>
		keyedRead(
			args,
			warehouseRead(
				Effect.all(
					perDimension((groupBy) =>
						Effect.map(
							getCostBreakdown({
								data: {
									...windowOf({ ...args, filters: args.filters[groupBy] }),
									groupBy,
									sortBy: "cost",
									limit: args.limit,
								},
							}),
							(response) => response.rows,
						),
					),
					{ concurrency: "unbounded" },
				),
			),
		),
	)
}

/** The org's service links: a Postgres read, nothing from the warehouse. */
export class ListCostServiceLinks extends Query.Service<ListCostServiceLinks>()(
	"maple/ListCostServiceLinks",
	{
		args: { orgId: Schema.String },
		success: CostServiceLinkListResponse,
		error: LoadFailure,
		staleTime: "1 minute",
		tags: [CostLinksTag],
	},
) {
	static readonly layer = this.toLayer(() =>
		Effect.flatMap(MapleInternalApiClient, (client) => client.costServiceLinks.list()).pipe(
			Effect.mapError(toLoadFailure),
		),
	)
}

/** The services traced in the last day, which the link dialog suggests. */
export class ListRecentServiceNames extends Query.Service<ListRecentServiceNames>()(
	"maple/ListRecentServiceNames",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(Schema.String),
		error: LoadFailure,
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(() => Effect.mapError(readRecentServiceNames, toLoadFailure))
}

// --- what the add-source steps read of a connection; `opening` reads it again each time the step opens.

const StepArgs = { orgId: Schema.String, opening: Schema.Number }

export class ListGithubCostInstallations extends Query.Service<ListGithubCostInstallations>()(
	"maple/ListGithubCostInstallations",
	{ args: StepArgs, success: GithubCostInstallations, error: LoadFailure, staleTime: "Infinity" },
) {
	static readonly layer = this.toLayer(() =>
		Effect.flatMap(MapleInternalApiClient, (client) => client.githubCost.list()).pipe(
			Effect.mapError(toLoadFailure),
		),
	)
}

export class ReadVercelCostStatus extends Query.Service<ReadVercelCostStatus>()(
	"maple/ReadVercelCostStatus",
	{ args: StepArgs, success: VercelCostStatus, error: LoadFailure, staleTime: "Infinity" },
) {
	static readonly layer = this.toLayer(() =>
		Effect.flatMap(MapleInternalApiClient, (client) => client.vercelCost.status()).pipe(
			Effect.mapError(toLoadFailure),
		),
	)
}

export class ReadPlanetScaleCostStatus extends Query.Service<ReadPlanetScaleCostStatus>()(
	"maple/ReadPlanetScaleCostStatus",
	{ args: StepArgs, success: PlanetScaleCostStatus, error: LoadFailure, staleTime: "Infinity" },
) {
	static readonly layer = this.toLayer(() =>
		Effect.flatMap(MapleInternalApiClient, (client) => client.planetScaleCost.status()).pipe(
			Effect.mapError(toLoadFailure),
		),
	)
}

export class ReadGcpCostStatus extends Query.Service<ReadGcpCostStatus>()("maple/ReadGcpCostStatus", {
	args: StepArgs,
	success: GcpCostStatus,
	error: LoadFailure,
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(() =>
		Effect.flatMap(MapleInternalApiClient, (client) => client.gcpCost.status()).pipe(
			Effect.mapError(toLoadFailure),
		),
	)
}

// --- asking again ---------------------------------------------------------------------------------

/** Try again: every read of the page asks again (a read that answered keeps its data meanwhile). */
export class RetryCostReads extends Command.Service<RetryCostReads>()("cost/RetryReads", {
	invalidates: () => [CostSourcesTag, CostDataTag, CostLinksTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** After a source was added or removed: the sources and the window's cost are read again. */
export class RefreshCostAfterWrite extends Command.Service<RefreshCostAfterWrite>()(
	"cost/RefreshAfterWrite",
	{ invalidates: () => [CostSourcesTag, CostDataTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** After a link was saved or removed: the links and the cost by service are read again. */
export class RefreshCostAfterLink extends Command.Service<RefreshCostAfterLink>()("cost/RefreshAfterLink", {
	invalidates: () => [CostLinksTag, CostDataTag],
}) {
	static readonly layer = this.toLayer(() => Effect.void)
}
