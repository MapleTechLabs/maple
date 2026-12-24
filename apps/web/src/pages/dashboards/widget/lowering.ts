import { type DashboardDocument, type PanelType, STAT_AGGREGATES, WIDGET_TYPES } from "@maple/domain/http"
import {
	BREAKDOWN_TAIL_LIMIT,
	buildTimeseriesQuerySpec,
	createQueryDraft,
	resetQueryForDataSource,
} from "@maple/query-client/query-builder"
import {
	dataSourceEndpoint,
	dataSourceQuerySet,
	dataSourcePromql,
	dataSourceRawSql,
	dataSourceRouteParams,
	dataSourceTransform,
	makeProductEventsFunnelDataSource,
	makeProductEventsPathsDataSource,
	makeQueryDataSource,
	makeStaticDataSource,
} from "@maple/widgets/dashboard"
import { chartCategoryOf, fromPanelType, toPanelType } from "../model/kit/chart-registry"
import { defaultGaugeMax } from "../kit/gauge"
import { exemplarQueryOf } from "../kit/tile-overlays"
import {
	deriveDefaultWidgetTitle,
	formulaLetters,
	hasActiveGroupBy,
	hiddenSeriesBaseNames,
	inferDefaultUnitForQueries,
	inferDisplayUnitForQuery,
	isVisibleQuery,
	legacyQueryDraft,
	loadQueryDrafts,
	type MetricUnits,
	toSeriesFieldOptions,
} from "./drafts"
import {
	type EditorState,
	type LegendPosition,
	pointsModeFromShowPoints,
	showPointsFromPointsMode,
} from "./editor-state"
import { type RouteStandIn, routeStandInOf } from "./route-equivalents"
import { listDataSourceOf, listDisplayOf, listInitialState, parsePositiveNumber } from "./lowering-list"
import {
	defaultFunnelDraft,
	defaultPathsDraft,
	funnelDefinitionOf,
	funnelInitialState,
	funnelValidationError,
	pathsDefinitionOf,
	pathsInitialState,
	pathsValidationError,
} from "./lowering-product"
import { Number as Num, Array as Arr, Option, Record as Rec, Schema, String as Str } from "effect"

export type Widget = DashboardDocument["widgets"][number]
type Display = Widget["display"]
type DataSource = Widget["dataSource"]

const panelOf = (state: Pick<EditorState, "visualization" | "chartId">): PanelType =>
	toPanelType(state.visualization, state.chartId)

export const isNote = (state: Pick<EditorState, "visualization" | "chartId">): boolean =>
	panelOf(state) === "markdown"

/** Fetched from its step definition, not its query set. */
export const isProductEventsFunnel = (state: Pick<EditorState, "visualization" | "funnel">): boolean =>
	state.visualization === "funnel" && state.funnel.source === "product_events"

const legendOf = (legend: string | undefined): LegendPosition =>
	legend === "hidden" ? "hidden" : legend === "right" ? "right" : legend === "visible" ? "bottom" : "hidden"

const toStatAggregate = (value: unknown): EditorState["statAggregate"] =>
	Option.getOrElse(
		Arr.findFirst(STAT_AGGREGATES, (candidate) => candidate === value),
		() => "first",
	)

/** The table's row limit input caps at this many rows. */
export const ROW_LIMIT_MAX = 1000
/** The most groups one breakdown query returns. */
export const GROUP_LIMIT_MAX = 100

export const parseRowLimit = (raw: string): number | undefined => {
	const parsed = parsePositiveNumber(raw)
	return Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(parsed), (parsed) => Num.ReducerMin.combine(parsed, ROW_LIMIT_MAX)),
	)
}

const parseFiniteNumber = (raw: string): number | undefined => {
	const trimmed = Str.trim(raw)
	if (trimmed === "") return undefined
	const parsed = Number(trimmed)
	return Number.isFinite(parsed) ? parsed : undefined
}

/** A route widget's endpoint, params and the field its stat reduces. */
const routeOf = (widget: Widget) => {
	const reduce = dataSourceTransform(widget.dataSource)?.reduceToValue
	return {
		endpoint: dataSourceEndpoint(widget.dataSource),
		params: dataSourceRouteParams(widget.dataSource) ?? {},
		reduce:
			typeof reduce?.field === "string"
				? { field: reduce.field, aggregate: toStatAggregate(reduce.aggregate) }
				: null,
	}
}

