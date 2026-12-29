import { dashboardPage } from "../lib/dashboard-page"
import { McpInvalidInputError, type McpToolRegistrar } from "./types"
import { CurrentMcpTenant } from "../tenant"
import {
	formatDurationFromMs,
	formatNumber,
	logAttributeLines,
	toSecondTimestamp,
	truncate,
	untrustedText,
} from "../lib/format"
import { warehouseToMcpHandlers } from "../lib/map-warehouse-error"
import * as P from "../lib/params"
import { doc, type DocBlock } from "../lib/tool-doc"
import { bucketLabels, PARTIAL_BUCKET_NOTE } from "../lib/format-query-result"
import {
	Number as Num,
	Effect,
	Option,
	Order,
	Schema,
	Array as Arr,
	Record as Rec,
	String as Str,
} from "effect"
import { ErrorDetailOutput } from "@maple/mcp-outputs"
import { ErrorIssueId } from "@maple/domain/http"
import { formatWarehouseDateTime, parseWarehouseDateTime } from "@maple/query-engine"
import { errorDetail } from "@maple/query-engine/observability"
import { provideWarehouseExecutorFromTenant } from "@maple/backend-core/warehouse/WarehouseQueryService"
import { ErrorIssueWorkflowService } from "@maple/backend-errors/ErrorIssueWorkflowService"
import { persistenceFailed } from "./error-issue-shared"

const WINDOW = P.timeWindow({ defaultHours: 6 })

/** How far back a fingerprint is looked up when no window is given, to find its last occurrence. */
const ANCHOR_LOOKBACK_MS = Num.multiply(Num.multiply(Num.multiply(Num.multiply(30, 24), 60), 60), 1000)

const HOUR_MS = 3_600_000

/** How many of an issue's other fingerprints are tried when its own one has no occurrence. */
const MAX_OTHER_READS = 5

/** Latest last occurrence first. */
const newestFirst = Order.flip(
	Order.mapInput(
		Order.String,
		(read: { readonly summary?: { readonly lastSeen: string } }) => read.summary?.lastSeen ?? "",
	),
)

/**
 * A FingerprintHash is a ClickHouse UInt64 rendered as a decimal string. An issue id is a
 * Postgres UUID, a different identity space; this tool accepts either and resolves the issue
 * to its fingerprint, because agents kept calling it with the id list_error_issues showed.
 */
const isFingerprintHash = (value: string): boolean => /^\d{1,20}$/.test(value)
const isUuid = (value: string): boolean =>
	/^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i.test(value)

const notAWarehouseError = (value: string, kind: string, parameter: string): McpInvalidInputError =>
	kind === "alert"
		? new McpInvalidInputError({
				message: `'${value}' is an alert issue, not an exception fingerprint: alerts have no sample traces here. Use list_alert_incidents to find its incident and get_incident_timeline for the timeline.`,
				parameter,
				example: "list_alert_incidents",
			})
		: new McpInvalidInputError({
				message: `'${value}' is a ${kind} issue (raised by a third-party webhook), not an exception fingerprint, so there are no sample traces. Use list_error_issue_events for its history.`,
				parameter,
			})

/** A cut-down UUID (`0198a2b3`, `0198a2b3-4c5d`): the prefix the web UI or a chat message shows. */
const isShortIssueId = (value: string): boolean =>
	value.length < 36 && /^[0-9a-f]{8}(-[0-9a-f-]*)?$/i.test(value) && !/^\d+$/.test(value)

const shortIssueId = (value: string, parameter: string): McpInvalidInputError =>
	new McpInvalidInputError({
		message: `'${value}' looks like the start of an issue id. Issue tools need the full 36-character UUID (or its REST id, iss_…): list_error_issues lists them; find_errors gives a decimal fingerprint you can pass as fingerprint instead.`,
		parameter,
		example: "list_error_issues",
	})

const rejectNonFingerprint = (rawFingerprint: string): McpInvalidInputError => {
	if (isShortIssueId(rawFingerprint)) return shortIssueId(rawFingerprint, "fingerprint")
	if (Str.startsWith("alert:")(rawFingerprint))
		return notAWarehouseError(rawFingerprint, "alert", "fingerprint")
	if (/^[a-z][a-z0-9_-]*:/i.test(rawFingerprint))
		return notAWarehouseError(rawFingerprint, "integration", "fingerprint")
	return new McpInvalidInputError({
		message:
			`Invalid fingerprint: '${rawFingerprint}'. A fingerprint is a decimal number (a UInt64 hash), e.g. "11640295108927840024", not hex. ` +
			`Pass a full issue UUID from list_error_issues as issue_id instead; find_errors lists errors with their fingerprint.`,
		parameter: "fingerprint",
		example: 'error_detail fingerprint="11640295108927840024"',
	})
}

