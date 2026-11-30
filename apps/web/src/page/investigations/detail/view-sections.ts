import type { V2Investigation } from "@maple/domain/http/v2"
import {
	countLabel,
	EMPTY_VALUE,
	formatDuration,
	formatErrorRate,
	formatLatency,
	formatNumber,
	pluralize,
} from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { SEVERITY_COLORS } from "@maple/ui/lib/severity"
import { toEpochMs } from "@maple/ui/lib/time-format"
import { cn } from "@maple/ui/lib/utils"
import { formatTimeInTimezone } from "@maple/ui/lib/timezone-format"
import { AsyncData } from "foldkit"
import type { ChildAttribute, Html, HtmlBuilder } from "foldkit/html"
import { emptyMessage } from "@maple/views/ui/empty"
import { errorState } from "@maple/views/ui/error-state"
import { eyebrow } from "@maple/views/ui/eyebrow"
import { icon } from "@maple/views/ui/icon"
import { inlineCode } from "@maple/views/ui/inline-code"
import { panel } from "@maple/views/ui/panel"
import { pressable } from "@maple/views/ui/pressable"
import { skeleton, skeletonLine } from "@maple/views/ui/skeleton"
import { timestamp } from "@maple/views/ui/timestamp"
import { serviceLabel } from "@maple/views/ui/service-label"
import { sectionHeading } from "../../kit/section-heading"
import { ORIGIN } from "../kit"
import {
	busiestRowOf,
	type ChipPlace,
	servicesTouched,
	signalServiceOf,
	signalWindowOf,
	traceTipId,
} from "./derive"
import { Message } from "./message"
import type { LoadFailure } from "@maple/views/data/load-failure"
import type { Escalation, LogBucket, Model, OverviewRow, TracesRow } from "./model"
import { typography } from "@maple/views/ui/typography"
import { hstack, vstack } from "@maple/views/ui/stack"
import { Array as Arr, Record as Rec, String as Str, Option } from "effect"
import { textLink } from "@maple/views/ui/text-link"

type H = HtmlBuilder<Message>

const link = (h: H, href: string, className: string, children: ReadonlyArray<Html | string>): Html =>
	h.a([h.Href(href), h.Class(className)], children)

const STRIP = Arr.join(
	[
		"grid shrink-0 gap-y-5 px-1",
		"grid-cols-2 xl:grid-cols-4",
		"[&>*]:border-l [&>*]:pl-6",
		"[&>*:nth-child(odd)]:border-l-0 [&>*:nth-child(odd)]:pl-0",
		"xl:[&>*:nth-child(odd)]:border-l xl:[&>*:nth-child(odd)]:pl-6",
		"xl:[&>*:first-child]:border-l-0 xl:[&>*:first-child]:pl-0",
	],
	" ",
)

const factLane = (h: H, label: string, children: ReadonlyArray<Html>): Html =>
	vstack(h, { gap: "1.5", shrink: true }, [
		eyebrow(h, {}, [label]),
		typography(h, { size: "sm", as: "div", className: "min-w-0" }, children),
	])

const incidentWindow = <M>(
	h: HtmlBuilder<M>,
	snapshot: V2Investigation["snapshot"],
	timeZone: string,
): ReadonlyArray<Html | string> => {
	const startedAt = snapshot.incidentStartedAt
	if (!startedAt) return ["Not recorded"]
	const startMs = toEpochMs(startedAt)
	if (!Number.isFinite(startMs)) return ["Not recorded"]
	const at = (epochMs: number): Html =>
		timestamp(h, {
			value: epochMs,
			timeZone,
			label: formatTimeInTimezone(epochMs, { timeZone }),
		})
	const endedAt = snapshot.incidentEndedAt
	if (!endedAt) return [at(startMs), " → ongoing"]
	const endMs = toEpochMs(endedAt)
	if (!Number.isFinite(endMs) || endMs < startMs) return [at(startMs), " → ongoing"]
	return [at(startMs), " → ", at(endMs), ` · ${formatDuration(endMs - startMs)}`]
}