/** A builder equivalent reduces its series its own way (a summary row's `first` is a bucket `sum`). */
const statAggregateOf = (standIn: RouteStandIn | null, stored: unknown): EditorState["statAggregate"] =>
	standIn?.kind === "builder" && standIn.statAggregate !== null
		? standIn.statAggregate
		: toStatAggregate(stored)

/** Normalizes the (visualization, chartId) pair through the panel type. */
export const toInitialState = (widget: Widget): EditorState => {
	const querySet = dataSourceQuerySet(widget.dataSource)
	const transform = dataSourceTransform(widget.dataSource)
	const panel = toPanelType(widget.visualization, widget.display.chartId)
	const normalized = fromPanelType(panel, widget.display.chartId)
	const comparison = querySet?.comparison ?? {}
	const loaded = querySet === null ? null : loadQueryDrafts(querySet)
	const presentation = widget.display.chartPresentation
	const isScalar = panel === "stat" || panel === "gauge"
	const gauge = panel === "gauge" ? widget.display.gauge : undefined
	const funnel = panel === "funnel" ? funnelInitialState(widget) : defaultFunnelDraft()
	const isProductFunnel = panel === "funnel" && funnel.source === "product_events"
	// A fixed-endpoint widget reads its route params as a stand-in query A.
	const isStandIn =
		panel !== "list" &&
		panel !== "markdown" &&
		panel !== "paths" &&
		!isProductFunnel &&
		(loaded === null || loaded.queries.length === 0)
	// A SQL widget is not a preset: it switches to the builder like any other query.
	// A Raw SQL or PromQL widget opens the Builder on a fresh query, not a locked stand-in.
	const isSql = dataSourceRawSql(widget.dataSource) !== null || dataSourcePromql(widget.dataSource) !== null
	const routeStandIn = isStandIn && querySet === null && !isSql ? routeStandInOf(routeOf(widget)) : null
	const standInQuery =
		routeStandIn?.kind === "builder"
			? routeStandIn.query
			: legacyQueryDraft(dataSourceRouteParams(widget.dataSource) ?? {})
	// A list's draft query only satisfies the state shape; a product-event funnel's placeholder reads product events.
	const queries =
		panel === "list"
			? [createQueryDraft(0)]
			: loaded !== null && loaded.queries.length > 0
				? loaded.queries
				: isProductFunnel
					? [resetQueryForDataSource(createQueryDraft(0), "product_events")]
					: [standInQuery]
	const formulas = panel === "list" ? [] : (loaded?.formulas ?? [])
	const letters = Arr.map(queries, (query) => Str.toUpperCase(query.name))
	return {
		visualization: normalized.visualization,
		title: widget.display.title ?? "",
		description: widget.display.description ?? "",
		timeRange: widget.timeRange ?? null,
		chartId: normalized.chartId ?? "query-builder-line",
		stacked: widget.display.stacked ?? false,
		curveType: widget.display.curveType ?? "linear",
		queries,
		// A stored formula naming no query lost it before this edit.
		removedLetters: Arr.difference(formulaLetters(formulas), letters),
		keepsStoredSource: isStandIn && !isSql,
		queryFixed: routeStandIn?.kind === "fixed",
		formulas,
		comparisonMode: comparison.mode === "previous_period" ? "previous_period" : "none",
		includePercentChange: comparison.includePercentChange ?? true,
		unit: widget.display.unit ?? inferDefaultUnitForQueries(loaded?.queries ?? []) ?? "number",
		// A pie falls back to the side table; every time series to hidden.
		legendPosition:
			presentation?.legend === undefined && panel === "pie" ? "right" : legendOf(presentation?.legend),
		seriesStatsEnabled: presentation?.seriesStats ?? false,
		exemplarsEnabled: presentation?.exemplars ?? false,
		pointsMode: pointsModeFromShowPoints(presentation?.showPoints),
		thresholds: Arr.map(widget.display.thresholds ?? [], ({ value, color }) => ({
			value: String(value),
			color,
		})),
		statAggregate: isScalar
			? statAggregateOf(routeStandIn, transform?.reduceToValue?.aggregate)
			: "first",
		statValueField: isScalar ? (transform?.reduceToValue?.field ?? "") : "",
		sparklineEnabled: panel === "stat" && widget.display.sparkline?.enabled === true,
		gaugeMin: gauge?.min == null ? "" : String(gauge.min),
		gaugeMax: gauge?.max == null ? "" : String(gauge.max),
		tableLimit: panel === "table" && typeof transform?.limit === "number" ? String(transform.limit) : "",
		heatmapColorScale: panel === "heatmap" ? (widget.display.heatmap?.colorScale ?? null) : null,
		heatmapScaleType: panel === "heatmap" ? (widget.display.heatmap?.scaleType ?? "linear") : "linear",
		markdownContent: widget.display.markdown?.content ?? "",
		...listInitialState(panel === "list" ? widget : null),
		funnel,
		paths: panel === "paths" ? pathsInitialState(widget) : defaultPathsDraft(),
	}
}