const decodeIssueId = Schema.decodeUnknownEffect(ErrorIssueId)

/** The fingerprint to read, from `fingerprint`, or from `issue_id` (or a UUID passed as fingerprint). */
const resolveTarget = Effect.fn("McpErrorDetail.resolveTarget")(function* (params: {
	readonly fingerprint?: string | undefined
	readonly issue_id?: string | undefined
}) {
	const rawFingerprint = params.fingerprint?.trim() ?? ""
	const rawIssue = params.issue_id?.trim() || (isUuid(rawFingerprint) ? rawFingerprint : "")
	if (rawIssue !== "") {
		const parameter = params.issue_id?.trim() ? "issue_id" : "fingerprint"
		if (isShortIssueId(rawIssue)) return yield* shortIssueId(rawIssue, parameter)
		const issueId = yield* decodeIssueId(
			Option.getOrElse(P.internalIdOf("errorIssue", rawIssue), () => rawIssue),
		).pipe(
			Effect.mapError(
				() =>
					new McpInvalidInputError({
						message: `Invalid issue_id '${rawIssue}': an issue id is the full UUID from list_error_issues, or its REST id (iss_…).`,
						parameter,
					}),
			),
		)
		const tenant = yield* CurrentMcpTenant
		const workflow = yield* ErrorIssueWorkflowService
		const issue = yield* workflow.requireIssue(tenant.orgId, issueId).pipe(
			Effect.catchTags({
				"@maple/http/errors/ErrorIssueNotFoundError": () =>
					Effect.fail(
						new McpInvalidInputError({
							message: `No error issue with id '${rawIssue}' in this org. A UUID is read as an issue id from list_error_issues; a fingerprint is a decimal number from find_errors.`,
							parameter,
						}),
					),
				"@maple/http/errors/ErrorPersistenceError": persistenceFailed("error_detail"),
			}),
		)
		if (issue.kind !== "error" || !isFingerprintHash(issue.fingerprintHash))
			return yield* notAWarehouseError(
				rawIssue,
				issue.kind === "error" ? "integration" : issue.kind,
				parameter,
			)
		const owned = yield* workflow.fingerprintHashesOf(tenant.orgId, issue).pipe(
			Effect.catchTags({
				"@maple/http/errors/ErrorPersistenceError": persistenceFailed("error_detail"),
			}),
		)
		return {
			fingerprint: issue.fingerprintHash,
			issueId: rawIssue,
			lastSeenMs: issue.lastSeenAt,
			otherFingerprints: Arr.filter(
				owned,
				(hash) => hash !== issue.fingerprintHash && isFingerprintHash(hash),
			),
		}
	}
	if (rawFingerprint === "")
		return yield* new McpInvalidInputError({
			message:
				"Pass `fingerprint` (a decimal UInt64 from find_errors) or `issue_id` (a UUID from list_error_issues).",
			parameter: "fingerprint",
			example: 'error_detail fingerprint="11640295108927840024"',
		})
	if (!isFingerprintHash(rawFingerprint)) return yield* rejectNonFingerprint(rawFingerprint)
	return {
		fingerprint: rawFingerprint,
		issueId: undefined,
		lastSeenMs: undefined,
		otherFingerprints: [],
	}
})

type Output = typeof ErrorDetailOutput.Type
type Trace = Output["traces"][number]

const NO_EXCEPTION =
	"no exception recorded: the span set status Error without an exception event or status message"

const errorIdentityLine = (error: NonNullable<Output["error"]>): string => {
	const detail = error.message === "" ? "" : `: ${untrustedText(error.message, 120)}`
	const service = error.serviceName === "" ? "" : ` (${error.serviceName})`
	return `${error.label || error.exceptionType || "Error"}${detail}${service}`
}