/** Scope, services, window and blast radius in ruled lanes. */
export const impactStrip = (h: H, investigation: V2Investigation, timeZone: string): Html => {
	const { report, snapshot } = investigation
	const isSettled = investigation.status !== "investigating"
	const services = servicesTouched(investigation)
	const occurrences = snapshot.occurrenceCount
	return h.div(
		[h.Class(STRIP)],
		[
			factLane(h, "Affected scope", [
				typography(h, { tone: "foreground" }, [
					Option.getOrElse(
						Option.filter(
							Option.map(Option.fromNullishOr(report?.affectedScope), Str.trim),
							(scope) => scope !== "",
						),
						() => (isSettled ? "Not determined" : "Not yet determined"),
					),
				]),
			]),
			factLane(h, "Services touched", [
				services.length === 0
					? typography(h, { tone: "muted" }, ["None recorded"])
					: hstack(
							h,
							{ align: "center", wrap: true, as: "span", className: "gap-x-3 gap-y-1.5" },
							Arr.map(services, (service) =>
								serviceLabel(h, {
									serviceName: service,
									dot: "sm",
									tone: "foreground",
									truncate: "none",
									attributes: [h.Key(service)],
								}),
							),
						),
			]),
			factLane(h, "Incident window", [
				typography(h, { tone: "foreground", numeric: true }, incidentWindow(h, snapshot, timeZone)),
			]),
			...(occurrences != null && Number.isFinite(occurrences)
				? [
						factLane(h, "Blast radius", [
							typography(h, { tone: "foreground" }, [
								typography(h, { numeric: true }, [formatNumber(occurrences)]),
								" ",
								typography(h, { tone: "muted" }, [pluralize(occurrences, "event")]),
							]),
						]),
					]
				: []),
		],
	)
}

const rowLabel = (h: H, label: string): Html => eyebrow(h, { className: "w-14 shrink-0" }, [label])

const figure = (h: H, value: string, unit: string, tone?: string): Html =>
	hstack(h, { gap: "1.5", align: "baseline", as: "span" }, [
		h.span([h.Class(cn("font-mono text-base text-foreground tabular-nums", tone))], [value]),
		typography(h, { size: "xs", tone: "muted" }, [unit]),
	])

const rowSkeleton = (h: H, label: string, height: string): Html =>
	hstack(h, { gap: "4" }, [rowLabel(h, label), skeleton(h, cn("flex-1 rounded-md", height))])

const rowNote = (h: H, label: string, note: string): Html =>
	hstack(h, { gap: "4", align: "baseline" }, [
		rowLabel(h, label),
		typography(h, { size: "sm", tone: "muted" }, [note]),
	])

const segment = (h: H, share: number, color: string): ReadonlyArray<Html> =>
	Number.isFinite(share) && share >= 0.005
		? [
				h.span([
					h.Class("w-full shrink-0"),
					h.Style({ height: `${Math.min(100, share * 100)}%`, "background-color": color }),
				]),
			]
		: []

const logsRow = (h: H, points: ReadonlyArray<typeof LogBucket.Type>): Html => {
	if (points.length === 0) return rowNote(h, "Logs", "No logs in this window")
	const bars = Arr.map(points, (point) => {
		const entries = Rec.toEntries(point.series)
		const total = Arr.reduce(entries, 0, (sum, [, count]) => sum + count)
		const errors = Arr.reduce(
			Arr.filter(entries, ([severity]) => ["ERROR", "FATAL"].includes(Str.toUpperCase(severity))),
			0,
			(sum, [, count]) => sum + count,
		)
		const warnings = Arr.reduce(
			Arr.filter(entries, ([severity]) => ["WARN", "WARNING"].includes(Str.toUpperCase(severity))),
			0,
			(sum, [, count]) => sum + count,
		)
		return { bucket: point.bucket, total, errors, warnings }
	})
	const totals = Arr.reduce(bars, { lines: 0, errors: 0, warnings: 0 }, (sum, bar) => ({
		lines: sum.lines + bar.total,
		errors: sum.errors + bar.errors,
		warnings: sum.warnings + bar.warnings,
	}))
	const peak = Math.max(...Arr.map(bars, (bar) => bar.total), 1)
	return vstack(h, { gap: "2.5" }, [
		hstack(h, { align: "baseline", wrap: true, className: "gap-x-4 gap-y-1" }, [
			rowLabel(h, "Logs"),
			figure(h, formatNumber(totals.lines), "lines"),
			figure(
				h,
				formatNumber(totals.errors),
				"errors",
				totals.errors > 0 ? "text-severity-error" : undefined,
			),
			figure(
				h,
				formatNumber(totals.warnings),
				"warnings",
				totals.warnings > 0 ? "text-severity-warn" : undefined,
			),
		]),
		hstack(
			h,
			{ align: "end", className: "h-10 gap-px", attributes: [h.AriaHidden(true)] },
			Arr.map(bars, (bar) =>
				h.keyed("span")(
					bar.bucket,
					[
						h.Title(
							`${formatNumber(bar.total)} lines${bar.errors > 0 ? ` · ${formatNumber(bar.errors)} errors` : ""}`,
						),
						h.Class("flex min-w-0 flex-1 flex-col justify-end overflow-hidden rounded-2xs"),
						h.Style({
							height: `${bar.total === 0 ? 0 : Math.max(6, (bar.total / peak) * 100)}%`,
						}),
					],
					[
						...segment(h, bar.errors / bar.total, SEVERITY_COLORS.ERROR ?? ""),
						...segment(h, bar.warnings / bar.total, SEVERITY_COLORS.WARN ?? ""),
						h.span([
							h.Class("flex-1"),
							h.Style({ "background-color": SEVERITY_COLORS.INFO ?? "" }),
						]),
					],
				),
			),
		),
	])
}

