// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * `/product-analytics`' reads: the rail's options, the event names, a funnel (and its previous window
 * and breakdown), the property keys, the pages and the paths, plus the resolved window. Each goes
 * through `ReadCache` under the key the Foldkit page built (`requestKey(org, fn, { data })`).
 */
import { Query } from "@effect/ui"
import { ProductEventsFunnelWidgetParams, ProductEventsPathsWidgetParams } from "@maple/query-model"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import {
	getProductEventAttributeKeys,
	getProductEventNames,
	getProductEventsFunnelWidget,
	getProductEventsPathsWidget,
} from "@maple/web-data/warehouse/product-events"
import {
	getWebAnalyticsBreakdowns,
	getWebAnalyticsPages,
	WebAnalyticsFilterFields,
} from "@maple/web-data/warehouse/web-analytics"
import { Clock, Effect, Schema } from "effect"
import { TimeWindow, resolveWindow } from "../../data/time-range"
import {
	AttributeKeyRow,
	Breakdowns,
	EventRow,
	FunnelGroupRow,
	FunnelRow,
	PageRow,
	PathsRow,
} from "../pages/product-analytics/rows"
import type { WarehouseServices } from "@maple/web-data/warehouse/warehouse-services"
import { cachedRead } from "./define"
import { warehouseRead } from "./warehouse"

/** The page's warehouse reads stay this long once nobody shows them. */
const IDLE_TTL_MS = 30_000

/** Each read's tag: Try again refetches the panel that failed, Reload every one of them. */
export const BreakdownsTag = Query.Tag("productAnalytics/breakdowns")
export const EventsTag = Query.Tag("productAnalytics/events")
export const FunnelTag = Query.Tag("productAnalytics/funnel")
export const PropertyKeysTag = Query.Tag("productAnalytics/propertyKeys")
export const PagesTag = Query.Tag("productAnalytics/pages")
export const PathsTag = Query.Tag("productAnalytics/paths")
export const PRODUCT_ANALYTICS_TAGS = [
	BreakdownsTag,
	EventsTag,
	FunnelTag,
	PropertyKeysTag,
	PagesTag,
	PathsTag,
] as const

// --- the window ---------------------------------------------------------------------------------

/**
 * The window the URL's range names. A clock read, not a fetch: the first read snaps to the minute,
 * a Reload (`refreshVersion` past 0) reads up to now.
 */
export class ResolveProductAnalyticsWindow extends Query.Service<ResolveProductAnalyticsWindow>()(
	"maple/ResolveProductAnalyticsWindow",
	{
		args: {
			startTime: Schema.optional(Schema.String),
			endTime: Schema.optional(Schema.String),
			preset: Schema.String,
			timeZone: Schema.String,
			refreshVersion: Schema.Number,
		},
		success: TimeWindow,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ startTime, endTime, preset, timeZone, refreshVersion }) =>
		Effect.map(Clock.currentTimeMillis, (nowMs) =>
			resolveWindow({ startTime, endTime, preset, snap: refreshVersion === 0, timeZone }, nowMs),
		),
	)
}

// --- the reads ----------------------------------------------------------------------------------

const WindowFields = { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String }

/** The request's inputs, as the request key spells them: everything but the org. */
const dataOf = <A extends { readonly orgId: string }>({ orgId: _orgId, ...data }: A) => data

const decodeFailure: LoadFailure = toLoadFailure("Couldn't read the response")

/** The answer decoded with the page's row schema, as the Foldkit page decoded it. */
const decoded =
	<S extends Schema.Top & { readonly DecodingServices: never }>(schema: S) =>
	<E, R extends WarehouseServices>(
		read: Effect.Effect<unknown, E, R>,
	): Effect.Effect<S["Type"], LoadFailure, R> =>
		warehouseRead(read).pipe(
			Effect.flatMap((value) =>
				Effect.mapError(Schema.decodeUnknownEffect(schema)(value), () => decodeFailure),
			),
		)