/** Routes (or span names) the sampled occurrences failed on, most frequent first. */
const topRoutes = (traces: ReadonlyArray<Trace>): string => {
	const counts = new Map<string, number>()
	for (const trace of traces) {
		const span = trace.errorSpan
		if (span === undefined) continue
		const attrs = span.attributes
		const route = attrs["http.route"] ?? span.name
		const key = Arr.join(
			Arr.filter(
				[attrs["http.request.method"], route, attrs["http.response.status_code"]],
				(part): part is string => part !== undefined && part !== "",
			),
			" ",
		)
		if (key !== "") counts.set(key, Num.increment(counts.get(key) ?? 0))
	}
	return Arr.join(
		Arr.map(
			[...counts.entries()].sort((a, b) => Num.subtract(b[1], a[1])).slice(0, 3),
			([route, n]) => `${route} (${n})`,
		),
		", ",
	)
}

const summaryBlock = (output: Output): DocBlock | undefined => {
	const summary = output.summary
	const error = output.error
	if (summary === undefined && error === undefined) return undefined
	const extraServices =
		summary === undefined ? 0 : Num.subtract(summary.serviceCount, summary.services.length)
	const routes = topRoutes(output.traces)
	return doc.fields([
		[
			"Exception",
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(error), (error) => error.exceptionType || "none recorded"),
			),
		],
		[
			"Message",
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(error), (error) =>
					untrustedText(error.message || NO_EXCEPTION, 400),
				),
			),
		],
		[
			"Services",
			summary === undefined
				? error?.serviceName || undefined
				: `${Arr.join(summary.services, ", ")}${extraServices > 0 ? ` (+${extraServices} more)` : ""}`,
		],
		[
			"Occurrences",
			Option.getOrUndefined(
				Option.map(
					Option.fromUndefinedOr(summary),
					(summary) =>
						`${formatNumber(summary.occurrences)} between ${summary.timeRange.start} and ${summary.timeRange.end}`,
				),
			),
		],
		[
			"Without exception",
			summary === undefined || summary.noExceptionCount === 0
				? undefined
				: `${formatNumber(summary.noExceptionCount)} of ${formatNumber(summary.occurrences)}`,
		],
		["First seen", summary?.firstSeen],
		["Last seen", summary?.lastSeen],
		["Top routes", routes === "" ? undefined : `${routes} (in ${output.traces.length} samples)`],
	])
}

const traceBlocks =
	(fallbackMessage: string) =>
	(trace: Trace, index: number): Array<DocBlock> => {
		const span = trace.errorSpan
		const message = (span?.statusMessage ?? "") || trace.errorMessage || fallbackMessage || NO_EXCEPTION
		const blocks: Array<DocBlock> = [
			doc.heading(`Trace ${Num.increment(index)}: ${trace.traceId}`),
			doc.fields([
				["Root span", trace.rootSpanName],
				["Duration", formatDurationFromMs(trace.durationMs)],
				["Spans", trace.spanCount],
				["Services", Arr.join(trace.services, ", ")],
				["Time", trace.startTime],
				// The span this fingerprint's occurrence belongs to: a trace usually carries other
				// failing spans (the callers the error propagated through), and those are not it.
				[
					"Error span (this fingerprint)",
					Option.getOrUndefined(
						Option.map(
							Option.fromUndefinedOr(span),
							(span) => `${span.name} (${span.serviceName}) span=${span.spanId}`,
						),
					),
				],
				["Error", untrustedText(message, 160)],
			]),
		]
		const attrs = Rec.toEntries(span?.attributes ?? {})
		const telemetry = [
			...(attrs.length === 0
				? []
				: [
						`Error span attributes: {${Arr.join(
							Arr.map(attrs, ([k, v]) => `${untrustedText(k, 60)}=${untrustedText(v, 60)}`),
							", ",
						)}}`,
					]),
			...(trace.logs.length === 0
				? []
				: [
						`Logs (${trace.logs.length}, error-level first):`,
						...Arr.map(trace.logs, (log) => {
							const time = Str.split(" ")(log.timestamp)[1] ?? log.timestamp
							return `  ${time} [${Str.padEnd(5)(log.severityText)}] ${untrustedText(log.body, 90)}${logAttributeLines(log.keyAttributes, "      ")}`
						}),
					]),
		]
		if (telemetry.length > 0) blocks.push(doc.untrusted(Arr.join(telemetry, "\n")))
		return blocks
	}

