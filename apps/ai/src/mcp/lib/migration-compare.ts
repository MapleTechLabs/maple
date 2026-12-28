/**
 * Maple's side of a comparison in a migration: the numbers of a linked dashboard, alert, SLO or
 * monitor over a period, each next to what the old tool showed. The agent sends only the old numbers.
 */
import type { AlertRulePreviewFiringSpan } from "@maple/domain/http"
import { AlertRulePreviewRequest, IsoDateTimeString, widgetTypeByVisualization } from "@maple/domain/http"
import { scopeAllows } from "@maple/domain/http/v2"
import { attainmentMatches, hourMatches, numbersMatch, plainNumber } from "@maple/domain/migration/check"
import {
	MIGRATION_CHECK_PARTS_MAX,
	MIGRATION_LIVE_CHECK_MS,
	MIGRATION_NAME_MAX,
	MIGRATION_NOTE_MAX,
	type MigrationCheckPart,
	type MigrationHistorySignal,
} from "@maple/domain/migration/model"
import type { MigrationExpectedValue } from "@maple/domain/migration/reports"
import { heartbeatIntervalSeconds, type UptimeMonitorConfig } from "@maple/domain/uptime"
import { SloId, UptimeMonitorId } from "@maple/primitives"
import { interpolateWidgetParams, warehouseDateTime } from "@maple/query-engine"
import {
	type DashboardVariable,
	dataSourcePromql,
	dataSourceQuerySet,
	dataSourceTransform,
	type PromqlDataSource,
} from "@maple/widgets/dashboard"
import { AlertRulesService } from "@maple/backend-alerting/AlertRulesService"
import { AlertsService } from "@maple/backend-alerting/AlertsService"
import { SlosService } from "@maple/backend-alerting/slos/SlosService"
import { UptimeMonitorsService } from "@maple/backend-alerting/uptime/UptimeMonitorsService"
import type { MigrationItemToCheck } from "@maple/backend-core/migration/migration-check"
import { PromqlQueryService, type PromqlWidgetResult } from "@maple/backend-core/promql/PromqlQueryService"
import {
	Array as Arr,
	Clock,
	DateTime,
	Effect,
	Number as Num,
	Option,
	Record as Rec,
	Result,
	Schema,
	String as Str,
} from "effect"
import { CurrentMcpTenant } from "../tenant"
import { McpAuthInvalidError, McpInvalidInputError } from "../tools/types"
import { buildUpdatedRequest } from "../tools/update-alert-rule"
import { ruleNotFound } from "./alert-rules"
import { loadDashboard } from "./dashboard-mutations"
import {
	aggregateValues,
	inspectWidget,
	type DashboardWidget,
	type InspectionOutcome,
} from "./inspect-widget"
import { toMcpHttpError } from "./map-http-error"
import { signalsOfRule, signalsOfWidgets } from "./migration-signals"
import {
	makeVariableOptionsLister,
	resolveWidgetVariables,
	type VariableOptionsLister,
	type WidgetVariables,
} from "./widget-variables"

const TOOL = "compare_migration_item"

/** A client gives a call about a minute. What is not worked out by then is said to be missing. */
const TIME_LIMIT_MS = 45_000
const WIDGETS_AT_ONCE = 5

export interface ComparisonPeriod {
	readonly fromMs: number
	readonly toMs: number
}
type Expected = ReadonlyArray<MigrationExpectedValue>

export interface Comparison<E> {
	readonly period: ComparisonPeriod
	readonly expected: Expected
	/** A dashboard's numbers of the last hour of the period. */
	readonly expectedLastHour: Expected | undefined
	/** Refuses the period when the tools don't both hold this data over it. */
	readonly periodToCheck: (
		signals: ReadonlyArray<MigrationHistorySignal>,
	) => Effect.Effect<{ readonly checksLiveHour: boolean }, E>
}

/** Maple's side of one part. */
interface Worked {
	readonly value: number | null
	readonly unit?: string | undefined
	readonly note?: string
	/** There is no single number to compare: the value counts rows, and having run is enough. */
	readonly isRowCount?: boolean
}
type Outcome = Worked | { readonly failed: string }

const invalid = (message: string, parameter = "expected") =>
	new McpInvalidInputError({ message: `${TOOL}: ${message} Nothing was changed.`, parameter })