export const BreakdownsArgs = Schema.Struct({
	...WindowFields,
	...WebAnalyticsFilterFields,
	limitPerDimension: Schema.Number,
})
export type BreakdownsArgs = typeof BreakdownsArgs.Type

export const breakdownsRead = cachedRead({
	operation: "getWebAnalyticsBreakdowns",
	idleTtlMs: IDLE_TTL_MS,
	schema: Breakdowns,
	orgId: (args: BreakdownsArgs) => args.orgId,
	input: (args: BreakdownsArgs) => ({ data: dataOf(args) }),
	load: (args: BreakdownsArgs) => decoded(Breakdowns)(getWebAnalyticsBreakdowns({ data: dataOf(args) })),
})

export class GetProductAnalyticsBreakdowns extends Query.Service<GetProductAnalyticsBreakdowns>()(
	"maple/GetProductAnalyticsBreakdowns",
	{
		args: BreakdownsArgs,
		success: Breakdowns,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [BreakdownsTag],
	},
) {
	static readonly layer = this.toLayer(breakdownsRead.fetcher)
}

export const EventNamesArgs = Schema.Struct({
	...WindowFields,
	...WebAnalyticsFilterFields,
	limit: Schema.Number,
})
export type EventNamesArgs = typeof EventNamesArgs.Type

const EventRows = Schema.Array(EventRow)

export const eventNamesRead = cachedRead({
	operation: "getProductEventNames",
	idleTtlMs: IDLE_TTL_MS,
	schema: EventRows,
	orgId: (args: EventNamesArgs) => args.orgId,
	input: (args: EventNamesArgs) => ({ data: dataOf(args) }),
	load: (args: EventNamesArgs) =>
		decoded(EventRows)(
			Effect.map(getProductEventNames({ data: dataOf(args) }), (response) => response.data),
		),
})

export class ListProductEventNames extends Query.Service<ListProductEventNames>()(
	"maple/ListProductEventNames",
	{
		args: EventNamesArgs,
		success: EventRows,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [EventsTag],
	},
) {
	static readonly layer = this.toLayer(eventNamesRead.fetcher)
}

export const FunnelArgs = Schema.Struct({ ...WindowFields, ...ProductEventsFunnelWidgetParams.fields })
export type FunnelArgs = typeof FunnelArgs.Type

const FunnelRows = Schema.Array(FunnelRow)
const FunnelGroupRows = Schema.Array(FunnelGroupRow)

const funnelRows = (args: FunnelArgs) =>
	Effect.map(getProductEventsFunnelWidget({ data: dataOf(args) }), (response) => response.data)

const funnelRead = cachedRead({
	operation: "getProductEventsFunnelWidget",
	idleTtlMs: IDLE_TTL_MS,
	schema: FunnelRows,
	orgId: (args: FunnelArgs) => args.orgId,
	input: (args: FunnelArgs) => ({ data: dataOf(args) }),
	load: (args: FunnelArgs) => decoded(FunnelRows)(funnelRows(args)),
})

const funnelBreakdownRead = cachedRead({
	operation: "getProductEventsFunnelWidget",
	idleTtlMs: IDLE_TTL_MS,
	schema: FunnelGroupRows,
	orgId: (args: FunnelArgs) => args.orgId,
	input: (args: FunnelArgs) => ({ data: dataOf(args) }),
	load: (args: FunnelArgs) => decoded(FunnelGroupRows)(funnelRows(args)),
})

/** A funnel's steps: this window's (with details) or the previous one's (counts only). */
export class GetProductAnalyticsFunnel extends Query.Service<GetProductAnalyticsFunnel>()(
	"maple/GetProductAnalyticsFunnel",
	{ args: FunnelArgs, success: FunnelRows, error: LoadFailure, staleTime: "30 seconds", tags: [FunnelTag] },
) {
	static readonly layer = this.toLayer(funnelRead.fetcher)
}