type QueryCapabilities = Readonly<{ comparison: boolean; formulas: boolean }>

const NO_QUERY_CAPABILITIES: QueryCapabilities = { comparison: false, formulas: false }

/**
 * Whether the builder's chart can carry exemplar dots: the rail offers them, and Apply keeps them,
 * only then, and only on the query builder (a Raw SQL or PromQL source reads none).
 * `logScale` is the stored widget's y axis, which the editor keeps and the dots cannot sit on.
 */
export const offersExemplars = (
	state: Pick<EditorState, "visualization" | "chartId" | "stacked" | "queries" | "formulas" | "queryFixed">,
	logScale: boolean,
): boolean =>
	state.visualization === "chart" &&
	!state.queryFixed &&
	Option.isSome(
		exemplarQueryOf(state.queries, {
			category: chartCategoryOf(state.chartId),
			stacked: state.stacked,
			logScale,
			formulaCount: state.formulas.length,
		}),
	)

/** The stored widget draws its y axis on a log scale. */
export const hasLogAxis = (widget: Widget): boolean => widget.display.yAxis?.logScale === true

/** What a panel's query set keeps when lowered: the rail offers comparison and formulas only here. */
export const queryCapabilitiesOf = (
	state: Pick<EditorState, "visualization" | "chartId" | "queries" | "queryFixed">,
): QueryCapabilities => {
	if (state.queryFixed) return NO_QUERY_CAPABILITIES
	switch (panelOf(state)) {
		case "line":
		case "bar":
		case "area":
		case "stat":
		case "gauge":
			return { comparison: true, formulas: true }
		// A grouped table is breakdown rows, which carry neither.
		case "table": {
			const isGrouped = Arr.some(Arr.filter(state.queries, isVisibleQuery), hasActiveGroupBy)
			return isGrouped ? NO_QUERY_CAPABILITIES : { comparison: true, formulas: true }
		}
		default:
			return NO_QUERY_CAPABILITIES
	}
}

/** The query set every query-driven type starts from. */
const timeseriesOf = (state: EditorState) => {
	const hidden = hiddenSeriesBaseNames(state.queries, state.formulas)
	const sharedTransform = hidden.length > 0 ? { hideSeries: { baseNames: hidden } } : undefined
	const base = makeQueryDataSource({
		resultShape: "timeseries",
		queries: state.queries,
		formulas: state.formulas,
		comparison: { mode: state.comparisonMode, includePercentChange: state.includePercentChange },
		...Option.match(Option.fromUndefinedOr(sharedTransform), {
			onNone: () => undefined,
			onSome: (sharedTransform) => ({ transform: sharedTransform }),
		}),
	})
	return { base, sharedTransform }
}

/** One row per category; only the pie asks for its long tail. */
const breakdownOf = (state: EditorState, defaultLimit?: number): DataSource => {
	const { sharedTransform } = timeseriesOf(state)
	return makeQueryDataSource({
		resultShape: "breakdown",
		queries: Arr.filter(state.queries, isVisibleQuery),
		...Option.match(Option.fromUndefinedOr(defaultLimit), {
			onNone: () => undefined,
			onSome: (defaultLimit) => ({ defaultLimit }),
		}),
		...Option.match(Option.fromUndefinedOr(sharedTransform), {
			onNone: () => undefined,
			onSome: (sharedTransform) => ({ transform: sharedTransform }),
		}),
	})
}