/** What the one service did over the incident window, logs then traces. */
export const signalsCard = (h: H, model: Model, investigation: V2Investigation): Html | null => {
	const window = signalWindowOf(investigation)
	const service = signalServiceOf(investigation)
	if (window === null || service === null) return null
	const logs = AsyncData.match(model.logs.data, {
		onIdle: () => rowSkeleton(h, "Logs", "h-10"),
		onLoading: () => rowSkeleton(h, "Logs", "h-10"),
		onFailure: () => rowNote(h, "Logs", "Could not be loaded"),
		onStale: () => rowNote(h, "Logs", "Could not be loaded"),
		onSuccess: (points) => logsRow(h, points),
		onRefreshing: (points) => logsRow(h, points),
	})
	const tracesRow = (rows: ReadonlyArray<OverviewRow>) => tracesFigures(busiestRowOf(rows, service))
	const tracesFigures = (row: typeof TracesRow.Type | null) =>
		row === null
			? rowNote(h, "Traces", "No spans in this window")
			: hstack(h, { align: "baseline", wrap: true, className: "gap-x-4 gap-y-1 border-t pt-3.5" }, [
					rowLabel(h, "Traces"),
					figure(h, formatNumber(row.spanCount), "spans"),
					figure(h, formatLatency(row.p95LatencyMs), "p95"),
					figure(
						h,
						formatErrorRate(row.errorRate),
						"error rate",
						row.errorRate > 0 ? "text-severity-error" : undefined,
					),
					h.span([h.Class("flex-1")]),
					link(h, "/traces", "shrink-0 text-xs text-primary hover:underline active:underline", [
						"View traces →",
					]),
				])
	const traces = AsyncData.match(model.traces.data, {
		onIdle: () => rowSkeleton(h, "Traces", "h-5"),
		onLoading: () => rowSkeleton(h, "Traces", "h-5"),
		onFailure: () => rowNote(h, "Traces", "Could not be loaded"),
		onStale: () => rowNote(h, "Traces", "Could not be loaded"),
		onSuccess: tracesRow,
		onRefreshing: tracesRow,
	})
	return panel(h, { className: "shrink-0 gap-4 px-5 py-4" }, [
		hstack(h, { gap: "2", as: "header" }, [
			serviceLabel(h, { serviceName: service, size: "sm", tone: "foreground" }),
			window.label
				? typography(h, { size: "xs", tone: "muted", truncate: true, className: "min-w-0 flex-1" }, [
						"· ",
						window.label,
					])
				: h.span([h.Class("flex-1")]),
			link(
				h,
				`/services/${encodeURIComponent(service)}`,
				"shrink-0 text-xs text-primary hover:underline active:underline",
				["Open service →"],
			),
		]),
		logs,
		traces,
	])
}

const pair = (h: H, label: string, children: ReadonlyArray<Html | string>): Html =>
	hstack(h, { gap: "2", align: "baseline", shrink: true, as: "span" }, [
		typography(h, { tone: "muted", className: "shrink-0", attributes: [h.Title(label)] }, [label]),
		typography(h, { tone: "foreground", truncate: true, className: "min-w-0" }, children),
	])

const ESCALATION_LABEL = { queued: "Queued", sent: "Sent", skipped: "Skipped", failed: "Failed" } as const

const escalationLoading = (h: H): ReadonlyArray<Html> => [
	hstack(h, { gap: "2", align: "center", as: "span" }, [
		typography(h, { tone: "muted" }, ["Escalation"]),
		skeletonLine(h, { width: "24" }),
	]),
]

const escalationFailed = (h: H, failure: LoadFailure): ReadonlyArray<Html> => [
	errorState(h, {
		failure,
		title: "Couldn't load the escalation",
		variant: "quiet",
		onRetry: Message.ClickedRetryEscalation(),
	}),
]

