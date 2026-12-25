import { McpQueryError, type McpToolRegistrar } from "./types"
import { toSecondTimestamp, truncate } from "../lib/format"
import { DateTime, Number as Num, Effect, Schema, Array as Arr, String as Str, Option } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { AlertReadModelsService } from "@maple/backend-alerting/AlertReadModelsService"
import { ALERT_CHECK_STATUSES, parseRuleId, ruleNotFound } from "../lib/alert-rules"
import * as P from "../lib/params"
import { doc, type NextCall } from "../lib/tool-doc"

/** A week covers a paused or slow rule's recent checks; `limit` bounds the rows either way. */
const WINDOW = P.timeWindow({ defaultHours: Num.multiply(7, 24) })
/** Rows the text shows; the rest stay in the structured output. */
const SHOWN_ROWS = 100

/** What the Value column shows for a skipped check, in place of its missing value. */
const skipReasonLabel = (reason: string): string => {
	switch (reason) {
		case "no_data":
			return "no data"
		case "below_min_samples":
			return "below min samples"
		case "no_value":
			return "no value"
		default:
			return reason
	}
}

/**
 * Where the page of older checks ends. The bound is whole seconds and one evaluation stores a check
 * per group, so it is rounded up: a few rows repeat, and none of that second is skipped. A page
 * that lies in one second rounds down instead, or the next page would be the same one.
 */
export const olderPageEnd = (newest: string | undefined, oldest: string): string => {
	const second = toSecondTimestamp(oldest)
	if (newest !== undefined && toSecondTimestamp(newest) === second) return second
	return Option.match(DateTime.make(`${second}Z`), {
		onNone: () => second,
		onSome: (at) => toSecondTimestamp(DateTime.formatIso(DateTime.add(at, { seconds: 1 }))),
	})
}

/** Skipped checks are not healthy ones, so the summary says why they skipped. */
const formatSkipped = (output: {
	readonly skipped: number
	readonly noData: number
	readonly belowMinSamples: number
}): string => {
	const parts = Arr.filter(
		[
			output.noData > 0 ? `${output.noData} no data` : undefined,
			output.belowMinSamples > 0 ? `${output.belowMinSamples} below min samples` : undefined,
		],
		(part) => part !== undefined,
	)
	return parts.length > 0
		? `${output.skipped} skipped [${Arr.join(parts, ", ")}]`
		: `${output.skipped} skipped`
}