/** The series a stat or gauge reduces: the picked one while it is still listed, else the first. */
export const statValueFieldOf = (state: EditorState): string => {
	const fields = toSeriesFieldOptions(state)
	return fields.includes(state.statValueField) ? state.statValueField : (fields[0] ?? "A")
}

/** The scalar reduction a stat and a gauge share. */
const scalarOf = (state: EditorState): DataSource => {
	const { base, sharedTransform } = timeseriesOf(state)
	return {
		...base,
		transform: {
			...sharedTransform,
			reduceToValue: { field: statValueFieldOf(state), aggregate: state.statAggregate },
		},
	}
}

const tableOf = (state: EditorState): DataSource => {
	const { base, sharedTransform } = timeseriesOf(state)
	const limit = parseRowLimit(state.tableLimit)
	const visible = Arr.filter(state.queries, isVisibleQuery)
	if (Arr.some(visible, hasActiveGroupBy))
		return makeQueryDataSource({
			resultShape: "breakdown",
			queries: visible,
			// The limit in the transform only trims what was read, so the read has to reach it.
			defaultLimit: Num.min(limit ?? BREAKDOWN_TAIL_LIMIT, GROUP_LIMIT_MAX),
			...Option.match(Option.fromUndefinedOr(limit), {
				onNone: () => undefined,
				onSome: (limit) => ({ transform: { limit } }),
			}),
		})
	return limit === undefined ? base : { ...base, transform: { ...sharedTransform, limit } }
}

/** A histogram grouped is breakdown rows; ungrouped, raw values bucketized client-side. */
const histogramOf = (state: EditorState): DataSource => {
	const visible = Arr.filter(state.queries, isVisibleQuery)
	if (Arr.some(visible, hasActiveGroupBy)) return breakdownOf(state)
	const { sharedTransform } = timeseriesOf(state)
	return makeQueryDataSource({
		resultShape: "list",
		queries: visible,
		limit: parseRowLimit(state.tableLimit) ?? 200,
		...(visible[0]?.dataSource === "traces" || visible[0] === undefined
			? { columns: ["durationMs"] }
			: undefined),
		...Option.match(Option.fromUndefinedOr(sharedTransform), {
			onNone: () => undefined,
			onSome: (sharedTransform) => ({ transform: sharedTransform }),
		}),
	})
}

/** Each type's `buildDataSource` over the shared base. */
export const buildDataSource = (state: EditorState): DataSource => {
	switch (panelOf(state)) {
		case "markdown":
			return makeStaticDataSource()
		case "stat":
		case "gauge":
			return scalarOf(state)
		case "table":
			return tableOf(state)
		case "pie":
			return breakdownOf(state, BREAKDOWN_TAIL_LIMIT)
		case "hbar":
		case "heatmap":
			return breakdownOf(state)
		case "histogram":
			return histogramOf(state)
		case "list":
			return listDataSourceOf(state)
		case "funnel":
			return isProductEventsFunnel(state)
				? makeProductEventsFunnelDataSource(
						funnelDefinitionOf(state.funnel),
						timeseriesOf(state).sharedTransform,
					)
				: breakdownOf(state)
		case "paths":
			return makeProductEventsPathsDataSource(
				pathsDefinitionOf(state.paths),
				timeseriesOf(state).sharedTransform,
			)
		default:
			return timeseriesOf(state).base
	}
}

/** A table's row limit as edited in the rail; an untouched one leaves the source as stored. */
const withRowLimit = (source: DataSource, limit: number | undefined): DataSource => {
	const transform = dataSourceTransform(source)
	if (transform?.limit === limit) return source
	const { limit: _previous, ...rest } = transform ?? {}
	return withRouteFetchLimit(
		{ ...source, transform: limit === undefined ? rest : { ...rest, limit } },
		limit,
	)
}

/** A route that fetches a fixed number of rows fetches at least as many as the table shows. */
const withRouteFetchLimit = (source: DataSource, limit: number | undefined): DataSource => {
	if (limit === undefined || source.kind !== "route" || source.params === undefined) return source
	const fetched = source.params.limit
	return typeof fetched === "number" && fetched < limit
		? { ...source, params: { ...source.params, limit } }
		: source
}