/** `Escalation`: whether this run's diagnosis reached anyone, its skeleton, or its failure. */
const escalation = (h: H, model: Model): ReadonlyArray<Html> =>
	AsyncData.match(model.escalation.data, {
		onIdle: () => escalationLoading(h),
		onLoading: () => escalationLoading(h),
		onFailure: (failure) => escalationFailed(h, failure),
		onStale: ({ error }) => escalationFailed(h, error),
		onSuccess: (attempt) => escalationPair(h, attempt),
		onRefreshing: (attempt) => escalationPair(h, attempt),
	})

const escalationPair = (h: H, attempt: typeof Escalation.Type | null): ReadonlyArray<Html> => {
	if (attempt === null) return []
	const failedCount = Arr.filter(
		attempt.destinations,
		(destination) => destination.status === "failed",
	).length
	return [
		pair(h, "Escalation", [
			h.span(
				[
					h.Class(attempt.status === "failed" ? "text-severity-error" : "text-foreground"),
					h.Title(
						Arr.join(
							Arr.map(
								attempt.destinations,
								(destination) => `${destination.name}: ${destination.status}`,
							),
							"\n",
						),
					),
				],
				[
					ESCALATION_LABEL[attempt.status],
					attempt.destinations.length > 0
						? ` · ${countLabel(attempt.destinations.length, "destination")}`
						: "",
					failedCount > 0 ? ` · ${failedCount} failed` : "",
				],
			),
		]),
	]
}

const referenceLink = (h: H, label: string, url: string): Html =>
	textLink(
		h,
		{
			href: url,
			weight: "normal",
			className: "block truncate",
			attributes: Str.startsWith("/")(url) ? [] : [h.Rel("noreferrer"), h.Target("_blank")],
		},
		[label],
	)

/** The audit trail under the finding. */
export const investigationMeta = (h: H, model: Model, investigation: V2Investigation): Html => {
	const { snapshot, subject } = investigation
	const issueId = subject.type === "incident" ? subject.issue_id : null
	const input = investigation.input_tokens
	const output = investigation.output_tokens
	const tokens =
		input === null && output === null
			? null
			: `${input === null ? EMPTY_VALUE : formatNumber(input)} in · ${output === null ? EMPTY_VALUE : formatNumber(output)} out`
	const opened =
		investigation.seeded_by === "system"
			? "Opened automatically by Maple"
			: "Opened by a member of your team"
	return vstack(h, { gap: "3", as: "section", className: "shrink-0 border-t pt-5" }, [
		eyebrow(h, { as: "h2", className: "block mb-0" }, ["Linked"]),
		hstack(h, { align: "baseline", wrap: true, className: "gap-x-8 gap-y-2.5 text-xs" }, [
			pair(h, "Origin", [typography(h, { tone: "foreground" }, [ORIGIN[investigation.seeded_by]])]),
			...(issueId
				? [
						pair(h, "Issue", [
							textLink(
								h,
								{
									href: `/errors/issues/${issueId}`,
									isMono: true,
									weight: "normal",
									className: "block max-w-60 truncate",
									attributes: [h.Title(issueId)],
								},
								[issueId],
							),
						]),
					]
				: []),
			...(subject.type === "incident"
				? [
						pair(h, "Incident", [
							h.code(
								[h.Title(subject.incident_id), h.Class("max-w-60 truncate font-mono")],
								[subject.incident_id],
							),
						]),
					]
				: []),
			...Arr.map(snapshot.references, (reference) =>
				pair(h, reference.label, [referenceLink(h, reference.label, reference.url)]),
			),
			...(issueId ? escalation(h, model) : []),
		]),
		typography(h, { size: "2xs", tone: "muted", as: "p" }, [
			Arr.join(
				Arr.filter([investigation.model, tokens, opened], (part): part is string => Boolean(part)),
				" · ",
			),
		]),
	])
}

/** Hands the question to the Chat tab. */
export const followUpComposer = (h: H): Html =>
	pressable(
		h,
		{
			onClick: Message.ClickedFollowUp(),
			className:
				"flex h-10.5 w-full items-center gap-3 rounded-md border border-input bg-card px-3.5 text-left hover:border-border-strong active:border-border-strong hover:bg-surface-sunken active:bg-surface-sunken",
		},
		[
			icon(h, "ChatBubbleSparkleIcon", { size: 14, className: "shrink-0 text-primary" }),
			h.span(
				[h.Class("min-w-0 flex-1 truncate text-sm text-muted-foreground")],
				["Ask a follow-up: challenge the cause, widen the window, check another service…"],
			),
			hstack(
				h,
				{
					align: "center",
					justify: "center",
					as: "span",
					className: "size-6.5 shrink-0 rounded-md bg-muted",
					attributes: [h.AriaHidden(true)],
				},
				[icon(h, "ArrowUpIcon", { size: 12, className: "text-muted-foreground" })],
			),
		],
	)

