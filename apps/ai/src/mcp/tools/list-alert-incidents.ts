import { McpQueryError, type McpToolRegistrar } from "./types"
import { truncate, untrustedName } from "../lib/format"
import { Number as Num, Clock, Effect, Schema, Array as Arr, String as Str, Option } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { AlertReadModelsService } from "@maple/backend-alerting/AlertReadModelsService"
import { ackLabel, ALERT_INCIDENT_STATUSES, ALERT_SEVERITIES, formatCondition } from "../lib/alert-rules"
import * as P from "../lib/params"
import { onlySloIncidents, sloIncidentNext } from "../lib/slos"
import { doc } from "../lib/tool-doc"
import { parseWarehouseDateTime } from "@maple/query-engine"

const MAX_LIMIT = 200
/** Severity and group key filter in memory, so a filtered call reads this many rows first. */
const FILTERED_SCAN = 500
/** The resolved incidents read for that count: when all of them come back, the count is a floor. */
const RECENT_SCAN = 100
/** status=open also counts incidents resolved this recently, so a just-cleared alert is not "nothing". */
const RECENTLY_RESOLVED_HOURS = 24

export function registerListAlertIncidentsTool(server: McpToolRegistrar) {
	server.define({
		name: "list_alert_incidents",
		title: "List Alert Incidents",
		description:
			"Alert incidents: alert-rule breaches, open and resolved, with severity, group, condition and last observed value (flare-ups of an error issue are list_error_incidents). For one rule's trigger, notify and resolve timestamps use get_incident_timeline.",
		parameters: Schema.Struct({
			status: P.optionalOneOf(ALERT_INCIDENT_STATUSES, "Only incidents in this status"),
			severity: P.optionalOneOf(ALERT_SEVERITIES, "Only incidents with this severity"),
			group_key: P.optionalText("Only incidents with this exact group key"),
			acknowledged: P.optionalFlag(
				"true: open incidents someone acknowledged; false: open incidents nobody has. Implies status=open",
			),
			limit: P.limit({ default: 50, max: MAX_LIMIT, noun: "incidents" }),
		}),
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Listing alert incidents", "Checking recent alerts"],
		handler: Effect.fn("McpTool.listAlertIncidents")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const readModels = yield* AlertReadModelsService

			const inMemoryFilter = params.severity !== undefined || params.group_key !== undefined
			const result = yield* readModels
				.listIncidents(tenant.orgId, {
					...Option.match(Option.fromUndefinedOr(params.status), {
						onNone: () => undefined,
						onSome: (status) => ({ status }),
					}),
					...Option.match(Option.fromUndefinedOr(params.acknowledged), {
						onNone: () => undefined,
						onSome: (acknowledged) => ({ acknowledged }),
					}),
					limit: inMemoryFilter ? FILTERED_SCAN : Num.increment(params.limit),
				})
				.pipe(
					Effect.mapError(
						(error) =>
							new McpQueryError({
								message: error.message,
								pipeName: "list_alert_incidents",
								cause: error,
							}),
					),
				)

			const matching = Arr.filter(
				result.incidents,
				(i) =>
					(params.severity === undefined || i.severity === params.severity) &&
					(params.group_key === undefined || i.groupKey === params.group_key),
			)
			const incidents = matching.slice(0, params.limit)

			const openCount = Arr.filter(incidents, (i) => i.status === "open").length
			const resolvedCount = Arr.filter(incidents, (i) => i.status === "resolved").length

			const recentlyResolved =
				params.status === "open"
					? yield* readModels
							.listIncidents(tenant.orgId, { status: "resolved", limit: RECENT_SCAN })
							.pipe(
								Effect.flatMap((resolved) =>
									Clock.currentTimeMillis.pipe(
										Effect.map((now) => {
											const cutoff = Num.subtract(
												now,
												Num.multiply(RECENTLY_RESOLVED_HOURS, 3_600_000),
											)
											const count = Arr.filter(
												resolved.incidents,
												(i) =>
													i.resolvedAt !== null &&
													parseWarehouseDateTime(i.resolvedAt) >= cutoff &&
													(params.severity === undefined ||
														i.severity === params.severity) &&
													(params.group_key === undefined ||
														i.groupKey === params.group_key),
											).length
											return {
												count,
												isFloor: resolved.incidents.length === RECENT_SCAN,
											}
										}),
									),
								),
								// A best-effort hint: failing to read it never fails the open list.
								Effect.orElseSucceed(() => undefined),
							)
					: undefined

			yield* Effect.annotateCurrentSpan({
				orgId: tenant.orgId,
				"maple.ai.status": params.status ?? "all",
				"maple.ai.severity": params.severity ?? "all",
				"result.rowCount": incidents.length,
			})

			return {
				incidents: Arr.map(incidents, (i) => ({
					id: i.id,
					ruleId: i.ruleId,
					ruleName: i.ruleName,
					groupKey: i.groupKey,
					signalType: i.signalType,
					severity: i.severity,
					status: i.status,
					holdReason: i.holdReason,
					heldSince: i.heldSince,
					acknowledgedAt: i.acknowledgedAt,
					acknowledgedBy: ackLabel(i),
					threshold: i.threshold,
					comparator: i.comparator,
					firstTriggeredAt: i.firstTriggeredAt,
					resolvedAt: i.resolvedAt,
					lastObservedValue: i.lastObservedValue,
					...Option.match(Option.fromUndefinedOr(i.anomalyIncidentId), {
						onNone: () => undefined,
						onSome: (anomalyIncidentId) => ({ anomalyIncidentId }),
					}),
					...Option.match(Option.fromUndefinedOr(i.groupLabel), {
						onNone: () => undefined,
						onSome: (groupLabel) => ({ groupLabel }),
					}),
					...Option.match(Option.fromUndefinedOr(i.labels), {
						onNone: () => undefined,
						onSome: (labels) => ({ labels }),
					}),
				})),
				total: incidents.length,
				openCount,
				resolvedCount,
				...Option.match(Option.fromUndefinedOr(recentlyResolved), {
					onNone: () => undefined,
					onSome: ({ count, isFloor }) => ({
						recentlyResolvedCount: count,
						...(isFloor ? { recentlyResolvedIsLowerBound: true } : undefined),
					}),
				}),
				...Option.match(Option.fromUndefinedOr(params.status), {
					onNone: () => undefined,
					onSome: (status) => ({ status }),
				}),
				...Option.match(Option.fromUndefinedOr(params.severity), {
					onNone: () => undefined,
					onSome: (severity) => ({ severity }),
				}),
				...Option.match(Option.fromUndefinedOr(params.group_key), {
					onNone: () => undefined,
					onSome: (group_key) => ({ groupKey: group_key }),
				}),
				...Option.match(Option.fromUndefinedOr(params.acknowledged), {
					onNone: () => undefined,
					onSome: (acknowledged) => ({ acknowledged }),
				}),
				limit: params.limit,
				hasMore: matching.length > params.limit,
			}
		}),
		render: (output) => {
			const openIncidents = Arr.filter(output.incidents, (i) => i.status === "open").slice(0, 3)
			const limit = output.limit ?? 0
			const scanNotice =
				output.severity !== undefined || output.groupKey !== undefined
					? `severity and group_key are applied to the ${FILTERED_SCAN} most recent incidents; older matches are not returned.`
					: undefined
			const recent = output.recentlyResolvedCount ?? 0
			const recentNote =
				output.recentlyResolvedCount === undefined
					? undefined
					: `${output.recentlyResolvedIsLowerBound === true ? `At least ${recent}` : recent} resolved in the last ${RECENTLY_RESOLVED_HOURS}h.`
			const recentNext =
				recent > 0
					? [
							doc.next(
								"list_alert_incidents",
								{ status: "resolved", severity: output.severity, group_key: output.groupKey },
								"the recently resolved incidents",
							),
						]
					: []
			return {
				title: "Alert Incidents",
				scope: [
					["Status", output.status],
					["Severity", output.severity],
					["Group", output.groupKey],
					[
						"Acknowledged",
						Option.getOrUndefined(
							Option.map(Option.fromUndefinedOr(output.acknowledged), (acknowledged) =>
								acknowledged ? "yes" : "no",
							),
						),
					],
				],
				...Option.match(Option.fromUndefinedOr(scanNotice), {
					onNone: () => undefined,
					onSome: (scanNotice) => ({ notices: [scanNotice] }),
				}),
				...(output.incidents.length === 0
					? {
							empty: {
								message:
									recentNote === undefined
										? "No alert incidents found."
										: `No open alert incidents. ${recentNote}`,
								hints: [
									"Drop the status, severity or group_key filter, or review rules with list_alert_rules.",
									...(scanNotice === undefined
										? []
										: [
												"Narrow with status, or use get_incident_timeline with rule_id, to reach older incidents.",
											]),
								],
							},
						}
					: undefined),
				blocks:
					output.incidents.length === 0
						? []
						: [
								doc.text(
									`${output.hasMore === true ? "Listed" : "Total"}: ${output.total} (${output.openCount} open, ${output.resolvedCount} resolved)${recentNote === undefined ? "" : `. ${recentNote}`}`,
								),
								doc.table(
									[
										"Rule",
										"Severity",
										"Status",
										"Group",
										"Signal",
										"Condition",
										"Value",
										"Triggered",
										"Incident ID",
									],
									Arr.map(output.incidents, (i) => [
										truncate(i.ruleName, 30),
										i.severity,
										i.holdReason != null
											? `open (waiting on data: ${i.holdReason})`
											: i.acknowledgedAt != null
												? `open (acknowledged by ${i.acknowledgedBy ?? "someone"})`
												: i.status,
										i.groupLabel ?? i.groupKey ?? "all",
										i.signalType,
										formatCondition(i),
										i.lastObservedValue != null ? String(i.lastObservedValue) : "-",
										Str.slice(0, 19)(i.firstTriggeredAt),
										i.id,
									]),
								),
							],
				...(output.hasMore === true
					? {
							truncation: {
								shown: output.incidents.length,
								noun: "incidents",
								...(limit < MAX_LIMIT
									? {
											next: doc.next(
												"list_alert_incidents",
												{
													status: output.status,
													severity: output.severity,
													group_key: output.groupKey,
													acknowledged: output.acknowledged,
													limit: MAX_LIMIT,
												},
												"more incidents",
											),
										}
									: undefined),
							},
						}
					: undefined),
				next: [
					...recentNext,
					...(openIncidents.length > 0
						? Arr.map(openIncidents, (i) =>
								doc.next(
									"get_incident_timeline",
									{ incident_id: i.id },
									`the timeline of "${untrustedName(i.ruleName, 60)}"${i.groupKey ? `, group ${untrustedName(i.groupLabel ?? i.groupKey, 60)}` : ""}`,
								),
							)
						: onlySloIncidents(output.incidents)
							? []
							: [doc.next("list_alert_rules", {}, "review alert configuration")]),
					...sloIncidentNext(output.incidents),
					// Uptime incidents come from monitors, whose rules list_alert_rules hides.
					...(Arr.some(output.incidents, (i) => i.signalType === "uptime")
						? [doc.next("list_uptime_monitors", {}, "the uptime monitors behind these incidents")]
						: []),
				],
			}
		},
	})
}