const nameKey = (name: string): string => Str.toLowerCase(Str.trim(name))
const short = (text: string) => Str.slice(0, MIGRATION_NOTE_MAX)(text)

const RAN = "Ran without error"
const HOUR_NOT_SENT = "Not compared: the old tool's number of the last hour was not sent"
const NOT_SENT = "Not compared: the old tool's number was not sent"

const partOf = (
	name: string,
	expected: Option.Option<number | null>,
	outcome: Outcome,
	matches: (expected: number | null, actual: number | null) => boolean = numbersMatch,
): MigrationCheckPart => {
	const base = { name: Str.slice(0, MIGRATION_NAME_MAX)(name), expected: Option.getOrNull(expected) }
	if ("failed" in outcome) {
		return { ...base, actual: null, unit: null, matches: false, note: short(outcome.failed) }
	}
	const { value, unit = null, note = null, isRowCount = false } = outcome
	if (isRowCount && Option.isSome(expected) && expected.value === null) {
		return {
			...base,
			actual: value,
			unit,
			matches: true,
			note: note === null ? RAN : `${RAN}. ${note}`,
		}
	}
	return Option.isNone(expected)
		? { ...base, actual: value, unit, matches: false, note: NOT_SENT }
		: { ...base, actual: value, unit, matches: matches(base.expected, value), note }
}

/** The part of the whole period, which only matches when its last hour, all live data, does as well. */
export const withLastHour = (part: MigrationCheckPart, hour: MigrationCheckPart): MigrationCheckPart => {
	if (!part.matches || hour.matches) return part
	const note =
		hour.actual === null && hour.note !== null
			? `In the last hour: ${hour.note}`
			: `In the last hour, which is live data: ${plainNumber(hour.expected)} in the old tool, ${plainNumber(hour.actual)} in Maple`
	return { ...part, matches: false, note: hour.note === NOT_SENT ? HOUR_NOT_SENT : short(note) }
}

// Dashboards

/** The widget changes its rows first and then shows one number of them. Inspecting reads the rows as they are. */
const reducesChangedRows = (transform: ReturnType<typeof dataSourceTransform>): boolean =>
	transform?.reduceToValue !== undefined &&
	(transform.sortBy !== undefined || transform.limit !== undefined || transform.fieldMap !== undefined)
const CHANGED_ROWS = "Maple can't compare one number of sorted, limited or renamed rows. Look at both"

/** The widget works its numbers out from several rows or hides some lines, which inspecting does not do. */
const combinesRows = (transform: ReturnType<typeof dataSourceTransform>): boolean =>
	transform?.computeRatio !== undefined ||
	transform?.flattenSeries !== undefined ||
	transform?.hideSeries !== undefined
const COMBINED_ROWS = "Maple can't compare a widget that combines its rows or hides some. Look at both"

const shownRows = (rows: number, transform: ReturnType<typeof dataSourceTransform>): number =>
	transform?.limit !== undefined && transform.limit > 0 ? Num.min(rows, transform.limit) : rows

/** Aggregations that add up over a period. The average of anything else is what it was like. */
const ADDS_UP: ReadonlySet<string> = new Set(["count", "sum", "increase"])

