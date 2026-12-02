// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The editor's edits: each writes the editing state; the preview re-plans from it on the next render. */
import { HEATMAP_COLOR_SCALES, isPanelType, STAT_AGGREGATES } from "@maple/domain/http"
import { QUERY_BUILDER_DATA_SOURCES } from "@maple/query-model"
import { Array as Arr, Option } from "effect"
import { AsyncResult } from "effect/reactivity"
import {
	addFormula,
	addQuery,
	cloneQuery,
	removeFormula,
	removeQuery,
	setAggregation,
	setDataSource,
	setPanelType,
	updateQuery,
	withInferredUnit,
} from "../../../../page/dashboards/widget/edits"
import type { EditorState } from "../../../../page/dashboards/widget/editor-state"
import { trackStoredSource, validationErrorOf } from "../../../../page/dashboards/widget/lowering"
import { reseedForType } from "../../../../page/dashboards/widget/raw-sql"
import { applyProductEdit } from "../../../../page/dashboards/widget/product-apply"
import type { ProductEdit } from "../../../../page/dashboards/widget/product-edit"
import {
	BREAKDOWN_ATTRIBUTE,
	BREAKDOWN_SELECT_ID,
	breakdownPicked,
	productSelectEdit,
} from "../../../../page/dashboards/widget/product-selects"
import { applyQueryChange, type QueryChange } from "../../../../page/kit/query-builder/change"
import { pickedMetric } from "../../../../page/kit/query-builder/metric-options"
import type { TimeSearchPatch } from "../../../kit/TimeRangePicker"
import { isPromqlSource, isSqlSource, timeRangeOfPatch } from "./data"
import { runSourcePreview } from "./update-source"
import { GenerateEditorId } from "./messages"
import type { $ } from "./update"

export const DEFAULT_THRESHOLD_COLOR = "#ef4444"

/** An edit to the editing state; a type switch releases the stored route, an edit undone restores it. */
export const editState = ($: $, edit: (state: EditorState) => EditorState) =>
	$.model.state === null
		? $.model
		: $.evolve({ state: trackStoredSource($.model.initial, edit($.model.state)) })

/** A rail select's value written into the state, by which select it is. */
export const applySelectValue = (state: EditorState, id: string, value: string): EditorState => {
	switch (id) {
		case "unit":
			return { ...state, unit: value === "duration" ? "duration_ms" : value }
		case "comparison":
			return { ...state, comparisonMode: value === "previous_period" ? "previous_period" : "none" }
		case "stat-aggregate":
			return {
				...state,
				statAggregate: Option.getOrElse(
					Arr.findFirst(STAT_AGGREGATES, (aggregate) => aggregate === value),
					() => state.statAggregate,
				),
			}
		case "stat-value-field":
			return { ...state, statValueField: value }
		// The step editor's source: any other brings the query set back, retargeted to it.
		case "funnel-source": {
			const first = state.queries[0]
			const found = Arr.findFirst(QUERY_BUILDER_DATA_SOURCES, (candidate) => candidate === value)
			if (first === undefined || Option.isNone(found) || found.value === "product_events") return state
			return setDataSource(
				{ ...state, funnel: { ...state.funnel, source: "query_set" } },
				first.id,
				found.value,
			)
		}
		case "heatmap-colors":
			return {
				...state,
				heatmapColorScale: Option.getOrElse(
					Arr.findFirst(HEATMAP_COLOR_SCALES, (scale) => scale === value),
					() => state.heatmapColorScale,
				),
			}
		default:
			return Option.match(productSelectEdit(id, value), {
				onNone: () => state,
				onSome: (edit) => applyProductEdit(state, edit),
			})
	}
}

/** A query panel's change; source and aggregation also move the inferred unit. */
const applyQueryEdit = (state: EditorState, queryId: string, change: QueryChange): EditorState =>
	change._tag === "SetSource"
		? setDataSource(state, queryId, change.source)
		: change._tag === "SetAggregation"
			? setAggregation(state, queryId, change.aggregation)
			: change._tag === "SetMetric"
				? withInferredUnit(updateQuery(state, queryId, (query) => applyQueryChange(query, change)))
				: updateQuery(state, queryId, (query) => applyQueryChange(query, change))

const metricOptionsOf = ($: $) =>
	AsyncResult.isSuccess($.queries.metricOptions) ? $.queries.metricOptions.value.options : []

const parsedNumber = (value: string): number => (Number.isFinite(Number(value)) ? Number(value) : 0)