/** Occurrences not recorded on a span: no trace was sampled for them, so their error row is shown. */
const spanlessBlocks = (output: Output): Array<DocBlock> => {
	const occurrences = output.spanlessOccurrences ?? []
	if (occurrences.length === 0) return []
	return [
		doc.heading(`Occurrences with no span: ${occurrences.length}`),
		doc.text(
			"Recorded without a span (an exception on a log record, for one), so there is no failing span or duration to show. A trace id is listed when the record carried one.",
		),
		doc.table(
			["Time", "Service", "Exception", "Message", "Trace"],
			Arr.map(occurrences, (occurrence) => [
				occurrence.timestamp,
				occurrence.serviceName,
				truncate(occurrence.exceptionType || occurrence.label, 40),
				untrustedText(occurrence.message, 120),
				occurrence.traceId ?? "",
			]),
		),
	]
}

const relatedBlocks = (output: Output): Array<DocBlock> => {
	const related = output.related ?? []
	if (related.length === 0) return []
	return [
		doc.heading("Also failing in these traces"),
		doc.text(
			"Fingerprints raised in the same sampled traces. One that appears in every trace is usually the same failure counted twice (a wrapper and its cause).",
		),
		doc.table(
			["Fingerprint", "Error", "Service", "Traces"],
			Arr.map(related, (r) => [
				r.fingerprintHash,
				truncate(r.label, 60),
				r.serviceName,
				`${r.traces} of ${output.traces.length}`,
			]),
		),
	]
}

