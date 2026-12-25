import {
	HEATMAP_COLOR_SCALES,
	HEATMAP_SCALE_TYPES,
	STAT_AGGREGATES,
	TimeRangeSchema,
	WIDGET_VISUALIZATIONS,
} from "@maple/domain/http"
import {
	FunnelBreakdownBy,
	FunnelKeyBy,
	FunnelVariant,
	PathsDirection,
	PathsInclude,
	QUERY_COMPARISON_MODES,
} from "@maple/query-model"
import { Schema } from "effect"
import { StepDraft } from "../../../kit/funnel-steps"
import { QueryDraft } from "../../../kit/query-builder/draft"

export { QueryDraft } from "../../../kit/query-builder/draft"

export const FormulaDraft = Schema.Struct({
	id: Schema.String,
	name: Schema.String,
	expression: Schema.String,
	legend: Schema.String,
	hidden: Schema.Boolean,
})
export type FormulaDraft = typeof FormulaDraft.Type

export const LegendPosition = Schema.Literals(["bottom", "right", "hidden"])
export type LegendPosition = typeof LegendPosition.Type

export const PointsMode = Schema.Literals(["auto", "always", "never"])
export type PointsMode = typeof PointsMode.Type

/** `value` is the text as typed: "0." and "-" are on the way to a number. */
export const Threshold = Schema.Struct({ value: Schema.String, color: Schema.String })

/** Copied from a widget's decoded display columns, where an unset key may be undefined. */
export const ListColumn = Schema.Struct({
	field: Schema.String,
	header: Schema.String,
	unit: Schema.optional(Schema.String),
	align: Schema.optional(Schema.Literals(["left", "center", "right"])),
})
export type ListColumn = typeof ListColumn.Type

export const ListDataSource = Schema.Literals(["traces", "logs", "product_events"])
export type ListDataSource = typeof ListDataSource.Type

export const FunnelAddOns = Schema.Struct({
	keyBy: Schema.Boolean,
	window: Schema.Boolean,
	breakdown: Schema.Boolean,
})

export const FunnelDraft = Schema.Struct({
	source: Schema.Literals(["product_events", "query_set"]),
	steps: Schema.Array(StepDraft),
	keyBy: FunnelKeyBy,
	windowSeconds: Schema.Number,
	breakdownBy: Schema.optionalKey(FunnelBreakdownBy),
	filterClause: Schema.String,
	/** `null`: Auto. */
	showStepPercent: Schema.NullOr(Schema.Boolean),
	variant: FunnelVariant,
	addOns: FunnelAddOns,
})
export type FunnelDraft = typeof FunnelDraft.Type

export const PathsAddOns = Schema.Struct({
	keyBy: Schema.Boolean,
	window: Schema.Boolean,
	include: Schema.Boolean,
	exclude: Schema.Boolean,
})

export const PathsDraft = Schema.Struct({
	anchor: StepDraft,
	direction: PathsDirection,
	depth: Schema.Number,
	branches: Schema.Number,
	keyBy: FunnelKeyBy,
	windowSeconds: Schema.Number,
	include: PathsInclude,
	excludeText: Schema.String,
	filterClause: Schema.String,
	addOns: PathsAddOns,
})
export type PathsDraft = typeof PathsDraft.Type

export const EditorState = Schema.Struct({
	visualization: Schema.Literals(WIDGET_VISUALIZATIONS),
	title: Schema.String,
	description: Schema.String,
	/** The widget's own range, or `null` to follow the dashboard's. */
	timeRange: Schema.NullOr(TimeRangeSchema),
	chartId: Schema.String,
	stacked: Schema.Boolean,
	curveType: Schema.Literals(["linear", "monotone"]),
	queries: Schema.Array(QueryDraft),
	/** Letters formulas named when their query went; a new query skips one still named. */
	removedLetters: Schema.Array(Schema.String),
	/** A fixed-endpoint widget whose stand-in queries are untouched: Apply and the preview keep its source. */
	keepsStoredSource: Schema.Boolean,
	/** A fixed endpoint no builder query computes: its query is read-only and Apply always keeps its source. */
	queryFixed: Schema.Boolean,
	formulas: Schema.Array(FormulaDraft),
	comparisonMode: Schema.Literals(QUERY_COMPARISON_MODES),
	includePercentChange: Schema.Boolean,
	unit: Schema.String,
	legendPosition: LegendPosition,
	seriesStatsEnabled: Schema.Boolean,
	/** Exemplar dots over the line, kept only while the query fits them (`exemplarQueryOf`). */
	exemplarsEnabled: Schema.Boolean,
	pointsMode: PointsMode,
	thresholds: Schema.Array(Threshold),
	statAggregate: Schema.Literals(STAT_AGGREGATES),
	/** The series a stat or gauge reduces; empty is the first visible series. */
	statValueField: Schema.String,
	sparklineEnabled: Schema.Boolean,
	gaugeMin: Schema.String,
	gaugeMax: Schema.String,
	tableLimit: Schema.String,
	/** `null`: never chosen, so Apply leaves `display.heatmap.colorScale` absent. */
	heatmapColorScale: Schema.NullOr(Schema.Literals(HEATMAP_COLOR_SCALES)),
	heatmapScaleType: Schema.Literals(HEATMAP_SCALE_TYPES),
	/** A note's body; static, it never reaches the warehouse. */
	markdownContent: Schema.String,
	listDataSource: ListDataSource,
	listWhereClause: Schema.String,
	listLimit: Schema.String,
	listColumns: Schema.Array(ListColumn),
	listRootOnly: Schema.Boolean,
	funnel: FunnelDraft,
	paths: PathsDraft,
})
export type EditorState = typeof EditorState.Type

/** Absent `chartPresentation.showPoints` is Auto. */
export const pointsModeFromShowPoints = (showPoints: boolean | undefined): PointsMode =>
	showPoints === undefined ? "auto" : showPoints ? "always" : "never"
export const showPointsFromPointsMode = (mode: PointsMode): boolean | undefined =>
	mode === "auto" ? undefined : mode === "always"