/** A fixed endpoint's stored source, with the stat aggregate and table row limit picked in the editor. */
const storedSourceOf = (widget: Widget, state: EditorState): DataSource => {
	const reduced = storedReductionOf(widget, state)
	return panelOf(state) === "table" ? withRowLimit(reduced, parseRowLimit(state.tableLimit)) : reduced
}

const storedReductionOf = (widget: Widget, state: EditorState): DataSource => {
	const transform = dataSourceTransform(widget.dataSource)
	const reduce = transform?.reduceToValue
	if (reduce === undefined) return widget.dataSource
	// A fixed endpoint shown as a chart or table reads its rows, not one reduced value.
	if (!WIDGET_TYPES[panelOf(state)].isScalar) {
		const { reduceToValue: _dropped, ...rows } = transform ?? {}
		return { ...widget.dataSource, transform: rows }
	}
	return {
		...widget.dataSource,
		transform: { ...transform, reduceToValue: { ...reduce, aggregate: state.statAggregate } },
	}
}

/** The builder's source: the stored one while a fixed endpoint's stand-in queries are untouched. */
export const builderDataSourceOf = (widget: Widget, state: EditorState): DataSource =>
	state.keepsStoredSource ? storedSourceOf(widget, state) : buildDataSource(state)

const encodeJsonOption = Schema.encodeOption(Schema.fromJsonString(Schema.Unknown))
const sameJson = (a: unknown, b: unknown): boolean =>
	Option.getOrNull(encodeJsonOption(a)) === Option.getOrNull(encodeJsonOption(b))

/** Types that lower a source of their own, never a route's rows. Exhaustive, so a new type decides. */
const OWNS_SOURCE = {
	line: false,
	bar: false,
	area: false,
	stat: false,
	gauge: false,
	table: false,
	histogram: false,
	pie: false,
	hbar: false,
	heatmap: false,
	funnel: true,
	list: true,
	paths: true,
	markdown: true,
} satisfies Record<PanelType, boolean>

/** A fixed route's rows render as this type: its stored type, or one with no group-by to add and no source of its own. */
const rendersRouteRows = (initial: EditorState, panel: PanelType): boolean => {
	if (panel === panelOf(initial)) return true
	if (WIDGET_TYPES[panel].requiresGroupBy || OWNS_SOURCE[panel]) return false
	// A stat or gauge shows one value, which only a stored reduction gives the route's rows.
	return !WIDGET_TYPES[panel].isScalar || initial.statValueField !== ""
}

const sameQueries = (initial: EditorState, after: EditorState): boolean =>
	sameJson(after.queries, initial.queries) &&
	sameJson(after.formulas, initial.formulas) &&
	after.comparisonMode === initial.comparisonMode

/** A fixed query holds while its type renders the route's rows; outside them it is a builder query, back untouched it is fixed again. */
const trackFixedQuery = (initial: EditorState, after: EditorState): EditorState => {
	const fixed =
		rendersRouteRows(initial, panelOf(after)) && (after.queryFixed || sameQueries(initial, after))
	return after.queryFixed === fixed && after.keepsStoredSource === fixed
		? after
		: { ...after, queryFixed: fixed, keepsStoredSource: fixed }
}

/** The stored source holds while the queries, formulas, comparison, row limit and type match the opened state. */
export const trackStoredSource = (initial: EditorState | null, after: EditorState): EditorState => {
	if (initial === null || !initial.keepsStoredSource) return after
	if (initial.queryFixed) return trackFixedQuery(initial, after)
	const keeps =
		sameQueries(initial, after) &&
		after.tableLimit === initial.tableLimit &&
		panelOf(after) === panelOf(initial)
	return after.keepsStoredSource === keeps ? after : { ...after, keepsStoredSource: keeps }
}

/** Display keys a panel type owns: cleared first so nothing leaks across a type switch. */
const OWNED_DISPLAY_KEYS = new Set<string>(
	Arr.flatMap(Rec.values(WIDGET_TYPES), (meta) => meta.ownedDisplayKeys),
)