export function registerErrorDetailTool(server: McpToolRegistrar) {
	server.define({
		name: "error_detail",
		title: "Error Detail",
		description:
			"Sample traces (failing span, correlated logs with their cause attributes such as log.error and exception.*) and a summary for one error, by `fingerprint` (decimal UInt64 from find_errors) or `issue_id` (UUID from list_error_issues). With `issue_id`, an issue whose own fingerprint has no occurrence is read by the others it owns. Without start_time/end_time it counts the last 30 days and samples the 6 hours before the last occurrence. Use inspect_trace on a trace_id for the full span tree.",
		parameters: Schema.Struct({
			fingerprint: P.optionalText(
				'The error FingerprintHash from find_errors or list_error_issues: a decimal UInt64 string, e.g. "11640295108927840024".',
			),
			issue_id: P.optionalText(
				"An error issue id from list_error_issues (its UUID or its REST id, iss_…), instead of fingerprint.",
			),
			...WINDOW.fields,
			start_time: WINDOW.fields.start_time.annotate({
				description: `Start of the window, ${P.WINDOW_BOUND_FORMAT}. Omit both bounds to anchor on the error's last occurrence in the past 30 days.`,
			}),
			service: P.service(),
			include_timeseries: P.optionalFlag(
				"Include error count over time to see if the error is trending up or down",
			),
			limit: P.limit({ default: 5, max: 20, noun: "sample traces" }),
		}),
		aliases: { ...P.SERVICE_ALIASES, fingerprint_hash: "fingerprint" },
		untrustedOutput: true,
		hints: { readOnly: true },
		permission: "telemetry:read",
		phrases: ["Reading error details", "Looking into an error"],
		handler: Effect.fn("McpTool.errorDetail")(function* (params) {
			const target = yield* resolveTarget(params)
			const { st, et } = yield* WINDOW.resolve(params, "error_detail")
			const tenant = yield* CurrentMcpTenant
			// No window given: read the error's last 30 days and sample around its last occurrence. An
			// issue quiet for longer than that is read up to when it was last seen.
			const etMs = parseWarehouseDateTime(et)
			const quiet =
				target.lastSeenMs !== undefined && Num.subtract(etMs, target.lastSeenMs) > ANCHOR_LOOKBACK_MS
			const anchorEndMs =
				quiet && target.lastSeenMs !== undefined ? Num.sum(target.lastSeenMs, HOUR_MS) : etMs
			const anchorWithin =
				params.start_time === undefined && params.end_time === undefined
					? {
							startTime: formatWarehouseDateTime(Num.subtract(anchorEndMs, ANCHOR_LOOKBACK_MS)),
							endTime: quiet ? formatWarehouseDateTime(anchorEndMs) : et,
						}
					: undefined

			const read = (fingerprint: string) =>
				errorDetail({
					fingerprintHash: fingerprint,
					timeRange: { startTime: st, endTime: et },
					...Option.match(Option.fromUndefinedOr(anchorWithin), {
						onNone: () => undefined,
						onSome: (anchorWithin) => ({ anchorWithin }),
					}),
					...Option.match(Option.fromUndefinedOr(params.service), {
						onNone: () => undefined,
						onSome: (service) => ({ service }),
					}),
					includeTimeseries: params.include_timeseries ?? false,
					limit: params.limit,
				}).pipe(
					provideWarehouseExecutorFromTenant(tenant),
					Effect.catchTags(warehouseToMcpHandlers("error_detail_traces")),
				)

			// A merged or re-keyed issue can have every event under another of its fingerprints.
			const own = yield* read(target.fingerprint)
			const elsewhere =
				own.summary === undefined && own.traces.length === 0
					? yield* Effect.forEach(Arr.take(target.otherFingerprints, MAX_OTHER_READS), read, {
							concurrency: MAX_OTHER_READS,
						})
					: []
			const result = Option.getOrElse(
				Arr.head(
					Arr.sort(
						Arr.filter(elsewhere, (r) => r.summary !== undefined || r.traces.length > 0),
						newestFirst,
					),
				),
				() => own,
			)
			const otherFingerprints = Arr.filter(
				[target.fingerprint, ...target.otherFingerprints],
				(hash) => hash !== result.fingerprintHash,
			)

			const summary = result.summary
			return {
				timeRange: { start: result.timeRange.startTime, end: result.timeRange.endTime },
				fingerprintHash: result.fingerprintHash,
				...Option.match(Option.fromUndefinedOr(target.issueId), {
					onNone: () => undefined,
					onSome: (issueId) => ({ issueId }),
				}),
				...(otherFingerprints.length === 0 ? undefined : { otherFingerprints }),
				...Option.match(Option.fromUndefinedOr(result.error), {
					onNone: () => undefined,
					onSome: (error) => ({ error }),
				}),
				...Option.match(Option.fromUndefinedOr(summary), {
					onNone: () => undefined,
					onSome: (summary) => ({
						summary: {
							timeRange: {
								start: summary.timeRange.startTime,
								end: summary.timeRange.endTime,
							},
							occurrences: summary.occurrences,
							firstSeen: summary.firstSeen,
							lastSeen: summary.lastSeen,
							services: summary.services,
							serviceCount: summary.serviceCount,
							noExceptionCount: summary.noExceptionCount,
						},
					}),
				}),
				...(result.anchored === true ? { anchored: true } : undefined),
				...(result.related === undefined || result.related.length === 0
					? undefined
					: { related: result.related }),
				traces: Arr.map(result.traces, (t) => ({
					traceId: t.traceId,
					rootSpanName: t.rootSpanName,
					durationMs: t.durationMs,
					spanCount: t.spanCount,
					services: t.services,
					startTime: t.startTime,
					...(t.errorMessage ? { errorMessage: t.errorMessage } : undefined),
					...Option.match(Option.fromUndefinedOr(t.errorSpan), {
						onNone: () => undefined,
						onSome: (errorSpan) => ({ errorSpan }),
					}),
					logs: t.logs,
				})),
				...Option.match(Option.fromUndefinedOr(result.spanlessOccurrences), {
					onNone: () => undefined,
					onSome: (spanlessOccurrences) => ({ spanlessOccurrences }),
				}),
				...Option.match(Option.fromUndefinedOr(result.timeseries), {
					onNone: () => undefined,
					onSome: (timeseries) => ({ timeseries }),
				}),
				...Option.match(Option.fromUndefinedOr(params.service), {
					onNone: () => undefined,
					onSome: (service) => ({ service }),
				}),
			}
		}),
		render: (output) => {
			const window = `${output.timeRange.start} to ${output.timeRange.end}`
			const scope: ReadonlyArray<readonly [string, string | undefined]> = [
				[
					"Error",
					Option.getOrUndefined(
						Option.map(Option.fromUndefinedOr(output.error), (error) => errorIdentityLine(error)),
					),
				],
				["Issue", output.issueId],
				[
					"Sample window",
					output.anchored === true ? `${window} (ending at the last occurrence)` : window,
				],
				["Service", output.service],
			]
			const title = `Error Detail: fingerprint ${output.fingerprintHash}`
			// The dashboard opens an issue by its UUID; the caller may have sent the REST id.
			const page = Option.fromUndefinedOr(output.issueId).pipe(
				Option.flatMap((raw) => P.internalIdOf("errorIssue", raw)),
				Option.map((id) =>
					dashboardPage(["errors", "issues", id], {
						startTime: output.timeRange.start,
						endTime: output.timeRange.end,
					}),
				),
				Option.getOrUndefined,
			)
			// The issue's other fingerprints are not in this read; say so, and how to read them.
			const others = output.otherFingerprints ?? []
			const otherNote =
				others.length === 0
					? []
					: [
							doc.text(
								`This issue also owns ${others.length} other fingerprint${others.length === 1 ? "" : "s"} (merged in, or re-keyed by a fingerprint version bump: ${Arr.join(others, ", ")}) that this read does not cover; read each with error_detail fingerprint=<hash>.`,
							),
						]
			const otherNext = Arr.map(others.slice(0, 3), (fingerprint) =>
				doc.next("error_detail", { fingerprint }, "another fingerprint this issue owns"),
			)
			const summary = summaryBlock(output)
			// The service the error belongs to, so the log search is not an org-wide `service=""`.
			const logService =
				output.service ||
				output.error?.serviceName ||
				output.traces.find((t) => t.errorSpan !== undefined)?.errorSpan?.serviceName ||
				undefined
			const logSearch = doc.next(
				"search_logs",
				{
					service: logService,
					severity: "ERROR",
					start_time: output.timeRange.start,
					end_time: output.timeRange.end,
				},
				"error logs from the same service and window",
			)
			if (output.traces.length === 0) {
				if (summary === undefined) {
					return {
						title,
						page,
						scope,
						blocks: [],
						empty: {
							message: `No occurrences of error fingerprint "${output.fingerprintHash}" between ${output.timeRange.start} and ${output.timeRange.end}.`,
							hints: [
								"A fingerprint changes when the error's type, top frames or message shape change. Run find_errors (or list_error_issues) for current fingerprints.",
								"Widen start_time/end_time, or drop the service filter.",
								...(others.length === 0
									? []
									: [
											`This issue also owns other fingerprints: ${Arr.join(others, ", ")}. Read them with error_detail fingerprint=<hash>.`,
										]),
							],
						},
					}
				}
				const spanless = spanlessBlocks(output)
				return {
					title,
					page,
					scope,
					blocks: [
						summary,
						...otherNote,
						// With occurrences that have no span, a missing trace is expected, not a storage gap.
						...(spanless.length === 0
							? [
									doc.text(
										`No sample traces in ${window}: the spans behind these occurrences are no longer in trace storage, or fell outside this window. Pass start_time/end_time around the last-seen time to sample a specific period.`,
									),
								]
							: [
									doc.text(
										`No sample traces in ${window}. The occurrences below were not recorded on a span; any that were are no longer in trace storage, or fell outside this window.`,
									),
									...spanless,
								]),
					],
					next: [...otherNext, logSearch],
				}
			}
			const trend = output.timeseries ?? []
			const trendLabels = bucketLabels(
				Arr.map(trend, (point) => point.bucket),
				output.timeRange.end,
			)
			return {
				title,
				page,
				scope,
				blocks: [
					...(summary === undefined ? [] : [summary]),
					...otherNote,
					doc.text(`Sample traces: ${output.traces.length}`),
					...Arr.flatMap(output.traces, traceBlocks(output.error?.message ?? "")),
					...spanlessBlocks(output),
					...relatedBlocks(output),
					...(trend.length === 0
						? []
						: [
								doc.heading("Error Trend"),
								doc.text(
									Arr.join(
										Arr.map(
											trend,
											(point, i) =>
												`${trendLabels.labels[i] ?? point.bucket}: ${point.count} errors`,
										),
										"\n",
									),
								),
								...(trendLabels.lastIsPartial ? [doc.text(PARTIAL_BUCKET_NOTE)] : []),
							]),
				],
				next: [
					// The trace's start lets both reads skip locating the trace across retention.
					...Arr.map(output.traces.slice(0, 3), (t) => {
						const timestamp = t.startTime === "" ? undefined : toSecondTimestamp(t.startTime)
						return t.errorSpan === undefined
							? doc.next(
									"inspect_trace",
									{ trace_id: t.traceId, errors_only: true, timestamp },
									"the failing spans only",
								)
							: doc.next(
									"inspect_span",
									{ trace_id: t.traceId, span_id: t.errorSpan.spanId, timestamp },
									"the failing span's full attributes",
								)
					}),
					...Arr.map((output.related ?? []).slice(0, 1), (r) =>
						doc.next(
							"error_detail",
							{ fingerprint: r.fingerprintHash },
							`the other error in these traces ("${truncate(r.label, 40)}")`,
						),
					),
					...otherNext,
					logSearch,
				],
			}
		},
	})
}
