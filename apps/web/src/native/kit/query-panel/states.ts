/** The query panel's states, as drafts and panel state both panel versions are drawn from. */
import { createQueryDraft, resetQueryForDataSource } from "@maple/query-engine/query-builder"
import type { QueryDraft } from "../../../page/kit/query-builder/draft"
import type { MetricOption } from "../../../page/kit/query-builder/metric-options"
import type { MetricKeys } from "../../../page/kit/query-builder/metrics-body"
import type { WhereClauseAutocompleteValues } from "../../../page/kit/query-builder/where-clause-autocomplete"

export type PanelState = Readonly<{
	query: QueryDraft
	index?: number | undefined
	canRemove?: boolean | undefined
	hasHeaderActions?: boolean | undefined
	hasVisibilityToggle?: boolean | undefined
	isCollapsed?: boolean | undefined
	/** The text editor was chosen. */
	isTextMode?: boolean | undefined
	/** "Add condition" was pressed: an empty row follows the parsed ones. */
	hasNewRow?: boolean | undefined
	intervalPlaceholder?: string | undefined
	metricOptions?: ReadonlyArray<MetricOption> | undefined
	metricSearch?: string | undefined
	breakdownKeys?: MetricKeys | undefined
	values?: WhereClauseAutocompleteValues | undefined
}>

type CommonEdits = Partial<
	Pick<
		QueryDraft,
		| "hidden"
		| "whereClause"
		| "aggregation"
		| "addOns"
		| "groupBy"
		| "having"
		| "orderBy"
		| "limit"
		| "legend"
	>
>

const draft = (dataSource: QueryDraft["dataSource"], edits: CommonEdits = {}): QueryDraft => {
	const base = resetQueryForDataSource({ ...createQueryDraft(0), id: "q1", name: "A" }, dataSource)
	return { ...base, ...edits }
}

const metrics = (edits: Partial<Extract<QueryDraft, { dataSource: "metrics" }>> = {}): QueryDraft => {
	const base = draft("metrics")
	return base.dataSource === "metrics" ? { ...base, ...edits } : base
}

const ALL_ADD_ONS = { groupBy: true, having: true, orderBy: true, limit: true, legend: true }

const TRACE_VALUES: WhereClauseAutocompleteValues = {
	services: ["checkout", "payments"],
	spanNames: ["GET /cart"],
	environments: ["production"],
}

const METRIC_OPTIONS: ReadonlyArray<MetricOption> = [
	{
		value: "http.server.duration::histogram",
		label: "http.server.duration (histogram)",
		isMonotonic: false,
	},
	{ value: "queue.depth::gauge", label: "queue.depth (gauge)", isMonotonic: false },
]

export const PANEL_STATES: ReadonlyArray<readonly [string, PanelState]> = [
	[
		"traces-empty",
		{ query: draft("traces"), hasHeaderActions: true, hasVisibilityToggle: true, canRemove: true },
	],
	[
		"traces-collapsed",
		{ query: draft("traces"), isCollapsed: true, hasHeaderActions: true, canRemove: true },
	],
	[
		"traces-hidden-only",
		{
			query: draft("traces", { hidden: true }),
			hasHeaderActions: true,
			hasVisibilityToggle: true,
			canRemove: false,
		},
	],
	[
		"traces-rows",
		{
			query: draft("traces", { whereClause: 'service.name = "checkout" AND span.name = "GET /cart"' }),
			values: TRACE_VALUES,
		},
	],
	[
		"traces-any-of",
		{ query: draft("traces", { whereClause: 'attr.http.route IN ("/a", "/b")' }), values: TRACE_VALUES },
	],
	["traces-exists", { query: draft("traces", { whereClause: "attr.user.id EXISTS" }) }],
	[
		"traces-new-row",
		{
			query: draft("traces", { whereClause: 'service.name = "checkout"' }),
			values: TRACE_VALUES,
			hasNewRow: true,
		},
	],
	[
		"traces-text",
		{ query: draft("traces", { whereClause: 'service.name = "checkout"' }), isTextMode: true },
	],
	[
		"traces-unshowable",
		{ query: draft("traces", { whereClause: 'service.name = "a" OR span.name = "b"' }) },
	],
	["traces-root", { query: draft("traces", { whereClause: "root_only = true" }) }],
	[
		"logs-add-ons",
		{
			query: draft("logs", {
				addOns: ALL_ADD_ONS,
				groupBy: ["service.name"],
				having: "count > 1",
				orderBy: "value",
				limit: "5",
				legend: "Errors",
			}),
			intervalPlaceholder: "Auto (2m)",
		},
	],
	["logs-text-empty", { query: draft("logs"), isTextMode: true }],
	["metrics-empty", { query: metrics(), metricOptions: METRIC_OPTIONS }],
	["metrics-searching", { query: metrics(), metricOptions: [], metricSearch: "zzz" }],
	[
		"metrics-gauge",
		{
			query: metrics({
				metricName: "queue.depth",
				metricType: "gauge",
				aggregation: "avg",
				addOns: { ...draft("metrics").addOns, groupBy: true },
				groupBy: ["service.name", "attr.queue"],
			}),
			metricOptions: METRIC_OPTIONS,
			breakdownKeys: { attributes: ["queue"], resources: ["host.name"] },
		},
	],
	[
		"metrics-histogram",
		{
			query: metrics({
				metricName: "http.server.duration",
				metricType: "histogram",
				aggregation: "p95",
			}),
			metricOptions: [],
			breakdownKeys: { attributes: [], resources: [] },
		},
	],
	[
		"product-events-group-by",
		{
			query: draft("product_events", {
				addOns: { ...draft("product_events").addOns, groupBy: true },
				groupBy: ["person.plan"],
			}),
			values: { propertyKeys: ["person.plan", "person.country"] },
		},
	],
]