export function registerListAlertChecksTool(server: McpToolRegistrar) {
	server.define({
		name: "list_alert_checks",
		title: "List Alert Checks",
		description:
			"List a rule's recent checks (one row per evaluation) with observed value, threshold, sample count and incident transition. Use it to tune thresholds, diagnose flapping, or see the near-misses before a breach.",
		parameters: Schema.Struct({
			rule_id: P.resourceId("alertRule", "Alert rule ID"),
			group_key: P.optionalText("Only checks for this exact group key"),
			status: P.optionalOneOf(ALERT_CHECK_STATUSES, "Only checks with this status"),
			...WINDOW.fields,
			limit: P.limit({ default: 100, max: 2000, noun: "checks" }),
		}),
		aliases: { since: "start_time", until: "end_time" },
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Reading alert check history"],
		handler: Effect.fn("McpTool.listAlertChecks")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const readModels = yield* AlertReadModelsService

			const ruleId = yield* parseRuleId(params.rule_id)
			const { st, et } = yield* WINDOW.resolve(params, "list_alert_checks")

			const result = yield* readModels
				.listRuleChecks(tenant.orgId, ruleId, {
					...Option.match(Option.fromUndefinedOr(params.group_key), {
						onNone: () => undefined,
						onSome: (group_key) => ({ groupKey: group_key }),
					}),
					...Option.match(Option.fromUndefinedOr(params.status), {
						onNone: () => undefined,
						onSome: (status) => ({ status }),
					}),
					since: st,
					until: et,
					limit: params.limit,
				})
				.pipe(
					Effect.catchTag("@maple/http/errors/AlertRuleNotFoundError", () =>
						Effect.fail(ruleNotFound(params.rule_id)),
					),
					Effect.mapError((error) =>
						error._tag === "@maple/mcp/errors/McpInvalidInputError"
							? error
							: new McpQueryError({
									message: error.message,
									pipeName: "list_alert_checks",
									cause: error,
								}),
					),
				)

			const checks = result.checks
			const count = (status: string) => Arr.filter(checks, (c) => c.status === status).length

			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.alert.rule_id": params.rule_id,
				"maple.ai.status": params.status ?? "all",
				"result.rowCount": checks.length,
			})

			return {
				ruleId: params.rule_id,
				total: checks.length,
				breached: count("breached"),
				healthy: count("healthy"),
				skipped: count("skipped"),
				noData: Arr.filter(checks, (c) => c.skipReason === "no_data").length,
				belowMinSamples: Arr.filter(checks, (c) => c.skipReason === "below_min_samples").length,
				errored: count("error"),
				transitions: Arr.filter(checks, (c) => c.incidentTransition !== "none").length,
				checks: Arr.map(checks, (c) => ({
					timestamp: c.timestamp,
					groupKey: c.groupKey,
					status: c.status,
					skipReason: c.skipReason,
					observedValue: c.observedValue,
					threshold: c.threshold,
					comparator: c.comparator,
					sampleCount: c.sampleCount,
					windowStart: c.windowStart,
					windowEnd: c.windowEnd,
					consecutiveBreaches: c.consecutiveBreaches,
					consecutiveHealthy: c.consecutiveHealthy,
					incidentId: c.incidentId,
					incidentTransition: c.incidentTransition,
					evaluationDurationMs: c.evaluationDurationMs,
					errorMessage: c.errorMessage,
					errorCategory: c.errorCategory,
				})),
				timeRange: { start: st, end: et },
				...Option.match(Option.fromUndefinedOr(params.group_key), {
					onNone: () => undefined,
					onSome: (group_key) => ({ groupKey: group_key }),
				}),
				...Option.match(Option.fromUndefinedOr(params.status), {
					onNone: () => undefined,
					onSome: (status) => ({ status }),
				}),
				limit: params.limit,
			}
		}),
		render: (output) => {
			const shown = output.checks.slice(0, SHOWN_ROWS)
			const oldestShown = shown.at(-1)
			// A full page means older checks may exist beyond it.
			const reachedLimit = output.limit !== undefined && output.total >= output.limit
			const next: Array<NextCall> = []
			if (output.errored > 0) {
				next.push(
					doc.next(
						"get_alert_rule",
						{ rule_id: output.ruleId },
						"evaluations are failing: read its last evaluation error and fix the rule's query",
					),
				)
			}
			if (output.transitions > 0) {
				next.push(
					doc.next(
						"get_incident_timeline",
						{ rule_id: output.ruleId },
						"follow up on the triggered incidents",
					),
				)
			}
			if (output.breached > 0 && output.transitions === 0) {
				next.push(
					doc.next(
						"get_alert_rule",
						{ rule_id: output.ruleId },
						"rule breached but no incident opened: check consecutiveBreachesRequired",
					),
				)
			}
			if (output.noData > 0 && output.noData === output.total) {
				next.push(
					doc.next(
						"preview_alert_rule",
						{ rule_id: output.ruleId },
						"every check had no data (the query matched nothing), so the rule is blind, not healthy: replay it with adjusted filters",
					),
				)
			} else if (output.belowMinSamples > 0) {
				next.push(
					doc.next(
						"get_alert_rule",
						{ rule_id: output.ruleId },
						"checks skipped below the minimum sample count: compare minimumSampleCount with the observed samples",
					),
				)
			}
			if (next.length === 0) {
				next.push(
					doc.next(
						"get_alert_rule",
						{ rule_id: output.ruleId },
						"review this rule's configuration",
					),
				)
			}

			return {
				title: "Alert Checks",
				scope: [
					["Rule", output.ruleId],
					[
						"Time range",
						output.timeRange ? `${output.timeRange.start} to ${output.timeRange.end}` : undefined,
					],
					["Group", output.groupKey],
					["Status", output.status],
				],
				...(output.checks.length === 0
					? {
							empty: {
								message: "No checks found for the given filters.",
								hints: [
									"Widen start_time/end_time, or drop the status and group_key filters.",
									"A disabled rule records no checks.",
								],
							},
						}
					: undefined),
				blocks:
					output.checks.length === 0
						? []
						: [
								doc.text(
									`Total: ${output.total} (${output.breached} breached, ${output.healthy} healthy, ${formatSkipped(output)}, ${output.errored} errored, ${output.transitions} incident transitions)`,
								),
								doc.table(
									[
										"Time",
										"Status",
										"Value",
										"Threshold",
										"Samples",
										"Group",
										"Transition",
										"Eval ms",
									],
									Arr.map(shown, (c) => [
										Str.slice(0, 19)(c.timestamp),
										c.status,
										c.status === "error" && c.errorMessage != null
											? truncate(c.errorMessage, 40)
											: c.status === "skipped" && c.skipReason != null
												? skipReasonLabel(c.skipReason)
												: c.observedValue != null
													? String(c.observedValue)
													: "-",
										String(c.threshold),
										String(c.sampleCount),
										truncate(c.groupKey || "all", 20),
										c.incidentTransition,
										String(c.evaluationDurationMs),
									]),
								),
							],
				...(output.checks.length > shown.length || reachedLimit
					? {
							truncation: {
								shown: shown.length,
								...(reachedLimit ? undefined : { total: output.total }),
								noun: "checks",
								...(oldestShown === undefined || output.timeRange === undefined
									? undefined
									: {
											next: doc.next(
												"list_alert_checks",
												{
													rule_id: output.ruleId,
													start_time: output.timeRange.start,
													end_time: olderPageEnd(
														shown[0]?.timestamp,
														oldestShown.timestamp,
													),
													group_key: output.groupKey,
													status: output.status,
												},
												"older checks",
											),
										}),
							},
						}
					: undefined),
				next,
			}
		},
	})
}
