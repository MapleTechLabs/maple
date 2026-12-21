import {
	McpAuthInvalidError,
	McpInvalidInputError,
	McpQueryBudgetError,
	type McpToolRegistrar,
} from "./types"
import { Number as Num, Effect, Option, Schema, Struct, Array as Arr, String as Str } from "effect"
import { IsoDateTimeString } from "@maple/domain"
import { AlertRulePreviewRequest, type AlertRulePreviewResponse } from "@maple/domain/http"
import { scopeAllows } from "@maple/domain/http/v2"
import { PreviewAlertRuleOutput } from "@maple/domain/mcp-outputs"
import { rawAlertPerformanceHints, rawAlertSampleCountWarning } from "@maple/domain/raw-sql"
import { AlertsService } from "@maple/backend-alerting/AlertsService"
import { AlertRulesService } from "@maple/backend-alerting/AlertRulesService"
import { toMcpHttpError } from "../lib/map-http-error"
import { warehouseReadToMcpHandlers } from "../lib/map-warehouse-error"
import { CurrentMcpTenant } from "../tenant"
import {
	BREACHES_OUT_OF_DESCRIPTION,
	clearedRecoveryWarnings,
	RECOVERY_VALUE_DESCRIPTION,
	formatCondition,
	invalidRuleInput,
	ruleNotFound,
} from "../lib/alert-rules"
import { minSampleCountWarning } from "../lib/alert-rule-evaluation"
import { truncate } from "../lib/format"
import * as P from "../lib/params"
import { doc, type DocBlock, type NextCall } from "../lib/tool-doc"
import { buildAlertRuleRequest, CreateAlertRuleParameters } from "./create-alert-rule"
import { buildUpdatedRequest } from "./update-alert-rule"

const WINDOW = P.timeWindow({ defaultHours: 24, maxHours: Num.multiply(7, 24) })
/** Most recent windows the text shows per group; the rest stay in the structured output. */
const SHOWN_POINTS = 12
const SHOWN_GROUPS = 20
/** Latest windows per group kept in the structured output; group counts cover the whole range. */
const POINTS_PER_GROUP = 200

type Output = typeof PreviewAlertRuleOutput.Type

const decodePreviewRequest = Schema.decodeUnknownEffect(AlertRulePreviewRequest)
const decodeIsoDateTimeString = Schema.decodeUnknownSync(IsoDateTimeString)

/** Window bounds are `YYYY-MM-DD HH:mm:ss` UTC; the preview takes ISO 8601. */
const toIso = (value: string) => decodeIsoDateTimeString(`${Str.replace(" ", "T")(value)}Z`)

/** create_alert_rule's naming and delivery fields: they do not change what a replay evaluates. */
const CREATE_ONLY_PARAMETERS = [
	"name",
	"destination_ids",
	"severity",
	"enabled",
	"notification_title",
	"notification_body",
	"tags",
] as const

const Parameters = Schema.Struct({
	rule_id: P.optionalResourceId(
		"alertRule",
		"Existing rule to preview (list_alert_rules). Definition params you also pass override its saved config, so a change can be tried before update_alert_rule. `template` is ignored with rule_id.",
	),
	// The rule definition, exactly as create_alert_rule takes it; naming and delivery do not affect evaluation.
	...Struct.omit(CreateAlertRuleParameters.fields, CREATE_ONLY_PARAMETERS),
	// A saved rule keeps its window and recovery value unless told otherwise, so a replay can
	// clear them as an update can.
	breaches_out_of: P.optionalNullableNumber(
		`${BREACHES_OUT_OF_DESCRIPTION} With rule_id, pass "none" to replay breaches in a row.`,
	),
	recovery_value: P.optionalNullableNumber(
		`${RECOVERY_VALUE_DESCRIPTION} With rule_id, pass "none" to replay without it.`,
	),
	...WINDOW.fields,
})

const skipLabel = (reason: string | null): string => {
	switch (reason) {
		case "no_data":
			return "no data"
		case "below_min_samples":
			return "below min samples"
		case "no_value":
			return "no value"
		default:
			return "skipped"
	}
}