type EvidenceItem = NonNullable<V2Investigation["report"]>["evidence"][number]

/** The trace tooltip's trigger attributes, by trigger id. */
export type TipTrigger = (id: string) => ReadonlyArray<ChildAttribute>

/** The traces (full id on a tooltip) and log patterns behind a finding. */
export const evidenceChips = (h: H, item: EvidenceItem, place: ChipPlace, trigger: TipTrigger): Html | null =>
	item.traceIds.length === 0 && item.logPatterns.length === 0
		? null
		: hstack(h, { gap: "1.5", wrap: true }, [
				...Arr.map(item.traceIds, (traceId) =>
					h.keyed("a")(
						traceId,
						[
							h.Href(`/traces/${traceId}`),
							h.Class("rounded-sm"),
							...trigger(traceTipId(place, traceId)),
						],
						[
							inlineCode(
								h,
								{
									size: "2xs",
									className:
										"px-1.5 py-0.5 text-primary hover:bg-surface-strong active:bg-surface-strong",
								},
								[shortId(traceId, "generic", { ellipsis: true })],
							),
						],
					),
				),
				...Arr.map(item.logPatterns, (pattern) =>
					inlineCode(
						h,
						{ size: "2xs", tone: "muted", className: "bg-surface-strong px-1.5 py-0.5" },
						[pattern],
					),
				),
			])

/** The suspected cause, one line above the evidence. */
const causeRecap = (h: H, investigation: V2Investigation): ReadonlyArray<Html> => {
	const found = Option.filter(
		Option.map(Option.fromNullishOr(investigation.report?.suspectedCause), Str.trim),
		(text) => text !== "",
	)
	if (Option.isNone(found)) return []
	const cause = found.value
	return [
		hstack(
			h,
			{
				gap: "3",
				align: "baseline",
				className: "shrink-0 overflow-hidden rounded-r-xl border bg-card py-3 pl-0 pr-5",
			},
			[
				h.span([h.AriaHidden(true), h.Class("h-full w-[3px] shrink-0 self-stretch bg-primary")]),
				eyebrow(h, { tone: "primary", className: "shrink-0 pl-4" }, ["Cause"]),
				h.p([h.Class("min-w-0 flex-1 text-sm text-foreground")], [cause]),
			],
		),
	]
}

const hasContent = (item: EvidenceItem) =>
	item.note !== "" || item.traceIds.length > 0 || item.logPatterns.length > 0

export const evidenceTab = (h: H, investigation: V2Investigation, trigger: TipTrigger): Html => {
	const evidence = Arr.filter(investigation.report?.evidence ?? [], hasContent)
	if (evidence.length === 0)
		return vstack(h, { gap: "6", className: "shrink-0" }, [
			...causeRecap(h, investigation),
			emptyMessage(h, { size: "sm", className: "py-10" }, [
				investigation.status === "investigating"
					? "Evidence appears here as the lenses report."
					: investigation.status === "inconclusive"
						? "This run promoted no cause, so it attached no evidence. What it did rule out is on the Overview."
						: "This pass recorded no evidence.",
			]),
		])
	const traceCount = Arr.reduce(evidence, 0, (total, item) => total + item.traceIds.length)
	return vstack(h, { gap: "6", className: "shrink-0" }, [
		...causeRecap(h, investigation),
		vstack(h, { as: "section", className: "shrink-0 gap-3.5" }, [
			sectionHeading(h, {
				title: "Evidence",
				hint: `${countLabel(evidence.length, "finding")}${traceCount > 0 ? ` · ${countLabel(traceCount, "trace")}` : ""}`,
			}),
			h.ol(
				[h.Class("flex flex-col border-t")],
				Arr.map(evidence, (item, index) => {
					const chips = evidenceChips(h, item, "evidence", trigger)
					return h.keyed("li")(
						`${index}:${item.note}`,
						[h.Class("flex items-start gap-4 border-b px-1 py-4")],
						[
							h.span(
								[
									h.Class(
										"mt-0.5 w-5.5 shrink-0 font-mono text-xs font-medium text-muted-foreground tabular-nums",
									),
								],
								[Str.padStart(2, "0")(String(index + 1))],
							),
							vstack(h, { gap: "2", shrink: true, grow: true }, [
								...(item.note
									? [
											typography(
												h,
												{
													size: "sm",
													tone: "foreground",
													as: "p",
													className: "leading-6",
												},
												[item.note],
											),
										]
									: []),
								...(chips === null ? [] : [chips]),
							]),
						],
					)
				}),
			),
		]),
	])
}
