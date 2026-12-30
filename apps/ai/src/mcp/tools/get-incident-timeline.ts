import { dashboardPage } from "../lib/dashboard-page"
import { McpInvalidInputError, McpQueryError, type McpToolRegistrar } from "./types"
import { Number as Num, DateTime, Effect, Option, Schema, Array as Arr, String as Str } from "effect"
import { CurrentMcpTenant } from "../tenant"
import { AlertReadModelsService } from "@maple/backend-alerting/AlertReadModelsService"
import { AlertIncidentPagesService } from "@maple/backend-alerting/AlertIncidentPagesService"
import { AlertSilencesService } from "@maple/backend-alerting/AlertSilencesService"
import { ErrorIncidentId, type AlertSilenceId, type OrgId } from "@maple/primitives"
import { ErrorIssueReadModelsService } from "@maple/backend-errors/ErrorIssueReadModelsService"
import {
	ackLabel,
	ALERT_INCIDENT_STATUSES,
	ALERT_SEVERITIES,
	formatCondition,
	parseRuleId,
} from "../lib/alert-rules"
import * as P from "../lib/params"
import { onlySloIncidents, sloIncidentNext } from "../lib/slos"
import { doc, type DocBlock } from "../lib/tool-doc"
import { orFallback } from "../lib/fallback"

const MAX_LIMIT = 200
/** Severity and group key filter in memory, so a filtered call reads this many rows first. */
const FILTERED_SCAN = 500

function formatTimestamp(iso: string | null): string | undefined {
	if (!iso) return undefined
	return Str.replace("T", " ")(Str.slice(0, 19)(iso))
}

const channelLabel = (channel: string): string =>
	channel === "email" ? "email" : channel === "push" ? "phone" : `${Str.capitalize(channel)} DM`

interface PageRow {
	readonly userId: string
	readonly name: string | null
	readonly channel: string
	readonly status: string
	readonly errorMessage?: string
}

// A queued page with an error is waiting on a retry, not stuck.
const pageStatus = ({ status, errorMessage }: PageRow): string => {
	if (status === "sent") return ""
	if (errorMessage === undefined) {
		return status === "skipped" ? " (not sent: incident acknowledged or resolved)" : ` (${status})`
	}
	if (status === "skipped") return ` (${errorMessage})`
	if (status === "queued" || status === "sending") return ` (retrying: ${errorMessage})`
	return ` (${status}: ${errorMessage})`
}

/** e.g. `Ben by email, Ben by Slack DM (failed: …)`; never the address. */
const formatPages = (pages: ReadonlyArray<PageRow>): string =>
	Arr.join(
		Arr.map(
			pages,
			(page) => `${page.name ?? page.userId} by ${channelLabel(page.channel)}${pageStatus(page)}`,
		),
		", ",
	)

/** Reasons of the silences these incidents name; one that cannot be read is left out. */
const silenceReasons = Effect.fn("McpTool.getIncidentTimeline.silenceReasons")(function* (
	orgId: OrgId,
	ids: ReadonlyArray<AlertSilenceId>,
) {
	if (ids.length === 0) return new Map<string, string>()
	const silences = yield* AlertSilencesService
	const found = yield* Effect.forEach(
		ids,
		(id) =>
			silences.get(orgId, id).pipe(
				Effect.map((silence) => [[silence.id, silence.reason] as const]),
				// The line falls back to the bare id, but a failed lookup is still recorded.
				orFallback(`alert silence ${id} reason`, () => []),
			),
		{ concurrency: 4 },
	)
	return new Map<string, string>(Arr.flatten(found))
})

/** How a held-back notification reads: still owed while `silencedAt` is set. */
function silenceLine(inc: {
	readonly silenceId?: string | null
	readonly silencedAt?: string | null
	readonly silenceReason?: string
}): string | undefined {
	if (inc.silenceId === undefined || inc.silenceId === null) return undefined
	const named =
		inc.silenceReason === undefined ? inc.silenceId : `"${inc.silenceReason}" (${inc.silenceId})`
	return inc.silencedAt === undefined || inc.silencedAt === null
		? `a page was held back earlier by silence ${named}; nothing is owed now`
		: `held back by silence ${named} since ${formatTimestamp(inc.silencedAt)}`
}