const summarizeGroups = (preview: AlertRulePreviewResponse): Output["groups"] =>
	Arr.map(preview.series, (series) => {
		const values = Arr.flatMap(series.points, (p) => (p.value === null ? [] : [p.value]))
		const count = (predicate: (p: (typeof series.points)[number]) => boolean) =>
			Arr.filter(series.points, predicate).length
		return {
			groupKey: series.groupKey,
			windows: series.points.length,
			breached: count((p) => p.status === "breached"),
			healthy: count((p) => p.status === "healthy"),
			noData: count((p) => p.skipReason === "no_data"),
			belowMinSamples: count((p) => p.skipReason === "below_min_samples"),
			noValue: count((p) => p.skipReason === "no_value"),
			minValue: values.length > 0 ? Num.ReducerMin.combineAll(values) : null,
			maxValue: values.length > 0 ? Num.ReducerMax.combineAll(values) : null,
			totalSamples: Arr.reduce(series.points, 0, (sum, p) => Num.sum(sum, p.sampleCount)),
		}
	})

/** What an agent would otherwise only learn after saving the rule and waiting for checks. */
const previewWarnings = (
	groups: Output["groups"],
	points: ReadonlyArray<{ readonly sampleCount: number; readonly skipReason?: string | null }>,
	clamped: boolean,
	rule: {
		readonly signalType: string
		readonly rawQuerySql?: string | null
		readonly minimumSampleCount: number
	},
): ReadonlyArray<string> => {
	const windows = Arr.reduce(groups, 0, (sum, g) => Num.sum(sum, g.windows))
	const noData = Arr.reduce(groups, 0, (sum, g) => Num.sum(sum, g.noData))
	const warnings: Array<string> = []
	if (windows > 0 && noData === windows) {
		warnings.push(
			`Every window had no data: the query matched nothing in this range. Saved as is, every check would be skipped, which reads as quiet, not healthy (alert_on_no_data makes it fire instead). Check the filters${clamped ? "; the range was already clamped to the preview cap, so try a longer window_minutes rather than an earlier start_time" : ", or widen start_time"}.`,
		)
	} else {
		const warning = minSampleCountWarning(points, rule.minimumSampleCount)
		if (warning !== null) warnings.push(warning)
	}
	if (rule.signalType === "raw_query" && rule.rawQuerySql != null) {
		const warning = rawAlertSampleCountWarning(rule.rawQuerySql, rule.minimumSampleCount)
		if (warning !== null) warnings.push(warning)
	}
	return warnings
}

const formatValue = (value: number | null): string => (value === null ? "-" : String(value))

const seconds = (ms: number): string => `${Number(Num.divideUnsafe(ms, 1000).toFixed(1))}s`

/** One check's duration against the interval's limit, and the intervals it fits. */
const timingLine = (timing: NonNullable<Output["queryTiming"]>): string => {
	const took =
		timing.elapsedMs !== null
			? `One check took ${seconds(timing.elapsedMs)}`
			: timing.failure === "query_too_much_memory"
				? "One check ran out of memory before finishing"
				: `One check did not finish within ${seconds(timing.probeLimitMs)}`
	const fits =
		timing.fitsIntervalMinutes.length > 0
			? `Fits checks every ${timing.fitsIntervalMinutes.join(", ")} min.`
			: "It fits no check interval; make the query cheaper."
	return `${took}; the limit at this interval (every ${timing.intervalMinutes}m) is ${seconds(timing.limitMs)}. ${fits}`
}

/** The slower interval a saved rule could switch to when its query is too slow for its own. */
const slowerFittingInterval = (output: Output): number | undefined => {
	const timing = output.queryTiming
	if (timing === undefined || timing.fitsIntervalMinutes.includes(timing.intervalMinutes)) return undefined
	return timing.fitsIntervalMinutes.find(
		(interval) => interval > timing.intervalMinutes && interval <= output.windowMinutes,
	)
}