/** The same funnel split by its breakdown: each step once per group. */
export class GetProductAnalyticsFunnelBreakdown extends Query.Service<GetProductAnalyticsFunnelBreakdown>()(
	"maple/GetProductAnalyticsFunnelBreakdown",
	{
		args: FunnelArgs,
		success: FunnelGroupRows,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [FunnelTag],
	},
) {
	static readonly layer = this.toLayer(funnelBreakdownRead.fetcher)
}

export const AttributeKeysArgs = Schema.Struct({
	...WindowFields,
	limit: Schema.Number,
	scope: Schema.optional(Schema.Literals(["user", "group"])),
})
export type AttributeKeysArgs = typeof AttributeKeysArgs.Type

const AttributeKeyRows = Schema.Array(AttributeKeyRow)

const attributeKeysRead = cachedRead({
	operation: "getProductEventAttributeKeys",
	idleTtlMs: IDLE_TTL_MS,
	schema: AttributeKeyRows,
	orgId: (args: AttributeKeysArgs) => args.orgId,
	input: (args: AttributeKeysArgs) => ({ data: dataOf(args) }),
	load: (args: AttributeKeysArgs) =>
		decoded(AttributeKeyRows)(
			Effect.map(getProductEventAttributeKeys({ data: dataOf(args) }), (response) => response.data),
		),
})

export class ListProductEventAttributeKeys extends Query.Service<ListProductEventAttributeKeys>()(
	"maple/ListProductEventAttributeKeys",
	{
		args: AttributeKeysArgs,
		success: AttributeKeyRows,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [PropertyKeysTag],
	},
) {
	static readonly layer = this.toLayer(attributeKeysRead.fetcher)
}

export const PagesArgs = Schema.Struct({ ...WindowFields, limit: Schema.Number })
export type PagesArgs = typeof PagesArgs.Type

const PageRows = Schema.Array(PageRow)

const pagesRead = cachedRead({
	operation: "getWebAnalyticsPages",
	idleTtlMs: IDLE_TTL_MS,
	schema: PageRows,
	orgId: (args: PagesArgs) => args.orgId,
	input: (args: PagesArgs) => ({ data: dataOf(args) }),
	load: (args: PagesArgs) =>
		decoded(PageRows)(
			Effect.map(getWebAnalyticsPages({ data: dataOf(args) }), (response) => response.data),
		),
})

export class ListProductAnalyticsPages extends Query.Service<ListProductAnalyticsPages>()(
	"maple/ListProductAnalyticsPages",
	{ args: PagesArgs, success: PageRows, error: LoadFailure, staleTime: "30 seconds", tags: [PagesTag] },
) {
	static readonly layer = this.toLayer(pagesRead.fetcher)
}

export const PathsArgs = Schema.Struct({ ...WindowFields, ...ProductEventsPathsWidgetParams.fields })
export type PathsArgs = typeof PathsArgs.Type

const PathsRows = Schema.Array(PathsRow)

const pathsRead = cachedRead({
	operation: "getProductEventsPathsWidget",
	idleTtlMs: IDLE_TTL_MS,
	schema: PathsRows,
	orgId: (args: PathsArgs) => args.orgId,
	input: (args: PathsArgs) => ({ data: dataOf(args) }),
	load: (args: PathsArgs) =>
		decoded(PathsRows)(
			Effect.map(getProductEventsPathsWidget({ data: dataOf(args) }), (response) => response.data),
		),
})

export class GetProductAnalyticsPaths extends Query.Service<GetProductAnalyticsPaths>()(
	"maple/GetProductAnalyticsPaths",
	{ args: PathsArgs, success: PathsRows, error: LoadFailure, staleTime: "30 seconds", tags: [PathsTag] },
) {
	static readonly layer = this.toLayer(pathsRead.fetcher)
}