export const valueOfQueries = (
	widget: DashboardWidget,
	data: Pick<Extract<InspectionOutcome, { readonly kind: "supported" }>["data"], "queries">,
): Outcome => {
	const transform = dataSourceTransform(widget.dataSource)
	if (combinesRows(transform)) return { failed: COMBINED_ROWS }
	if (reducesChangedRows(transform)) return { failed: CHANGED_ROWS }
	const querySet = dataSourceQuerySet(widget.dataSource)
	const drafts = querySet?.queries ?? []
	const isHidden = (id: string) =>
		Arr.some([...drafts, ...(querySet?.formulas ?? [])], (part) => part.id === id && part.hidden === true)
	const shown = Arr.filter(data.queries, (query) => !isHidden(query.queryId))
	const broken = Arr.findFirst(shown, (query) => query.status === "error")
	if (Option.isSome(broken)) return { failed: `Failed in Maple: ${broken.value.error ?? "unknown error"}` }
	const unit = widget.display.unit
	const first = shown[0]
	if (first === undefined) return { failed: "Every query of this widget is hidden" }
	if (transform?.reduceToValue !== undefined && shown.length > 1) {
		return { failed: "Maple can't compare one number picked from several queries. Look at both" }
	}
	if (first.reducedValue !== undefined) return { value: first.reducedValue, unit }
	if (querySet?.resultShape === "breakdown") {
		// Rows with the same name become one, and inspecting does not say the names.
		if (shown.length > 1) {
			return { failed: "Maple can't count the rows of several queries in one table. Look at both" }
		}
		return { value: shownRows(first.stats.rowCount, transform), note: "Rows", isRowCount: true }
	}
	const lines = Num.sumAll(Arr.map(shown, (query) => query.stats.seriesCount))
	if (lines > 1) return { value: lines, note: "Lines", isRowCount: true }
	const [found] = Arr.flatMap(shown, ({ queryId, stats }) =>
		Arr.map(stats.seriesStats, (line) => ({ queryId, line })),
	)
	if (found === undefined) return { value: null, unit }
	const { queryId, line } = found
	if (line.avg === null) return { value: null, unit }
	const addsUp = Arr.some(drafts, (draft) => draft.id === queryId && ADDS_UP.has(String(draft.aggregation)))
	return addsUp
		? { value: Num.round(Num.multiply(line.avg, line.validCount), 6), unit, note: "Total of the period" }
		: { value: line.avg, unit, note: "Average of its points" }
}

const NUMERIC = /^-?\d+(\.\d+)?(e[+-]?\d+)?$/i
const isNumeric = (value: unknown) =>
	typeof value === "number" || (typeof value === "string" && NUMERIC.test(value))

const TOO_MANY_ROWS = "Maple can't compare one number worked out from this many rows. Look at both"

export const valueOfRows = (
	widget: DashboardWidget,
	data: Pick<
		Extract<InspectionOutcome, { readonly kind: "raw_sql" }>["data"],
		"status" | "error" | "rows" | "rowCount" | "columns" | "truncated"
	>,
): Outcome => {
	if (data.status === "error") return { failed: `Failed in Maple: ${data.error ?? "unknown error"}` }
	const unit = widget.display.unit
	const transform = dataSourceTransform(widget.dataSource)
	if (combinesRows(transform)) return { failed: COMBINED_ROWS }
	if (reducesChangedRows(transform)) return { failed: CHANGED_ROWS }
	const reduce = transform?.reduceToValue
	const first = data.rows[0]
	if (reduce !== undefined) {
		const { aggregate = "first" } = reduce
		if (data.truncated && aggregate !== "first") return { failed: TOO_MANY_ROWS }
		// The widget says that there is no data, which matches a zero as well as nothing.
		if (first === undefined) return { value: 0, unit, note: "No rows in the period", isRowCount: true }
		if (aggregate === "count") return { value: data.rowCount, unit }
		// As the widget has it: an empty cell is left out, and no reading at all is a zero.
		const cellsOf = (column: string) => Arr.flatMap(data.rows, (row) => Arr.fromNullishOr(row[column]))
		const named = cellsOf(reduce.field)
		// A reading may still follow in the rows that were not kept.
		if (data.truncated && named.length === 0 && data.columns.includes(reduce.field)) {
			return { failed: TOO_MANY_ROWS }
		}
		// Another name than the query's: the widget shows the column of the first number then.
		const cells = Arr.isReadonlyArrayNonEmpty(named)
			? named
			: Option.match(
					Arr.findFirst(
						Arr.flatMap(data.rows, Rec.toEntries),
						([column, value]) => column !== "bucket" && typeof value === "number",
					),
					{ onNone: () => [], onSome: ([column]) => cellsOf(column) },
				)
		if (cells.length === 0) return data.truncated ? { failed: TOO_MANY_ROWS } : { value: 0, unit }
		if (!Arr.every(cells, isNumeric)) {
			return { failed: "Maple can't compare one number worked out from text. Look at both" }
		}
		return { value: aggregateValues(Arr.map(cells, Number), aggregate).value, unit }
	}
	if (widgetTypeByVisualization(widget.visualization)?.isScalar === true) {
		return { failed: "This widget shows no number: its data source needs transform.reduceToValue" }
	}
	const numbers = Arr.filter(
		Arr.map(data.columns, (column) => (data.rowCount === 1 ? first?.[column] : undefined)),
		isNumeric,
	)
	return numbers.length === 1 && widget.visualization !== "table"
		? { value: Number(numbers[0]), unit }
		: { value: shownRows(data.rowCount, transform), note: "Rows", isRowCount: true }
}