const toQueryError = (error: { readonly message: string }) =>
	new McpQueryError({ message: error.message, pipeName: "get_incident_timeline", cause: error })

/** One incident by id, as a one-row list; an unknown id is invalid input on `incident_id`. */
const oneIncident = Effect.fn("McpTool.getIncidentTimeline.oneIncident")(function* (
	orgId: OrgId,
	rawId: string,
) {
	const incidentId = yield* P.decodeResourceId("alertIncident", "incident_id")(rawId)
	const readModels = yield* AlertReadModelsService
	const incident = yield* readModels.getIncident(orgId, incidentId).pipe(
		Effect.catchTags({
			"@maple/http/errors/AlertIncidentNotFoundError": (error) =>
				errorIncidentRedirect(orgId, incidentId).pipe(
					Effect.flatMap((redirect): Effect.Effect<never, McpInvalidInputError | McpQueryError> =>
						Effect.fail(
							redirect ??
								new McpInvalidInputError({
									message: `${error.message}. list_alert_incidents lists incident ids; error-issue incidents are list_error_incidents.`,
									parameter: "incident_id",
								}),
						),
					),
				),
			"@maple/http/errors/AlertPersistenceError": (error) => Effect.fail(toQueryError(error)),
		}),
	)
	return [incident]
})

const decodeErrorIncidentId = Schema.decodeUnknownOption(ErrorIncidentId)

/** An error-issue incident's id passed here: the refusal names the tools that read it. */
const errorIncidentRedirect = Effect.fn("McpTool.getIncidentTimeline.errorIncidentRedirect")(function* (
	orgId: OrgId,
	rawId: string,
) {
	const id = decodeErrorIncidentId(rawId)
	if (Option.isNone(id)) return undefined
	const errors = yield* ErrorIssueReadModelsService
	const found = yield* errors.findIncident(orgId, id.value).pipe(Effect.mapError(toQueryError))
	if (Option.isNone(found)) return undefined
	const incident = found.value
	return new McpInvalidInputError({
		message: `${rawId} is an error-issue incident (a ${incident.reason} flare-up of issue ${incident.issueId}), not an alert-rule incident. get_incident_timeline reads alert-rule incidents only; read this one with list_error_incidents.`,
		parameter: "incident_id",
		next: [
			doc.next(
				"list_error_incidents",
				{ issue_id: incident.issueId },
				"this issue's incidents, this one included",
			),
			doc.next(
				"error_detail",
				{ issue_id: incident.issueId },
				"the error behind it, with sample traces",
			),
		],
	})
})

/** Incidents matching the list filters; severity and group key apply in memory to a bounded scan. */
const listMatching = Effect.fn("McpTool.getIncidentTimeline.listMatching")(function* (
	orgId: OrgId,
	params: {
		readonly rule_id?: string | undefined
		readonly status?: (typeof ALERT_INCIDENT_STATUSES)[number] | undefined
		readonly severity?: string | undefined
		readonly group_key?: string | undefined
		readonly limit: number
	},
) {
	const readModels = yield* AlertReadModelsService
	const ruleId = params.rule_id === undefined ? undefined : yield* parseRuleId(params.rule_id)
	const inMemoryFilter = params.severity !== undefined || params.group_key !== undefined
	const result = yield* readModels
		.listIncidents(orgId, {
			...Option.match(Option.fromUndefinedOr(ruleId), {
				onNone: () => undefined,
				onSome: (ruleId) => ({ ruleId }),
			}),
			...Option.match(Option.fromUndefinedOr(params.status), {
				onNone: () => undefined,
				onSome: (status) => ({ status }),
			}),
			limit: inMemoryFilter ? FILTERED_SCAN : Num.increment(params.limit),
		})
		.pipe(Effect.mapError(toQueryError))
	return Arr.filter(
		result.incidents,
		(i) =>
			(params.severity === undefined || i.severity === params.severity) &&
			(params.group_key === undefined || i.groupKey === params.group_key),
	)
})

