// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The alert rule editor's reads: the chains a tier can start, the where editor's lookups, metrics. */
import { DashboardDocument } from "@maple/domain/http"
import { V2EscalationChain } from "@maple/domain/http/v2"
import { QUERY_BUILDER_METRIC_TYPES } from "@maple/query-model"
import { Query } from "@effect/ui"
import { LoadFailure, toLoadFailure } from "@maple/views/data/load-failure"
import { Array as Arr, Effect, Option, Record as Rec, Schema, Stream } from "effect"
import { collectionLoadFailed } from "../../page/kit/collection-load"
import { documentStream } from "../../data/collections/document-stream"
import { TimeWindow } from "../../data/time-range"
import { listEscalationChains } from "../../page/alerts/shared/escalation-chains"
import { AUTOCOMPLETE_LOOKUPS, autocompleteLookup, LookupNames } from "../../page/kit/autocomplete-lookups"
import {
	listMetricOptions,
	MetricPageSchema,
	readMetricKeys,
} from "../../page/kit/query-builder/metric-options"
import { MetricKeysSchema } from "../../page/kit/query-builder/metrics-body"
import { EscalationChainsTag } from "./escalation"
import { warehouseRead } from "./warehouse"

/** The org's escalation chains a tier can start. */
export class ListEscalationChains extends Query.Service<ListEscalationChains>()(
	"maple/ListEscalationChains",
	{
		args: { orgId: Schema.String },
		success: Schema.Array(V2EscalationChain),
		error: LoadFailure,
		staleTime: "30 seconds",
		tags: [EscalationChainsTag],
	},
) {
	static readonly layer = this.toLayer(() => Effect.mapError(listEscalationChains, toLoadFailure))
}

/** Every lookup the where editor and the scope pickers suggest from, by name; a failed one is empty. */
export const AutocompleteSlots = Schema.Record(Schema.String, LookupNames)
export type AutocompleteSlots = typeof AutocompleteSlots.Type

/** The provider's lookups over the editor's 24 hours, read together once the window is known. */
export class ReadAutocompleteLookups extends Query.Service<ReadAutocompleteLookups>()(
	"maple/ReadAutocompleteLookups",
	{
		args: { orgId: Schema.String, window: TimeWindow },
		success: AutocompleteSlots,
		error: LoadFailure,
		staleTime: "5 minutes",
	},
) {
	static readonly layer = this.toLayer(({ window }) =>
		Effect.map(
			Effect.forEach(
				AUTOCOMPLETE_LOOKUPS,
				(lookup) =>
					warehouseRead(autocompleteLookup(lookup, window)).pipe(
						Effect.map((names): readonly [string, LookupNames] => [lookup, names]),
						Effect.orElseSucceed((): readonly [string, LookupNames] => [lookup, {}]),
					),
				{ concurrency: "unbounded" },
			),
			(entries): AutocompleteSlots => Rec.fromEntries(entries),
		),
	)
}

/** One page of the org's metrics for the picker's search. */
export class ListMetricOptions extends Query.Service<ListMetricOptions>()("maple/ListMetricOptions", {
	args: { orgId: Schema.String, search: Schema.String },
	success: MetricPageSchema,
	error: LoadFailure,
	staleTime: "1 minute",
}) {
	static readonly layer = this.toLayer(({ search }) => warehouseRead(listMetricOptions(search)))
}

/** The picked metric's own keys, offered as group-bys and where keys. */
export class ReadMetricKeys extends Query.Service<ReadMetricKeys>()("maple/ReadMetricKeys", {
	args: {
		orgId: Schema.String,
		metricName: Schema.String,
		metricType: Schema.Literals(QUERY_BUILDER_METRIC_TYPES),
	},
	success: MetricKeysSchema,
	error: LoadFailure,
	staleTime: "5 minutes",
}) {
	static readonly layer = this.toLayer(({ metricName, metricType }) =>
		warehouseRead(readMetricKeys({ metricName, metricType })),
	)
}

/** The widget's dashboard as it syncs (`null`: the org has no such board), or `Failed` past the timeout. */
export const SourceDashboardAnswer = Schema.Union([
	Schema.TaggedStruct("Found", { document: Schema.NullOr(DashboardDocument) }),
	Schema.TaggedStruct("Failed", {}),
])
export type SourceDashboardAnswer = typeof SourceDashboardAnswer.Type

type Found = Extract<SourceDashboardAnswer, { readonly _tag: "Found" }>
const FAILED: SourceDashboardAnswer = { _tag: "Failed" }

/** A widget link without its snapshot: the board it names, for the id lookup. */
export class SourceDashboard extends Query.StreamService<SourceDashboard>()("maple/SourceDashboard", {
	args: { orgId: Schema.String, dashboardId: Schema.String },
	success: SourceDashboardAnswer,
}) {
	static readonly layer = this.toLayer(({ orgId, dashboardId }) =>
		Stream.merge(
			documentStream(orgId, dashboardId, (document): SourceDashboardAnswer => ({
				_tag: "Found",
				document: Option.getOrNull(document),
			})),
			collectionLoadFailed(`dashboards:${orgId}`, () => FAILED),
		).pipe(
			Stream.mapAccum(
				() => false,
				(hasFound, item): readonly [boolean, ReadonlyArray<SourceDashboardAnswer>] =>
					item._tag === "Found" ? [true, [item]] : hasFound ? [true, []] : [false, [item]],
			),
		),
	)
}

/** The answered board, as the prefill reads the dashboards list. */
export const dashboardsOf = (answer: Found): ReadonlyArray<DashboardDocument> =>
	answer.document === null ? [] : [answer.document]

/** One field of a lookup's answer, or none. */
export const slotField = (slots: AutocompleteSlots | null, lookup: string, field: string): Array<string> =>
	Arr.fromIterable(slots?.[lookup]?.[field] ?? [])