const LINE_CHARTS: ReadonlySet<string> = new Set(["line", "area", "bar"])

/** A line of PromQL does not say whether it adds up, so one line is always its average. */
export const valueOfPromql = (
	widget: DashboardWidget,
	result: Pick<PromqlWidgetResult, "rows" | "seriesCount" | "stepSeconds">,
): Outcome => {
	const transform = dataSourceTransform(widget.dataSource)
	const displayType = dataSourcePromql(widget.dataSource)?.displayType ?? "line"
	const isLineChart = LINE_CHARTS.has(displayType) && transform?.reduceToValue === undefined
	if (!isLineChart || combinesRows(transform)) {
		return valueOfRows(widget, {
			status: "ok",
			rows: result.rows,
			rowCount: result.rows.length,
			columns: Arr.dedupe(Arr.flatMap(result.rows, Rec.keys)),
			truncated: false,
		})
	}
	const unit = widget.display.unit
	if (result.seriesCount > 1) return { value: result.seriesCount, note: "Lines", isRowCount: true }
	const points = Arr.flatMap(result.rows, (row) =>
		Arr.flatMap(Rec.toEntries(row), ([column, value]) =>
			column !== "bucket" && typeof value === "number" ? [value] : [],
		),
	)
	return points.length === 0
		? { value: null, unit }
		: {
				value: aggregateValues(points, "avg").value,
				unit,
				note: `Average of its points, ${result.stepSeconds} seconds apart`,
			}
}

const unlistedOptions = ({ unlisted: [name] }: WidgetVariables): Option.Option<Outcome> =>
	name === undefined
		? Option.none()
		: Option.some({ failed: `Failed in Maple: the options of $${name} could not be listed` })

/** Runs a PromQL widget as its dashboard does. */
const outcomeOfPromql = Effect.fnUntraced(function* (
	widget: DashboardWidget,
	source: PromqlDataSource,
	input: {
		readonly variables: ReadonlyArray<DashboardVariable>
		readonly timeRange: { readonly startTime: string; readonly endTime: string }
		readonly listOptions: VariableOptionsLister
	},
) {
	const tenant = yield* CurrentMcpTenant
	const variables = yield* resolveWidgetVariables({ ...input, widget, overrides: {} })
	const unlisted = unlistedOptions(variables)
	if (Option.isSome(unlisted)) return unlisted.value
	// Under the key `promql`, values are written into the query as PromQL needs them.
	const { promql: query } = interpolateWidgetParams({ promql: source.query }, variables.values)
	return yield* (yield* PromqlQueryService)
		.widget(tenant, { ...source, ...input.timeRange, query: String(query) })
		.pipe(
			Effect.map((result) => valueOfPromql(widget, result)),
			Effect.catch((error) => Effect.succeed<Outcome>({ failed: `Failed in Maple: ${error.message}` })),
		)
})

export const outcomeOfWidget = (widget: DashboardWidget, inspection: InspectionOutcome): Outcome => {
	const unlisted = "variables" in inspection ? unlistedOptions(inspection.variables) : Option.none()
	if (Option.isSome(unlisted)) return unlisted.value
	switch (inspection.kind) {
		case "supported":
			return valueOfQueries(widget, inspection.data)
		case "raw_sql":
			return valueOfRows(widget, inspection.data)
		case "skipped":
			return { failed: inspection.detail }
		case "inspection_error":
			return { failed: `Failed in Maple: ${inspection.message}` }
		case "unsupported":
			if (inspection.funnel === undefined) {
				return { failed: "Maple can't compare this kind of widget. Look at both" }
			}
			return inspection.funnel.ok
				? { value: inspection.funnel.last, note: "At the last step", isRowCount: true }
				: { failed: `Failed in Maple: ${inspection.funnel.error}` }
	}
}

const titleOf = (widget: DashboardWidget) => widget.display.title ?? widget.id