/** A line whose value is still blank or half typed is no threshold yet. */
const thresholdsOf = (state: EditorState) => {
	const typed = Arr.flatMap(state.thresholds, ({ value, color }) => {
		const parsed = parseFiniteNumber(value)
		return parsed === undefined ? [] : [{ value: parsed, color }]
	})
	return typed.length > 0 ? typed : undefined
}

/** A grouped table's columns come from its group-by; an ungrouped one infers them. */
const tableColumnsOf = (state: EditorState, units: MetricUnits): Display["columns"] => {
	const found = Arr.findFirst(state.queries, (query) => isVisibleQuery(query) && hasActiveGroupBy(query))
	if (Option.isNone(found)) return undefined
	const grouped = found.value
	const label = Option.getOrElse(
		Arr.findFirst(grouped.groupBy, (g) => Str.trim(g) !== "" && Str.toLowerCase(Str.trim(g)) !== "none"),
		() => "name",
	)
	return [
		{ field: "name", header: label, align: "left" },
		{
			field: "value",
			header: grouped.aggregation,
			unit: inferDisplayUnitForQuery(grouped, units) ?? "number",
			align: "right",
		},
	]
}

/** The widget reads one row per group, not a series over time. */
export const isBreakdownWidget = (state: EditorState): boolean =>
	dataSourceQuerySet(buildDataSource(state))?.resultShape === "breakdown"

/** `display.funnel`: the definition on a product-event funnel; only the rendering flags on a query set. */
const funnelDisplayOf = (state: EditorState): Display["funnel"] => {
	const { showStepPercent, variant } = state.funnel
	const stepPercent = showStepPercent === null ? undefined : { showStepPercent }
	if (isProductEventsFunnel(state)) {
		const definition = funnelDefinitionOf(state.funnel)
		return { ...stepPercent, ...definition, steps: [...definition.steps] }
	}
	return stepPercent !== undefined || variant !== "bars"
		? { ...stepPercent, ...(variant !== "bars" ? { variant } : undefined) }
		: undefined
}

/** A stat's trend line: the builder series, or a fixed endpoint's stored one (its stand-in queries are not its data). */
const sparklineOf = (widget: Widget, state: EditorState, isSql: boolean): Display["sparkline"] => {
	if (!state.sparklineEnabled || isSql) return undefined
	if (!state.keepsStoredSource) return { enabled: true, dataSource: timeseriesOf(state).base }
	const stored = widget.display.sparkline
	return stored?.dataSource === undefined ? undefined : { ...stored, enabled: true }
}

/** Each type's `buildDisplay` additions; the sparkline re-runs builder queries, so SQL has none. */
const ownDisplayOf = (
	widget: Widget,
	state: EditorState,
	isSql: boolean,
	units: MetricUnits,
): Partial<Display> => {
	switch (panelOf(state)) {
		case "markdown":
			return { markdown: { content: state.markdownContent } }
		case "stat":
			return {
				unit: state.unit,
				sparkline: sparklineOf(widget, state, isSql),
				thresholds: thresholdsOf(state),
			}
		case "gauge":
			return {
				unit: state.unit,
				gauge: {
					min: parseFiniteNumber(state.gaugeMin) ?? 0,
					max: parseFiniteNumber(state.gaugeMax) ?? defaultGaugeMax(state.unit),
				},
				thresholds: thresholdsOf(state),
			}
		case "table":
			// Columns stored with a source the edit leaves alone still describe its rows.
			return {
				columns:
					(state.keepsStoredSource ? widget.display.columns : undefined) ??
					tableColumnsOf(state, units),
			}
		case "heatmap":
			return {
				unit: state.unit,
				heatmap: {
					...(state.heatmapColorScale === null
						? undefined
						: { colorScale: state.heatmapColorScale }),
					scaleType: state.heatmapScaleType,
				},
			}
		case "funnel":
			return { funnel: funnelDisplayOf(state) }
		case "paths": {
			const { exclude, ...definition } = pathsDefinitionOf(state.paths)
			return {
				paths: {
					...definition,
					...Option.match(Option.fromUndefinedOr(exclude), {
						onNone: () => undefined,
						onSome: (exclude) => ({ exclude: [...exclude] }),
					}),
				},
			}
		}
		case "pie":
		case "hbar":
			return { unit: state.unit }
		case "histogram":
			return {}
		default:
			return {
				stacked: state.stacked,
				curveType: state.curveType,
				unit: state.unit,
				thresholds: thresholdsOf(state),
			}
	}
}

