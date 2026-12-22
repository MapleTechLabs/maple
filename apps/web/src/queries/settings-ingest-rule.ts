/**
 * The ingest rule editor's reads: the rule, attribute keys and services for its pickers, recent
 * logs or spans its preview runs the draft over, the saved rule's impact and the draft's 24 hour count.
 */
import { Query } from "effect/ui"
import { IngestRuleId } from "@maple/domain"
import {
	V2IngestRule,
	V2IngestRulePreview,
	V2IngestRulePreviewParams,
	V2IngestRuleStats,
} from "@maple/domain/http/v2"
import { QueryEngineExecuteRequest } from "@maple/domain/query-engine"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { executeQueryEngine } from "@maple/web-data/warehouse/effect-utils"
import { getLogAttributeKeys, getLogsFacets, listLogs } from "@maple/web-data/warehouse/logs"
import {
	getResourceAttributeKeys,
	getSpanAttributeKeys,
	getTracesFacets,
} from "@maple/web-data/warehouse/traces"
import { Array as Arr, Clock, Effect, Schema } from "effect"
import { currentWindow } from "../data/time-range"
import { MapleApiV2Client } from "../platform/api-clients"
import { IngestRulesTag } from "./settings-ingestion"
import { ESTIMATE_DEBOUNCE_MS } from "../pages/settings/ingest-rule/estimate"
import { hourWindow, IMPACT_HOURS, ImpactWindow } from "../pages/settings/ingest-rule/impact"
import { PreviewSignal, Samples, type SpanSample } from "../pages/settings/ingest-rule/preview"

export const SAMPLE_LIMIT = 100

/** Try again on the preview: the samples read again. */
export const IngestRuleSamplesTag = Query.Tag("ingestRuleSamples")
/** Try again on the impact panel. */
export const IngestRuleImpactTag = Query.Tag("ingestRuleImpact")
/** Try again on the 24 hour count. */
export const IngestRuleEstimateTag = Query.Tag("ingestRuleEstimate")

export class ReadIngestRule extends Query.Service<ReadIngestRule>()("maple/ReadIngestRule", {
	args: { id: IngestRuleId },
	success: V2IngestRule,
	error: LoadFailure,
	staleTime: "30 seconds",
	// A save or a switch elsewhere: the form writes every field back, so it must not open on the old rule.
	tags: [IngestRulesTag],
}) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ id }) =>
					Effect.mapError(client.ingestRules.retrieve({ params: { id } }), toLoadFailure),
		),
	)
}

export const KeyScope = Schema.Literals(["span", "log", "resource"])
export type KeyScope = typeof KeyScope.Type