/** Which widget each sent number belongs to, by id or title. */
const matchWidgets = (widgets: ReadonlyArray<DashboardWidget>, expected: Expected, parameter = "expected") =>
	Effect.forEach(expected, ({ name, value }) => {
		const byId = Arr.filter(widgets, (widget) => widget.id === Str.trim(name))
		const found =
			byId.length > 0
				? byId
				: Arr.filter(widgets, (widget) => nameKey(titleOf(widget)) === nameKey(name))
		const [widget, another] = found
		if (widget === undefined) {
			return Effect.fail(
				invalid(
					`this dashboard has no widget "${name}". It has ${Arr.join(
						Arr.map(widgets, (one) => `"${titleOf(one)}" (${one.id})`),
						", ",
					)}.`,
					parameter,
				),
			)
		}
		return another === undefined
			? Effect.succeed([widget.id, value] as const)
			: Effect.fail(
					invalid(
						`${found.length} widgets are called "${name}". Send their ids: ${Arr.join(
							Arr.map(found, (one) => one.id),
							", ",
						)}.`,
						parameter,
					),
				)
	}).pipe(Effect.map((entries) => new Map(entries)))

const compareDashboard = Effect.fnUntraced(function* <E>(
	id: string,
	{ period, expected, expectedLastHour = [], periodToCheck }: Comparison<E>,
) {
	const tenant = yield* CurrentMcpTenant
	const dashboard = yield* loadDashboard(id, TOOL)
	// A note shows no data.
	const withData = Arr.filter(dashboard.widgets, (widget) => widget.visualization !== "markdown")
	const values = yield* matchWidgets(withData, expected)
	const hourValues = yield* matchWidgets(withData, expectedLastHour, "expected_last_hour")
	const { checksLiveHour } = yield* periodToCheck(signalsOfWidgets(withData))
	if (checksLiveHour && values.size > 0 && hourValues.size === 0) {
		return yield* invalid(
			"the period begins in the imported history, so its last hour is compared as well, which is live data. Send what the old tool shows for that hour alone as expected_last_hour.",
			"expected_last_hour",
		)
	}
	const [named, others] = Arr.partition(withData, (widget) =>
		values.has(widget.id) ? Result.succeed(widget) : Result.fail(widget),
	)
	const widgets = Arr.take([...named, ...others], MIGRATION_CHECK_PARTS_MAX)
	const listVariableOptions = yield* makeVariableOptionsLister(tenant)
	const startedAt = yield* Clock.currentTimeMillis
	const deadline = Num.sum(startedAt, TIME_LIMIT_MS)
	const parts = yield* Effect.forEach(
		widgets,
		(widget) =>
			Effect.gen(function* () {
				const outcomeOver = Effect.fnUntraced(function* ({ fromMs, toMs }: ComparisonPeriod) {
					const now = yield* Clock.currentTimeMillis
					const left = Num.max(0, Num.subtract(deadline, now))
					const timeRange = {
						startTime: warehouseDateTime(fromMs),
						endTime: warehouseDateTime(toMs),
					}
					const outcome = Effect.gen(function* () {
						const promql = dataSourcePromql(widget.dataSource)
						if (promql !== null) {
							return yield* outcomeOfPromql(widget, promql, {
								variables: dashboard.variables ?? [],
								timeRange,
								listOptions: listVariableOptions,
							})
						}
						const inspection = yield* inspectWidget({
							tenant,
							dashboardName: dashboard.name,
							widget,
							timeRange: { ...timeRange, source: "override" },
							variables: dashboard.variables,
							listVariableOptions,
						})
						return outcomeOfWidget(widget, inspection)
					})
					const inTime = yield* Effect.timeoutOption(outcome, left)
					return Option.getOrElse(inTime, (): Outcome => ({
						failed: "Maple ran out of time. Compare it over a shorter period",
					}))
				})
				const valueIn = (sent: typeof values) => Option.fromUndefinedOr(sent.get(widget.id))
				const outcome = yield* outcomeOver(period)
				const part = partOf(titleOf(widget), valueIn(values), outcome)
				if (!checksLiveHour || !part.matches) return part
				const lastHour = yield* outcomeOver({
					fromMs: Num.subtract(period.toMs, MIGRATION_LIVE_CHECK_MS),
					toMs: period.toMs,
				})
				return withLastHour(part, partOf(part.name, valueIn(hourValues), lastHour, hourMatches))
			}),
		{ concurrency: WIDGETS_AT_ONCE },
	)
	const left = Num.subtract(withData.length, widgets.length)
	return left === 0
		? parts
		: Arr.append(
				parts,
				partOf(`${left} more ${left === 1 ? "widget" : "widgets"}`, Option.none(), {
					failed: `Maple compares at most ${MIGRATION_CHECK_PARTS_MAX} widgets of a dashboard. Look at the rest`,
				}),
			)
})