export function registerPreviewAlertRuleTool(server: McpToolRegistrar) {
	server.define({
		name: "preview_alert_rule",
		title: "Preview Alert Rule",
		description:
			"Replay an alert rule over past data without saving it: per evaluation window, the value, sample count and verdict the scheduler would produce (breached, healthy, or skipped with the reason), plus when it would have fired. " +
			"Pass rule_id to preview a saved rule, optionally with overrides, or a create_alert_rule definition to dry-run a new one. Run it before saving a raw_query rule.",
		parameters: Parameters,
		aliases: { service_names: "services", since: "start_time", until: "end_time" },
		// Agents pass the create_alert_rule call they are about to make; preview what it evaluates.
		ignoredParameters: CREATE_ONLY_PARAMETERS,
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Previewing an alert rule"],
		handler: Effect.fn("McpTool.previewAlertRule")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const { st, et } = yield* WINDOW.resolve(params, "preview_alert_rule")

			let rule: unknown
			// A stored recovery value the overrides no longer fit is not replayed; the caller is told.
			let droppedRecovery: ReadonlyArray<string> = []
			if (params.rule_id !== undefined) {
				const rules = yield* AlertRulesService
				const list = yield* rules
					.listRules(tenant.orgId)
					.pipe(Effect.mapError(toMcpHttpError("preview_alert_rule")))
				const current = list.rules.find((r) => r.id === params.rule_id)
				if (!current) return yield* ruleNotFound(params.rule_id)
				const overlaid = yield* buildUpdatedRequest(current, { ...params, rule_id: current.id })
				rule = overlaid
				droppedRecovery =
					params.recovery_value === undefined
						? clearedRecoveryWarnings(
								current.thresholds,
								overlaid.thresholds,
								"is left out of this replay",
								overlaid,
							)
						: []
			} else {
				rule = yield* buildAlertRuleRequest({
					...params,
					breaches_out_of: Option.getOrUndefined(Option.fromNullishOr(params.breaches_out_of)),
					recovery_value: Option.getOrUndefined(Option.fromNullishOr(params.recovery_value)),
					name: "Preview",
					destination_ids: [],
				})
			}

			const request = yield* decodePreviewRequest({
				rule,
				startTime: toIso(st),
				endTime: toIso(et),
			}).pipe(
				Effect.mapError(
					(error) => new McpInvalidInputError({ message: `Invalid alert rule: ${String(error)}` }),
				),
			)

			if (request.rule.signalType === "anomaly") {
				return yield* new McpInvalidInputError({
					message:
						"An anomaly rule has no query to replay: it pages on the anomaly detector's open incidents. Use list_alert_incidents to see what it opened.",
					parameter: "signal_type",
				})
			}

			// As on /v2: replaying raw SQL runs the caller's query, which creating the rule needs
			// `alerts:write` for. Keys carry root roles, so scope is what tells a narrower key apart.
			if (
				request.rule.signalType === "raw_query" &&
				!scopeAllows(tenant.scopes, { family: "alerts", access: "write" })
			) {
				return yield* new McpAuthInvalidError({
					message:
						"Previewing a raw SQL alert runs your query against the warehouse, which needs the `alerts:write` scope. Add it to the key, or use a full-access key.",
					reason: "insufficient_scope",
				})
			}

			const alerts = yield* AlertsService
			const preview = yield* alerts.previewRule(tenant.orgId, tenant.permissions, request).pipe(
				Effect.catchTags({
					"@maple/http/errors/AlertValidationError": (error) =>
						Effect.fail(invalidRuleInput(error)),
					"@maple/http/errors/AlertForbiddenError": (error) =>
						Effect.fail(toMcpHttpError("preview_alert_rule")(error)),
					"@maple/http/errors/QueryEngineValidationError": (error) =>
						Effect.fail(
							new McpInvalidInputError({
								message:
									error.details.length > 0
										? `${error.message}\n${Arr.join(error.details, "\n")}`
										: error.message,
							}),
						),
					"@maple/http/errors/QueryEngineTimeoutError": () =>
						Effect.fail(
							new McpQueryBudgetError({
								message: "The preview ran past its time limit. Narrow start_time/end_time.",
								pipeName: "preview_alert_rule",
								setting: "max_execution_time",
							}),
						),
					...warehouseReadToMcpHandlers("preview_alert_rule"),
					// Raw-SQL rules mint a per-org warehouse token; ordinary reads do not.
					"@maple/http/errors/TinybirdOrgTokenConfigError": (error) =>
						Effect.fail(toMcpHttpError("preview_alert_rule")(error)),
					"@maple/http/errors/TinybirdOrgTokenMintError": (error) =>
						Effect.fail(toMcpHttpError("preview_alert_rule")(error)),
				}),
			)

			const groups = summarizeGroups(preview)
			const ruleRequest = request.rule
			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.alert.signal_type": ruleRequest.signalType,
				"result.groupCount": groups.length,
			})

			return {
				...Option.match(Option.fromUndefinedOr(params.rule_id), {
					onNone: () => undefined,
					onSome: (rule_id) => ({ ruleId: rule_id }),
				}),
				timeRange: { start: st, end: et },
				truncatedToStart: preview.truncatedToStart,
				windowMinutes: preview.windowMinutes,
				comparator: preview.comparator,
				threshold: preview.threshold,
				thresholdUpper: preview.thresholdUpper,
				minimumSampleCount: ruleRequest.minimumSampleCount ?? 0,
				groups,
				points: Arr.flatMap(preview.series, (series) =>
					Arr.map(series.points.slice(-POINTS_PER_GROUP), (p) => ({
						groupKey: series.groupKey,
						bucket: p.bucket,
						status: p.status,
						skipReason: p.skipReason ?? null,
						value: p.value,
						sampleCount: p.sampleCount,
						provisional: p.provisional === true,
					})),
				),
				wouldFire: Arr.map(preview.wouldFire, (span) => ({
					groupKey: span.groupKey,
					start: span.start,
					end: span.end,
				})),
				...Option.match(Option.fromUndefinedOr(preview.seriesFailure), {
					onNone: () => undefined,
					onSome: (seriesFailure) => ({ seriesFailure }),
				}),
				...Option.match(Option.fromUndefinedOr(preview.queryTiming), {
					onNone: () => undefined,
					onSome: (queryTiming) => ({
						queryTiming: {
							...queryTiming,
							fitsIntervalMinutes: [...queryTiming.fitsIntervalMinutes],
						},
					}),
				}),
				...(ruleRequest.signalType === "raw_query" && ruleRequest.rawQuerySql != null
					? { performanceHints: [...rawAlertPerformanceHints(ruleRequest.rawQuerySql)] }
					: undefined),
				warnings: [
					...(preview.seriesFailure === undefined
						? []
						: [
								preview.seriesFailure === "not_time_grouped"
									? "The SQL returns no `bucket` column, so it answers once for the whole range and has no per-window series (the scheduler still evaluates it per window). Select `$__timeGroup(<time column>) AS bucket` and group by it to chart it."
									: `The query ${preview.seriesFailure === "query_too_much_memory" ? "ran out of memory" : "ran past 25 s"} charting this whole range, so no windows were evaluated. Preview a shorter range.`,
							]),
					...droppedRecovery,
					...previewWarnings(
						groups,
						Arr.flatMap(preview.series, (series) => series.points),
						preview.truncatedToStart !== null,
						{
							signalType: ruleRequest.signalType,
							...Option.match(Option.fromUndefinedOr(ruleRequest.rawQuerySql), {
								onNone: () => undefined,
								onSome: (rawQuerySql) => ({ rawQuerySql }),
							}),
							minimumSampleCount: ruleRequest.minimumSampleCount ?? 0,
						},
					),
				],
			}
		}),
		render: (output) => {
			const shownGroups = output.groups.slice(0, SHOWN_GROUPS)
			const hints = output.performanceHints ?? []
			const timingBlocks: Array<DocBlock> = [
				...(output.queryTiming === undefined ? [] : [doc.text(timingLine(output.queryTiming))]),
				...(hints.length === 0
					? []
					: [
							doc.heading("Make the query cheaper"),
							doc.list(Arr.map(hints, (hint) => `Line ${hint.line}: ${hint.message}`)),
						]),
			]
			const blocks: Array<DocBlock> = [
				doc.fields([
					["Condition", formatCondition(output)],
					["Window", `${output.windowMinutes}m`],
					["Minimum samples", output.minimumSampleCount],
					[
						"Would fire",
						output.wouldFire.length > 0 ? `${output.wouldFire.length} time(s)` : "never",
					],
				]),
				...timingBlocks,
				doc.table(
					[
						"Group",
						"Windows",
						"Breached",
						"Healthy",
						"No data",
						"Below min",
						"Min",
						"Max",
						"Samples",
					],
					Arr.map(shownGroups, (g) => [
						truncate(g.groupKey, 30),
						String(g.windows),
						String(g.breached),
						String(g.healthy),
						String(g.noData),
						String(g.belowMinSamples),
						formatValue(g.minValue),
						formatValue(g.maxValue),
						String(g.totalSamples),
					]),
				),
			]

			// The latest windows of the first group: enough to see the shape without the whole series.
			const first = shownGroups[0]
			if (first !== undefined) {
				const recent = Arr.filter(output.points, (p) => p.groupKey === first.groupKey).slice(
					-SHOWN_POINTS,
				)
				blocks.push(
					doc.heading(`Latest windows: ${truncate(first.groupKey, 40)}`),
					doc.table(
						["Window start", "Verdict", "Value", "Samples"],
						Arr.map(recent, (p) => [
							`${Str.slice(0, 19)(p.bucket)}${p.provisional ? " (in progress)" : ""}`,
							p.status === "skipped" ? skipLabel(p.skipReason) : p.status,
							formatValue(p.value),
							String(p.sampleCount),
						]),
					),
				)
			}

			if (output.wouldFire.length > 0) {
				blocks.push(
					doc.heading("Would have fired"),
					doc.table(
						["Group", "From", "To"],
						Arr.map(output.wouldFire.slice(0, SHOWN_GROUPS), (span) => [
							truncate(span.groupKey, 30),
							Str.slice(0, 19)(span.start),
							Str.slice(0, 19)(span.end),
						]),
					),
				)
			}

			const slower = slowerFittingInterval(output)
			const switchInterval: Array<NextCall> =
				output.ruleId === undefined || slower === undefined
					? []
					: [
							doc.next(
								"update_alert_rule",
								// The window it was previewed with, which an override may have changed.
								{
									rule_id: output.ruleId,
									window_minutes: output.windowMinutes,
									evaluation_interval_minutes: slower,
								},
								"check it less often so its query fits the time limit",
							),
						]
			const next: Array<NextCall> =
				output.ruleId === undefined
					? [
							doc.next(
								"list_alert_destinations",
								{},
								"destination ids for create_alert_rule once the preview looks right",
							),
						]
					: [
							doc.next(
								"list_alert_checks",
								{ rule_id: output.ruleId },
								"what the saved rule actually recorded",
							),
						]

			return {
				title: "Alert Rule Preview",
				scope: [
					["Rule", output.ruleId],
					["Time range", `${output.timeRange.start} to ${output.timeRange.end}`],
					["Clamped to start", output.truncatedToStart ?? undefined],
				],
				...(output.warnings.length > 0 ? { notices: output.warnings } : undefined),
				...(output.groups.length === 0
					? {
							empty: {
								message:
									output.seriesFailure === undefined
										? "The preview returned no series for this range."
										: output.seriesFailure === "not_time_grouped"
											? "The SQL has no time bucket to chart; see the notice above."
											: "The range was too heavy to chart; see the notice above.",
							},
						}
					: undefined),
				blocks: output.groups.length === 0 ? timingBlocks : blocks,
				...(output.groups.length > shownGroups.length
					? {
							truncation: {
								shown: shownGroups.length,
								total: output.groups.length,
								noun: "groups",
							},
						}
					: undefined),
				next: [...switchInterval, ...next],
			}
		},
	})
}