/** Key suggestions for attribute conditions; empty on failure, the input still takes any key. */
export class ReadIngestRuleKeys extends Query.Service<ReadIngestRuleKeys>()("maple/ReadIngestRuleKeys", {
	args: { orgId: Schema.String, scope: KeyScope },
	success: Schema.Array(Schema.String),
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(({ scope }) =>
		(scope === "span"
			? getSpanAttributeKeys({ data: {} })
			: scope === "log"
				? getLogAttributeKeys({ data: {} })
				: getResourceAttributeKeys({ data: {} })
		).pipe(
			Effect.map((response) => Arr.map(response.data, (row) => row.attributeKey)),
			Effect.orElseSucceed((): ReadonlyArray<string> => []),
		),
	)
}

/** The last day's services, from spans and logs: a service that only sends logs has no spans. */
export class ReadIngestRuleServices extends Query.Service<ReadIngestRuleServices>()(
	"maple/ReadIngestRuleServices",
	{ args: { orgId: Schema.String }, success: Schema.Array(Schema.String), staleTime: "5 minutes" },
) {
	static readonly layer = this.toLayer(() =>
		currentWindow({ preset: "24h", snap: true }).pipe(
			Effect.flatMap((window) =>
				Effect.all(
					[
						getTracesFacets({ data: window }).pipe(
							Effect.map((response) => Arr.map(response.data.services, (row) => row.name)),
							Effect.orElseSucceed((): ReadonlyArray<string> => []),
						),
						getLogsFacets({ data: window }).pipe(
							Effect.map((response) => Arr.map(response.data.services, (row) => row.name)),
							Effect.orElseSucceed((): ReadonlyArray<string> => []),
						),
					],
					{ concurrency: "unbounded" },
				),
			),
			Effect.map(([traces, logs]): ReadonlyArray<string> => [...new Set([...traces, ...logs])].sort()),
		),
	)
}

/** A per-span list row; the attribute maps are absent when the engine projects columns. */
const SpanWireRow = Schema.Struct({
	serviceName: Schema.String,
	spanName: Schema.String,
	spanKind: Schema.optionalKey(Schema.String),
	statusCode: Schema.String,
	statusMessage: Schema.optionalKey(Schema.String),
	traceId: Schema.String,
	spanAttributes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
	resourceAttributes: Schema.optionalKey(Schema.Record(Schema.String, Schema.String)),
})
const decodeSpanRows = Schema.decodeUnknownEffect(Schema.Array(SpanWireRow))
const toSpanSample = (row: typeof SpanWireRow.Type): SpanSample => ({
	...row,
	spanKind: row.spanKind ?? "",
	spanAttributes: row.spanAttributes ?? {},
	resourceAttributes: row.resourceAttributes ?? {},
})
const decodeRequest = Schema.decodeUnknownEffect(QueryEngineExecuteRequest)

type Window = { readonly startTime: string; readonly endTime: string }

/** The logs explorer's list: the newest rows of the last hour. */
const recentLogs = (window: Window, service: string) =>
	listLogs({
		data:
			service === "" ? { ...window, limit: SAMPLE_LIMIT } : { ...window, limit: SAMPLE_LIMIT, service },
	}).pipe(
		Effect.map((response): Samples => ({
			_tag: "logs",
			rows: Arr.map(response.data, (row) => ({
				serviceName: row.serviceName,
				body: row.body,
				severityNumber: row.severityNumber,
				severityText: row.severityText,
				traceId: row.traceId ?? "",
				logAttributes: row.logAttributes,
				resourceAttributes: row.resourceAttributes,
			})),
		})),
	)

/** The traces explorer's per-span list without a column projection, so both attribute maps come back. */
const recentSpans = (window: Window, service: string) =>
	decodeRequest({
		...window,
		query: {
			kind: "list",
			source: "traces",
			groupByTrace: false,
			limit: SAMPLE_LIMIT,
			filters:
				service === "" ? { rootSpansOnly: false } : { rootSpansOnly: false, serviceNames: [service] },
		},
	}).pipe(
		Effect.flatMap((request) => executeQueryEngine("ingestRules.previewSpans", request)),
		Effect.flatMap((response) =>
			response.result.kind === "list" ? decodeSpanRows(response.result.data) : Effect.succeed([]),
		),
		Effect.map((rows): Samples => ({ _tag: "traces", rows: Arr.map(rows, toSpanSample) })),
	)

/** The last hour's newest logs or spans, of one service or all (`""`). */
export class ReadIngestRuleSamples extends Query.Service<ReadIngestRuleSamples>()(
	"maple/ReadIngestRuleSamples",
	{
		args: { orgId: Schema.String, signal: PreviewSignal, service: Schema.String },
		success: Samples,
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [IngestRuleSamplesTag],
	},
) {
	static readonly layer = this.toLayer(({ signal, service }) =>
		Effect.gen(function* () {
			const window = yield* currentWindow({ preset: "1h", snap: true })
			return signal === "logs"
				? yield* recentLogs(window, service)
				: yield* recentSpans(window, service)
		}).pipe(Effect.mapError(toLoadFailure)),
	)
}

/** The org's rule stats over the window, ending now; the page picks its rule out of them. */
export class ReadIngestRuleImpact extends Query.Service<ReadIngestRuleImpact>()(
	"maple/ReadIngestRuleImpact",
	{
		args: { orgId: Schema.String, window: ImpactWindow },
		success: V2IngestRuleStats,
		error: LoadFailure,
		staleTime: "1 minute",
		tags: [IngestRuleImpactTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ window }) =>
					Effect.flatMap(Clock.currentTimeMillis, (now) =>
						client.ingestRules.stats({ query: hourWindow(now, IMPACT_HOURS[window]) }),
					).pipe(Effect.mapError(toLoadFailure)),
		),
	)
}

/**
 * The draft's matches over the last 24 hours of stored logs and spans. It waits out the debounce
 * first: an edit changes the payload, which drops this read, so typing a value runs one count.
 */
export class ReadIngestRuleEstimate extends Query.Service<ReadIngestRuleEstimate>()(
	"maple/ReadIngestRuleEstimate",
	{
		args: { orgId: Schema.String, payload: V2IngestRulePreviewParams },
		success: V2IngestRulePreview,
		error: LoadFailure,
		staleTime: "1 minute",
		tags: [IngestRuleEstimateTag],
	},
) {
	static readonly layer = this.toLayer(
		Effect.map(
			MapleApiV2Client,
			(client) =>
				({ payload }) =>
					Effect.sleep(ESTIMATE_DEBOUNCE_MS).pipe(
						Effect.andThen(client.ingestRules.preview({ payload })),
						Effect.mapError(toLoadFailure),
					),
		),
	)
}