// Alerts, SLOs and monitors

/** The sent values by name, refusing a name the kind does not have. */
const valuesNamed = (kind: string, names: ReadonlyArray<string>, expected: Expected) => {
	const unknown = Arr.findFirst(expected, ({ name }) => !names.includes(nameKey(name)))
	return Option.match(unknown, {
		onNone: () => {
			const values = new Map(Arr.map(expected, ({ name, value }) => [nameKey(name), value]))
			return Effect.succeed((name: string) => Option.fromUndefinedOr(values.get(name)))
		},
		onSome: ({ name }) =>
			Effect.fail(
				invalid(`"${name}" is nothing to compare for ${kind}. Send ${Arr.join(names, " or ")}.`),
			),
	})
}

const isoAt = (ms: number) =>
	Schema.decodeSync(IsoDateTimeString)(DateTime.formatIso(DateTime.makeUnsafe(ms)))
const decodePreviewRequest = Schema.decodeUnknownEffect(AlertRulePreviewRequest)

/** Incidents, not spans: a span goes on with an incident where one of another severity ended. */
const timesFired = (spans: ReadonlyArray<AlertRulePreviewFiringSpan>): number =>
	Arr.filter(
		spans,
		(span) =>
			!Arr.some(
				spans,
				(other) =>
					other.groupKey === span.groupKey &&
					other.end === span.start &&
					other.severity !== span.severity,
			),
	).length

const compareAlert = Effect.fnUntraced(function* <E>(
	id: string,
	{ period, expected, periodToCheck }: Comparison<E>,
) {
	const tenant = yield* CurrentMcpTenant
	const sent = yield* valuesNamed("an alert", ["fired", "last_value"], expected)
	const { rules } = yield* (yield* AlertRulesService)
		.listRules(tenant.orgId)
		.pipe(Effect.mapError(toMcpHttpError(TOOL)))
	const rule = Option.getOrUndefined(Arr.findFirst(rules, (one) => one.id === id))
	if (rule === undefined) return yield* ruleNotFound(id)
	if (rule.signalType === "anomaly") {
		return [
			partOf("fired", sent("fired"), {
				failed: "An anomaly alert can't be replayed over the past. Compare its settings by eye",
			}),
		]
	}
	if (
		rule.signalType === "raw_query" &&
		!scopeAllows(tenant.scopes, { family: "alerts", access: "write" })
	) {
		return yield* new McpAuthInvalidError({
			message: `${TOOL}: replaying a raw SQL alert runs its query, which needs the \`alerts:write\` scope.`,
			reason: "insufficient_scope",
		})
	}
	yield* periodToCheck(signalsOfRule(rule))
	const request = yield* decodePreviewRequest({
		rule: yield* buildUpdatedRequest(rule, { rule_id: rule.id }),
		startTime: isoAt(period.fromMs),
		endTime: isoAt(period.toMs),
	}).pipe(
		Effect.mapError((error) =>
			invalid(`the alert rule can't be replayed: ${error.message}.`, "source_id"),
		),
	)
	const preview = yield* (yield* AlertsService)
		.previewRule(tenant.orgId, tenant.permissions, request, { replayChecks: true })
		.pipe(Effect.mapError(toMcpHttpError(TOOL)))
	if (preview.truncatedToStart !== null) {
		return yield* invalid(
			`Maple can replay this alert only from ${preview.truncatedToStart}. Send that as \`from\` and count how often the old alert fired since then.`,
			"from",
		)
	}
	if (preview.seriesFailure !== undefined) {
		return [
			partOf("fired", sent("fired"), {
				failed: `The alert's query can't be replayed: ${Str.replaceAll("_", " ")(preview.seriesFailure)}. Compare it over a shorter period`,
			}),
		]
	}
	const fired = partOf("fired", sent("fired"), {
		value: timesFired(preview.wouldFire),
		note: "Replayed over the period",
	})
	const lastValue = sent("last_value")
	if (Option.isNone(lastValue)) return [fired]
	const [only, another] = preview.series
	if (another !== undefined) {
		return yield* invalid(
			`the alert watches ${preview.series.length} groups, so it has no single last value. Leave last_value out.`,
		)
	}
	const latest = Arr.findLast(only?.points ?? [], (point) => point.provisional !== true)
	return [
		fired,
		partOf("last_value", lastValue, {
			value: Option.getOrNull(Option.map(latest, (point) => point.value)),
			note: "Its last complete window",
		}),
	]
})

