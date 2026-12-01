// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * The infra correlation panel's reads: its window around the record, and each chart's series
 * through `ReadCache` under the key the Foldkit panel built, so a reopened panel reuses them.
 */
import { Query } from "@effect/ui"
import { LoadFailure } from "@maple/views/data/load-failure"
import { Effect, Schema } from "effect"
import { IdleTtl } from "../../data/idle-ttl"
import { TimeWindow } from "../../data/time-range"
import { operationOf, SeriesRequest, seriesReadOf } from "../../page/kit/infra-correlation/command"
import { correlationWindow } from "../../page/kit/infra-correlation/window"
import { SeriesData } from "../../page/kit/series"
import { cachedRead } from "./define"
import { warehouseRead } from "./warehouse"

/** Every correlation read; a panel's Try again would invalidate it. */
export const InfraCorrelationTag = Query.Tag("infra-correlation")

/** 15 minutes either side of the record (covering a span), or the last 30 minutes. */
export class ResolveCorrelationWindow extends Query.Service<ResolveCorrelationWindow>()(
	"maple/ResolveCorrelationWindow",
	{
		args: { anchor: Schema.String, spanDurationMs: Schema.Number, timeZone: Schema.String },
		success: TimeWindow,
		staleTime: "Infinity",
	},
) {
	static readonly layer = this.toLayer(({ anchor, spanDurationMs, timeZone }) =>
		correlationWindow(anchor, spanDurationMs, timeZone),
	)
}

const SeriesArgs = { orgId: Schema.String, request: SeriesRequest }
type SeriesArgs = Schema.Struct.Type<typeof SeriesArgs>

const seriesReadFor = (operation: string) =>
	cachedRead({
		operation,
		idleTtlMs: IdleTtl.infraTimeseries,
		schema: SeriesData,
		orgId: (args: SeriesArgs) => args.orgId,
		input: (args: SeriesArgs) => ({ data: operationOf(args.request).data }),
		load: (args: SeriesArgs) => warehouseRead(seriesReadOf(args.request)),
	})

/** One read per kind, keyed `requestKey(org, "<function>", { data })` as the Foldkit panel keyed it. */
const SERIES_READS = {
	container: seriesReadFor("containerInfraTimeseries"),
	pod: seriesReadFor("podInfraTimeseries"),
	node: seriesReadFor("nodeInfraTimeseries"),
	host: seriesReadFor("hostInfraTimeseries"),
}

export class ReadCorrelationSeries extends Query.Service<ReadCorrelationSeries>()(
	"maple/ReadCorrelationSeries",
	{
		args: SeriesArgs,
		success: SeriesData,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [InfraCorrelationTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			Effect.all({
				container: SERIES_READS.container.fetcher,
				pod: SERIES_READS.pod.fetcher,
				node: SERIES_READS.node.fetcher,
				host: SERIES_READS.host.fetcher,
			}),
			(fetchers) => (args: SeriesArgs) => fetchers[args.request._tag](args),
		),
	)
}