export const editUpdate = {
	PickedPreviewRange: ($: $, { patch }: { readonly patch: TimeSearchPatch }) => {
		const timeRange = timeRangeOfPatch(patch)
		return timeRange === null ? $.model : $.evolve({ timeRange })
	},
	PickedWidgetRange: ($: $, { patch }: { readonly patch: TimeSearchPatch }) => {
		const timeRange = timeRangeOfPatch(patch)
		return timeRange === null ? $.model : editState($, (state) => ({ ...state, timeRange }))
	},
	ChangedSourceMode: ($: $, { mode }: { readonly mode: string }) =>
		$.evolve({ sourceMode: mode === "rawSql" ? "rawSql" : mode === "promql" ? "promql" : "builder" }),
	// The breakdown picker holds "Attribute…" locally; only a typed key becomes a breakdown.
	PickedSelect: ($: $, { id, value }: { readonly id: string; readonly value: string }) =>
		id === BREAKDOWN_SELECT_ID
			? $.model.state === null
				? $.model
				: $.evolve({
						breakdownAttribute: {
							...$.model.breakdownAttribute,
							isActive: value === BREAKDOWN_ATTRIBUTE,
						},
						state: trackStoredSource(
							$.model.initial,
							breakdownPicked($.model.state, value, $.model.breakdownAttribute.key),
						),
					})
			: editState($, (state) => applySelectValue(state, id, value)),
	ChangedQuery: ($: $, { queryId, change }: { readonly queryId: string; readonly change: QueryChange }) =>
		editState($, (state) => applyQueryEdit(state, queryId, change)),
	PickedMetric: ($: $, { queryId, value }: { readonly queryId: string; readonly value: string }) => {
		const change = pickedMetric(value, metricOptionsOf($))
		return change === null ? $.model : editState($, (state) => applyQueryEdit(state, queryId, change))
	},
	ChangedMetricSearch: ($: $, { search }: { readonly search: string }) =>
		$.evolve({ metricSearch: search }),
	ClickedCloneQuery: ($: $, { queryId }: { readonly queryId: string }) =>
		$.run(GenerateEditorId.make({ purpose: "cloneQuery", source: queryId })),
	ClickedRemoveQuery: ($: $, { queryId }: { readonly queryId: string }) =>
		editState($, (state) => removeQuery(state, queryId)),
	ClickedAddQuery: ($: $) => $.run(GenerateEditorId.make({ purpose: "addQuery", source: "" })),
	ClickedAddFormula: ($: $) => $.run(GenerateEditorId.make({ purpose: "addFormula", source: "" })),
	GeneratedId: (
		$: $,
		{ purpose, source, id }: { readonly purpose: string; readonly source: string; readonly id: string },
	) =>
		editState($, (state) =>
			purpose === "addQuery"
				? addQuery(state, id)
				: purpose === "cloneQuery"
					? cloneQuery(state, source, id)
					: addFormula(state, id),
		),
	ToggledFormulaVisible: ($: $, { formulaId }: { readonly formulaId: string }) =>
		editState($, (state) => ({
			...state,
			formulas: Arr.map(state.formulas, (formula) =>
				formula.id === formulaId ? { ...formula, hidden: !formula.hidden } : formula,
			),
		})),
	ChangedFormulaText: (
		$: $,
		{
			formulaId,
			field,
			value,
		}: { readonly formulaId: string; readonly field: "expression" | "legend"; readonly value: string },
	) =>
		editState($, (state) => ({
			...state,
			formulas: Arr.map(state.formulas, (formula) =>
				formula.id === formulaId ? { ...formula, [field]: value } : formula,
			),
		})),
	ClickedRemoveFormula: ($: $, { formulaId }: { readonly formulaId: string }) =>
		editState($, (state) => removeFormula(state, formulaId)),
	// Run preview stages the editing state, unless the query set is invalid.
	ClickedRunPreview: ($: $) =>
		isPromqlSource($.model)
			? runSourcePreview($, "promql")
			: isSqlSource($.model)
				? runSourcePreview($, "rawSql")
				: $.model.state === null || validationErrorOf($.model.state) !== null
					? $.model
					: $.evolve({ staged: $.model.state }),
	// The where editor's lookups start once the query editor takes focus.
	FocusedQueryEditor: ($: $) =>
		$.model.isAutocompleteActive ? $.model : $.evolve({ isAutocompleteActive: true }),
	ChangedTitle: ($: $, { value }: { readonly value: string }) =>
		editState($, (state) => ({ ...state, title: value })),
	ChangedMarkdown: ($: $, { value }: { readonly value: string }) =>
		editState($, (state) => ({ ...state, markdownContent: value })),
	ChangedDescription: ($: $, { value }: { readonly value: string }) =>
		editState($, (state) => ({ ...state, description: value })),
	// Custom starts from the board's range, so a relative preset keeps moving.
	ChangedTimeRangeMode: ($: $, { mode }: { readonly mode: "dashboard" | "custom" }) =>
		editState($, (state): EditorState =>
			mode === "dashboard"
				? { ...state, timeRange: null }
				: state.timeRange !== null
					? state
					: { ...state, timeRange: $.model.timeRange ?? { type: "relative", value: "1h" } },
		),
	ClickedPanelType: ($: $, { panel }: { readonly panel: string }) => {
		const model = $.model
		if (!isPanelType(panel) || model.state === null) return model
		const next = setPanelType(model.state, panel)
		return $.evolve({
			rawSql: model.rawSql === null ? null : reseedForType(model.rawSql, model.state, next),
			state: trackStoredSource(model.initial, next),
		})
	},
	ChangedStacked: ($: $, { isStacked }: { readonly isStacked: boolean }) =>
		editState($, (state) => ({ ...state, stacked: isStacked })),
	ChangedCurve: ($: $, { curveType }: { readonly curveType: "linear" | "monotone" }) =>
		editState($, (state) => ({ ...state, curveType })),
	ChangedPoints: ($: $, { pointsMode }: { readonly pointsMode: EditorState["pointsMode"] }) =>
		editState($, (state) => ({ ...state, pointsMode })),
	ChangedLegend: ($: $, { legendPosition }: { readonly legendPosition: EditorState["legendPosition"] }) =>
		editState($, (state) => ({ ...state, legendPosition })),
	// Stats live inside the legend: enabling them with the legend hidden turns it on.
	ToggledSeriesStats: ($: $) =>
		editState($, (state) =>
			!state.seriesStatsEnabled && state.legendPosition === "hidden"
				? { ...state, seriesStatsEnabled: true, legendPosition: "bottom" }
				: { ...state, seriesStatsEnabled: !state.seriesStatsEnabled },
		),
	ClickedAddThreshold: ($: $) =>
		editState($, (state) => ({
			...state,
			thresholds: [...state.thresholds, { value: 0, color: DEFAULT_THRESHOLD_COLOR }],
		})),
	ChangedThresholdValue: ($: $, { index, value }: { readonly index: number; readonly value: string }) =>
		editState($, (state) => ({
			...state,
			thresholds: Arr.map(state.thresholds, (threshold, i) =>
				i === index ? { ...threshold, value: parsedNumber(value) } : threshold,
			),
		})),
	ChangedThresholdColor: ($: $, { index, color }: { readonly index: number; readonly color: string }) =>
		editState($, (state) => ({
			...state,
			thresholds: Arr.map(state.thresholds, (threshold, i) =>
				i === index ? { ...threshold, color } : threshold,
			),
		})),
	ClickedRemoveThreshold: ($: $, { index }: { readonly index: number }) =>
		editState($, (state) => ({
			...state,
			thresholds: Arr.filter(state.thresholds, (_, i) => i !== index),
		})),
	ChangedUnit: ($: $, { unit }: { readonly unit: string }) => editState($, (state) => ({ ...state, unit })),
	ToggledSparkline: ($: $) =>
		editState($, (state) => ({ ...state, sparklineEnabled: !state.sparklineEnabled })),
	ChangedGaugeBound: ($: $, { bound, value }: { readonly bound: "min" | "max"; readonly value: string }) =>
		editState($, (state) =>
			bound === "min" ? { ...state, gaugeMin: value } : { ...state, gaugeMax: value },
		),
	ChangedTableLimit: ($: $, { value }: { readonly value: string }) =>
		editState($, (state) => ({ ...state, tableLimit: value })),
	ChangedStatValueField: ($: $, { value }: { readonly value: string }) =>
		editState($, (state) => ({ ...state, statValueField: value })),
	ChangedHeatmapScaleType: ($: $, { scaleType }: { readonly scaleType: EditorState["heatmapScaleType"] }) =>
		editState($, (state) => ({ ...state, heatmapScaleType: scaleType })),
	FocusedListField: ($: $, { index }: { readonly index: number }) => $.evolve({ listFieldFocus: index }),
	BlurredListField: ($: $) => $.evolve({ listFieldFocus: null }),
	ToggledProductPanel: ($: $) => $.evolve({ isProductPanelCollapsed: !$.model.isProductPanelCollapsed }),
	ChangedBreakdownAttribute: ($: $, { value }: { readonly value: string }) => {
		const next = $.evolve({ breakdownAttribute: { isActive: true, key: value } })
		return $.model.state === null
			? next
			: next.evolve({
					state: trackStoredSource(
						$.model.initial,
						breakdownPicked($.model.state, BREAKDOWN_ATTRIBUTE, value),
					),
				})
	},
	ChangedProduct: ($: $, { edit }: { readonly edit: ProductEdit }) =>
		editState($, (state) => applyProductEdit(state, edit)),
	ToggledPercentChange: ($: $) =>
		editState($, (state) => ({ ...state, includePercentChange: !state.includePercentChange })),
}
