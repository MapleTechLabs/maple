// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * One Cloudflare zone's reads: the traffic detail, DNS, security, facets, the zone rollup under the
 * page's filters, the stored breakdown and the live long-tail lookup. Reload invalidates them all
 * (`CloudflareInfraTag`); a breakdown or live Try again retries its read alone.
 */
import { Command, Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import {
	CLOUDFLARE_BREAKDOWN_DIMENSIONS,
	getCloudflareTopTraffic,
	getCloudflareZoneBreakdown,
	getCloudflareZoneDetail,
	getCloudflareZoneDns,
	getCloudflareZoneFacets,
	getCloudflareZones,
	getCloudflareZoneSecurity,
} from "@maple/web-data/warehouse/cloudflare-infra"
import { Effect, Schema } from "effect"
import {
	TopTraffic,
	ZoneBreakdown,
	ZoneDetail,
	ZoneDns,
	ZoneFacets,
	ZoneFilters,
	ZoneRow,
	ZoneSecurity,
} from "../../page/infra-integrations/cloudflare/data"
import { CloudflareInfraTag } from "./cloudflare-infra"
import { warehouseRead } from "./warehouse"

const Range = { orgId: Schema.String, startTime: Schema.String, endTime: Schema.String }
const Filtered = { ...Range, ...ZoneFilters.fields }
const Detail = { ...Filtered, serviceName: Schema.String, bucketSeconds: Schema.Number }

const READ = { error: LoadFailure, staleTime: "30 seconds", tags: [CloudflareInfraTag] } as const

/** The request fields without the org: the server reads it from the session. */
const dataOf = <A extends { readonly orgId: string }>({ orgId: _, ...data }: A) => data

export class ReadCloudflareZoneDetail extends Query.Service<ReadCloudflareZoneDetail>()(
	"maple/ReadCloudflareZoneDetail",
	{ ...READ, args: Detail, success: ZoneDetail },
) {
	static readonly layer = this.toLayer((args) =>
		warehouseRead(
			Effect.map(getCloudflareZoneDetail({ data: dataOf(args) }), (detail): ZoneDetail => detail),
		),
	)
}

export class ReadCloudflareZoneDns extends Query.Service<ReadCloudflareZoneDns>()(
	"maple/ReadCloudflareZoneDns",
	{ ...READ, args: Detail, success: ZoneDns },
) {
	static readonly layer = this.toLayer((args) =>
		warehouseRead(Effect.map(getCloudflareZoneDns({ data: dataOf(args) }), (dns): ZoneDns => dns)),
	)
}

export class ReadCloudflareZoneSecurity extends Query.Service<ReadCloudflareZoneSecurity>()(
	"maple/ReadCloudflareZoneSecurity",
	{ ...READ, args: Detail, success: ZoneSecurity },
) {
	static readonly layer = this.toLayer((args) =>
		warehouseRead(
			Effect.map(
				getCloudflareZoneSecurity({ data: dataOf(args) }),
				(security): ZoneSecurity => security,
			),
		),
	)
}

export class ReadCloudflareZoneFacets extends Query.Service<ReadCloudflareZoneFacets>()(
	"maple/ReadCloudflareZoneFacets",
	{ ...READ, args: { ...Filtered, serviceName: Schema.String }, success: ZoneFacets },
) {
	static readonly layer = this.toLayer((args) =>
		warehouseRead(getCloudflareZoneFacets({ data: dataOf(args) })),
	)
}

/** The zone list's rollup under the page's filters, for this zone's bytes, visits and latency. */
export class ReadCloudflareFilteredZones extends Query.Service<ReadCloudflareFilteredZones>()(
	"maple/ReadCloudflareFilteredZones",
	{ ...READ, args: Filtered, success: Schema.Array(ZoneRow) },
) {
	static readonly layer = this.toLayer((args) =>
		warehouseRead(
			Effect.map(
				getCloudflareZones({ data: dataOf(args) }),
				(response): ReadonlyArray<ZoneRow> => response.zones,
			),
		),
	)
}

/** The breakdown's own retry. */
export const CloudflareBreakdownTag = Query.Tag("infra/cloudflare/zone-breakdown")

export class RetryCloudflareBreakdown extends Command.Service<RetryCloudflareBreakdown>()(
	"infra/cloudflare/RetryBreakdown",
	{ invalidates: () => [CloudflareBreakdownTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

export class ReadCloudflareZoneBreakdown extends Query.Service<ReadCloudflareZoneBreakdown>()(
	"maple/ReadCloudflareZoneBreakdown",
	{
		...READ,
		tags: [CloudflareInfraTag, CloudflareBreakdownTag],
		args: {
			...Detail,
			dimension: Schema.Literals(CLOUDFLARE_BREAKDOWN_DIMENSIONS),
			limit: Schema.Number,
		},
		success: ZoneBreakdown,
	},
) {
	static readonly layer = this.toLayer((args) =>
		warehouseRead(
			Effect.map(
				getCloudflareZoneBreakdown({ data: dataOf(args) }),
				(breakdown): ZoneBreakdown => ({
					totals: breakdown.totals,
					coverage: breakdown.coverage,
					coverageStart: breakdown.coverageStart,
					ignoredFilters: breakdown.ignoredFilters,
				}),
			),
		),
	)
}

/** The live lookup's own retry. */
export const CloudflareTopTrafficTag = Query.Tag("infra/cloudflare/top-traffic")

export class RetryCloudflareTopTraffic extends Command.Service<RetryCloudflareTopTraffic>()(
	"infra/cloudflare/RetryTopTraffic",
	{ invalidates: () => [CloudflareTopTrafficTag] },
) {
	static readonly layer = this.toLayer(() => Effect.void)
}

/** Cloudflare's own top hosts or paths matching a term: the long tail the warehouse folds away. */
export class ReadCloudflareTopTraffic extends Query.Service<ReadCloudflareTopTraffic>()(
	"maple/ReadCloudflareTopTraffic",
	{
		...READ,
		tags: [CloudflareInfraTag, CloudflareTopTrafficTag],
		args: {
			orgId: Schema.String,
			zoneName: Schema.String,
			dimension: Schema.Literals(["host", "path"]),
			startTime: Schema.Number,
			endTime: Schema.Number,
			limit: Schema.Number,
			contains: Schema.String,
		},
		success: TopTraffic,
	},
) {
	static readonly layer = this.toLayer((args) =>
		warehouseRead(
			Effect.map(getCloudflareTopTraffic({ data: dataOf(args) }), (traffic): TopTraffic => traffic),
		),
	)
}