const sloIdOf = Schema.decodeSync(SloId)
const monitorIdOf = Schema.decodeSync(UptimeMonitorId)

/** As on the tools of that kind: a key made by hand may hold `migrations` alone. */
const requireScope = Effect.fnUntraced(function* (family: "slos" | "uptime_monitors") {
	const tenant = yield* CurrentMcpTenant
	if (scopeAllows(tenant.scopes, { family, access: "read" })) return tenant
	return yield* new McpAuthInvalidError({
		message: `${TOOL}: this needs the \`${family}:read\` scope, which this API key lacks.`,
		reason: "insufficient_scope",
	})
})

const compareSlo = Effect.fnUntraced(function* <E>(
	id: string,
	{ period, expected, periodToCheck }: Comparison<E>,
) {
	const tenant = yield* requireScope("slos")
	const sent = yield* valuesNamed("an SLO", ["attainment"], expected)
	yield* periodToCheck(["traces"])
	const ratio = yield* (yield* SlosService)
		.attainment(tenant, sloIdOf(id), { startMs: period.fromMs, endMs: period.toMs })
		.pipe(Effect.mapError(toMcpHttpError(TOOL)))
	return [
		partOf(
			"attainment",
			sent("attainment"),
			{
				value: ratio === null ? null : Num.round(Num.multiply(ratio, 100), 4),
				unit: "percent_100",
				note: "Good requests of the period, in percent",
			},
			attainmentMatches,
		),
	]
})

/** What a monitor checks, without a query string: it may hold a key. */
const targetOf = (config: UptimeMonitorConfig): string => {
	switch (config._tag) {
		case "http":
			return `Checks ${withoutQuery(config.url)}`
		case "multistep":
			return `Checks ${withoutQuery(config.steps[0]?.url ?? "")} in ${config.steps.length} steps`
		case "tcp":
			return `Checks ${config.host}:${config.port}`
		case "dns":
			return `Checks the ${config.recordType} record of ${config.hostname}`
		case "heartbeat":
			return config.schedule._tag === "interval"
				? "Waits for a heartbeat"
				: `Waits for a heartbeat at ${config.schedule.expression}, ${config.schedule.timezone}`
	}
}
const withoutQuery = (url: string) => Str.replace(/[?#].*$/, "")(url)

const compareMonitor = Effect.fnUntraced(function* <E>(id: string, { period, expected }: Comparison<E>) {
	const tenant = yield* requireScope("uptime_monitors")
	const sent = yield* valuesNamed("a monitor", ["interval_seconds"], expected)
	const { config, intervalSeconds } = yield* (yield* UptimeMonitorsService)
		.get(tenant.orgId, monitorIdOf(id))
		.pipe(Effect.mapError(toMcpHttpError(TOOL)))
	const value =
		config._tag === "heartbeat"
			? Option.getOrNull(heartbeatIntervalSeconds(config.schedule, period.toMs))
			: intervalSeconds
	return [
		partOf("interval_seconds", sent("interval_seconds"), {
			value,
			unit: "duration_s",
			note: targetOf(config),
		}),
	]
})

/** Every number of the item over the period, next to what the old tool showed. */
export const compareItem = Effect.fn("McpMigration.compareItem")(function* <E>(
	item: MigrationItemToCheck,
	comparison: Comparison<E>,
) {
	const compare = () => {
		switch (item.kind) {
			case "dashboard":
				return compareDashboard(item.mapleId, comparison)
			case "alert":
				return compareAlert(item.mapleId, comparison)
			case "slo":
				return compareSlo(item.mapleId, comparison)
			case "monitor":
				return compareMonitor(item.mapleId, comparison)
		}
	}
	const parts: ReadonlyArray<MigrationCheckPart> = yield* compare()
	yield* Effect.annotateCurrentSpan({
		"maple.migration.item.kind": item.kind,
		"maple.migration.check.parts": parts.length,
		"maple.migration.check.matches": Arr.filter(parts, (part) => part.matches).length,
	})
	return parts
})