/** The shared base, then the panel type's own keys. */
const displayOf = (widget: Widget, state: EditorState, isSql: boolean, units: MetricUnits): Display => {
	// A list owns its whole display: nothing of the previous type survives.
	if (panelOf(state) === "list") return listDisplayOf(state)
	const showPoints = showPointsFromPointsMode(state.pointsMode)
	const legend = state.legendPosition === "bottom" ? "visible" : state.legendPosition
	const kept = Rec.fromEntries(
		Arr.filter(Rec.toEntries<string, unknown>(widget.display), ([key]) => !OWNED_DISPLAY_KEYS.has(key)),
	)
	const { chartId } = fromPanelType(panelOf(state), state.chartId)
	const title = Str.trim(state.title)
	const { exemplars: _exemplars, ...storedPresentation } = widget.display.chartPresentation ?? {}
	const description = Str.trim(state.description)
	// An absent preference is an `undefined` key here; the write's JSON round trip drops it.
	return {
		...kept,
		// Builder widgets saved untitled get a derived title; notes, paths and SQL have no query to derive from.
		title:
			title !== ""
				? title
				: isSql || isNote(state) || panelOf(state) === "paths"
					? undefined
					: deriveDefaultWidgetTitle(state.queries),
		description: description === "" ? undefined : description,
		chartPresentation: {
			...storedPresentation,
			legend,
			seriesStats: state.seriesStatsEnabled,
			showPoints,
			// Raw SQL and PromQL keep the builder's queries in the draft, and their request has no exemplars.
			...(!isSql && state.exemplarsEnabled && offersExemplars(state, hasLogAxis(widget))
				? { exemplars: true }
				: undefined),
		},
		...Option.match(Option.fromUndefinedOr(chartId), {
			onNone: () => undefined,
			onSome: (chartId) => ({ chartId }),
		}),
		...ownDisplayOf(widget, state, isSql, units),
	}
}

export const buildDisplay = (widget: Widget, state: EditorState, units: MetricUnits = {}): Display =>
	displayOf(widget, state, false, units)

/** The display a Raw SQL source writes: no builder sparkline, no title derived from builder queries. */
export const buildSqlDisplay = (widget: Widget, state: EditorState): Display =>
	displayOf(widget, state, true, {})

/** The message that blocks Apply for a query-builder panel, or `null`. */
export const validationErrorOf = (state: EditorState): string | null => {
	const panelType = panelOf(state)
	if (panelType === "paths") return pathsValidationError(state.paths)
	// A list is configured by its own panel and a note never queries: neither has a query to check.
	if (isNote(state) || panelType === "list") return null
	// A fixed query hides its panels and saves the stored route, so there is nothing to satisfy.
	if (state.queryFixed) return null
	if (isProductEventsFunnel(state)) return funnelValidationError(state.funnel)
	const active = Arr.filter(state.queries, (query) => query.enabled !== false)
	if (active.length === 0) return "Add at least one query"
	const invalid = Arr.findFirst(
		Arr.map(active, (query) => ({ query, built: buildTimeseriesQuerySpec(query) })),
		({ built }) => built.query === null,
	)
	if (Option.isSome(invalid))
		return `${invalid.value.query.name}: ${invalid.value.built.error ?? "invalid query"}`
	const visible = Arr.filter(active, isVisibleQuery)
	const panel = panelOf(state)
	if (WIDGET_TYPES[panel].requiresGroupBy && !Arr.some(visible, hasActiveGroupBy))
		return "This visualization groups data into categories. Add a group-by field"
	// An ungrouped histogram bucketizes a numeric column, and only traces have one.
	if (panel === "histogram" && !Arr.some(visible, hasActiveGroupBy)) {
		const unsupported = Arr.findFirst(visible, (query) => query.dataSource !== "traces")
		if (Option.isSome(unsupported))
			return `${unsupported.value.name}: a ${unsupported.value.dataSource} histogram needs a group-by field`
	}
	return null
}