export function registerGetIncidentTimelineTool(server: McpToolRegistrar) {
	server.define({
		name: "get_incident_timeline",
		title: "Incident Timeline",
		description:
			"Alert-rule incidents (not error-issue incidents) for one rule or all, with first and last trigger, last notification and resolution timestamps, and who escalation paged: the per-incident detail behind list_alert_incidents. Pass incident_id for one incident, rule_id to follow one rule over time.",
		parameters: Schema.Struct({
			incident_id: P.optionalResourceId(
				"alertIncident",
				"Only this incident (ids from list_alert_incidents); the other filters are then ignored",
			),
			rule_id: P.optionalResourceId(
				"alertRule",
				"Only incidents of this rule (ids from list_alert_rules)",
			),
			status: P.optionalOneOf(ALERT_INCIDENT_STATUSES, "Only incidents in this status"),
			severity: P.optionalOneOf(ALERT_SEVERITIES, "Only incidents with this severity"),
			group_key: P.optionalText("Only incidents with this exact group key"),
			limit: P.limit({ default: 20, max: MAX_LIMIT, noun: "incidents" }),
		}),
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Loading the incident timeline", "Building the incident timeline"],
		handler: Effect.fn("McpTool.getIncidentTimeline")(function* (params) {
			const tenant = yield* CurrentMcpTenant
			const matching =
				params.incident_id !== undefined
					? yield* oneIncident(tenant.orgId, params.incident_id)
					: yield* listMatching(tenant.orgId, params)
			const incidents = matching.slice(0, params.limit)
			// One read for every listed incident's pages.
			const pagesService = yield* AlertIncidentPagesService
			const pages = yield* pagesService
				.listPages(
					tenant.orgId,
					Arr.map(incidents, (i) => i.id),
				)
				.pipe(Effect.mapError(toQueryError))

			const reasons = yield* silenceReasons(
				tenant.orgId,
				Arr.dedupe(Arr.flatMap(incidents, (i) => (i.silenceId === null ? [] : [i.silenceId]))),
			)

			return {
				incidents: Arr.map(incidents, (i) => {
					const paged = Arr.filter(pages, (entry) => entry.incidentId === i.id)
					return {
						id: i.id,
						ruleId: i.ruleId,
						ruleName: i.ruleName,
						groupKey: i.groupKey,
						...Option.match(Option.fromUndefinedOr(i.groupLabel), {
							onNone: () => undefined,
							onSome: (groupLabel) => ({ groupLabel }),
						}),
						...Option.match(Option.fromUndefinedOr(i.labels), {
							onNone: () => undefined,
							onSome: (labels) => ({ labels }),
						}),
						signalType: i.signalType,
						severity: i.severity,
						status: i.status,
						comparator: i.comparator,
						threshold: i.threshold,
						lastObservedValue: i.lastObservedValue,
						firstTriggeredAt: i.firstTriggeredAt,
						lastTriggeredAt: i.lastTriggeredAt,
						resolvedAt: i.resolvedAt,
						lastNotifiedAt: i.lastNotifiedAt,
						silenceId: i.silenceId,
						silencedAt: i.silencedAt,
						...Option.match(Option.fromUndefinedOr(reasons.get(i.silenceId ?? "")), {
							onNone: () => undefined,
							onSome: (silenceReason) => ({ silenceReason }),
						}),
						acknowledgedAt: i.acknowledgedAt,
						acknowledgedBy: ackLabel(i),
						...(paged.length === 0
							? undefined
							: {
									pages: Arr.map(paged, (entry) => ({
										userId: entry.page.userId,
										name: entry.page.name,
										channel: entry.page.channel,
										status: entry.page.status,
										...(entry.page.errorMessage === null
											? undefined
											: { errorMessage: entry.page.errorMessage }),
										at: DateTime.formatIso(DateTime.makeUnsafe(entry.createdAt)),
									})),
								}),
					}
				}),
				total: incidents.length,
				openCount: Arr.filter(incidents, (i) => i.status === "open").length,
				resolvedCount: Arr.filter(incidents, (i) => i.status === "resolved").length,
				// One incident ignores the list filters, so they are not echoed as if applied.
				...(params.incident_id !== undefined
					? { incidentId: params.incident_id }
					: {
							...Option.match(Option.fromUndefinedOr(params.rule_id), {
								onNone: () => undefined,
								onSome: (rule_id) => ({ ruleId: rule_id }),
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
						}),
				limit: params.limit,
				hasMore: matching.length > params.limit,
			}
		}),
		render: (output) => {
			const blocks: Array<DocBlock> = []
			if (output.incidents.length > 0) {
				blocks.push(
					doc.text(
						`${output.hasMore === true ? "Listed" : "Total"}: ${output.total} (${output.openCount} open, ${output.resolvedCount} resolved)`,
					),
				)
			}
			for (const inc of output.incidents) {
				blocks.push(
					doc.heading(`${inc.ruleName} (${inc.status})`),
					doc.fields([
						["Status", inc.status],
						["Severity", inc.severity],
						["Signal type", inc.signalType],
						["Group", inc.groupLabel ?? inc.groupKey ?? undefined],
						["Condition", `value ${formatCondition(inc)}`],
						[
							"Last observed value",
							inc.lastObservedValue != null ? String(inc.lastObservedValue) : "-",
						],
						["First triggered", formatTimestamp(inc.firstTriggeredAt)],
						["Last triggered", formatTimestamp(inc.lastTriggeredAt)],
						["Resolved at", formatTimestamp(inc.resolvedAt)],
						["Last notified", formatTimestamp(inc.lastNotifiedAt)],
						[
							"Acknowledged",
							inc.acknowledgedAt == null
								? undefined
								: `${formatTimestamp(inc.acknowledgedAt)} by ${inc.acknowledgedBy ?? "someone"}`,
						],
						[
							"Paged",
							Option.getOrUndefined(
								Option.map(Option.fromUndefinedOr(inc.pages), (pages) => formatPages(pages)),
							),
						],
						["Notifications", silenceLine(inc)],
						["Incident ID", inc.id],
						["Rule ID", inc.ruleId],
					]),
				)
			}

			const open = Arr.filter(output.incidents, (inc) => inc.status === "open")
			const openGroups = [
				...new Set(Arr.flatMap(open, (inc) => (inc.groupKey ? [inc.groupKey] : []))),
			].slice(0, 3)
			const limit = output.limit ?? 0
			const scanNotice =
				output.severity !== undefined || output.groupKey !== undefined
					? `severity and group_key are applied to the ${FILTERED_SCAN} most recent incidents${output.ruleId === undefined ? "" : " of this rule"}; older matches are not returned.`
					: undefined
			return {
				title: "Incident Timeline",
				page:
					output.incidentId === undefined
						? undefined
						: Option.getOrUndefined(
								Option.map(Arr.head(output.incidents), ({ id }) =>
									dashboardPage(["alerts", "incidents", id]),
								),
							),
				scope: [
					["Incident", output.incidentId],
					["Rule", output.ruleId],
					["Status", output.status],
					["Severity", output.severity],
					["Group", output.groupKey],
				],
				...Option.match(Option.fromUndefinedOr(scanNotice), {
					onNone: () => undefined,
					onSome: (scanNotice) => ({ notices: [scanNotice] }),
				}),
				...(output.incidents.length === 0
					? {
							empty: {
								message: "No incidents found matching the given filters.",
								hints: [
									"Drop the rule_id, status, severity or group_key filter.",
									...(scanNotice === undefined
										? []
										: [
												"Add rule_id or status to reach older incidents than the scanned window covers.",
											]),
								],
							},
						}
					: undefined),
				blocks,
				...(output.hasMore === true
					? {
							truncation: {
								shown: output.incidents.length,
								noun: "incidents",
								...(limit < MAX_LIMIT
									? {
											next: doc.next(
												"get_incident_timeline",
												{
													rule_id: output.ruleId,
													status: output.status,
													severity: output.severity,
													group_key: output.groupKey,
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
					...Arr.map(openGroups, (groupKey) =>
						doc.next(
							"list_alert_incidents",
							{ group_key: groupKey },
							"see related alert incidents",
						),
					),
					...(open.length > 0
						? [doc.next("find_errors", {}, "search for recent errors related to open incidents")]
						: []),
					...(open.length === 0 && !onlySloIncidents(output.incidents)
						? [doc.next("list_alert_rules", {}, "review alert configuration")]
						: []),
					...sloIncidentNext(output.incidents),
					...(Arr.some(output.incidents, (i) => i.signalType === "uptime")
						? [doc.next("list_uptime_monitors", {}, "the uptime monitors behind these incidents")]
						: []),
				],
			}
		},
	})
}
