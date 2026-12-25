import type { View } from "effect/ui"
import { cn } from "@maple/ui/lib/utils"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { type ActionType, draftProblems, specOf } from "./form"
import { estimateBlock } from "./view-estimate"
import { IngestRuleMessage as Message, matchRead, previewSignalOf } from "./model"
import {
	type ParsedField,
	type PreviewRow,
	type Samples,
	recordsOf,
	runPreview,
	segmentsOf,
	type ValueChange,
} from "./preview"
import type { H, V } from "./view-form"
import { Number as Num, Array as Arr } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Badge } from "@maple/views/kit/Display"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { ListFooter } from "@maple/views/kit/ListFooter"
import { SelectControl, selectOption } from "@maple/views/kit/SelectControl"
import { Panel, PanelHeader } from "@maple/views/kit/Panel"
import { SegmentedSelect } from "@maple/views/kit/SegmentedSelect"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"

// The right column: the draft run over recent records, plus the callouts that apply.

const MAX_ROWS = 20

const percent = (part: number, total: number) =>
	total === 0
		? "0%"
		: `${Num.divideUnsafe(Num.round(Num.multiply(Num.divideUnsafe(part, total), 1000), 0), 10)}%`

const highlighted = (h: H, value: string) =>
	h.span
		.class("break-all")
		.children(
			Arr.map(segmentsOf(value), (segment) =>
				segment.isReplacement
					? h.mark
							.class("bg-severity-info-a2 text-foreground rounded-sm px-0.5")
							.children(segment.text)
					: segment.text,
			),
		)

const changeLine = (h: H, change: ValueChange) =>
	VStack(h, { gap: "0.5", className: "font-mono text-2xs" }).children(
		Typography(h, { tone: "muted" }).children(
			change.where === "body" ? "body" : `${change.where} ${change.key}`,
		),
		h.span
			.class("text-muted-foreground line-through decoration-muted-foreground/50 break-all")
			.children(change.before),
		change.after === null
			? Typography(h, { tone: "warning" }).children("removed")
			: highlighted(h, change.after),
	)

const recordLabel = (row: PreviewRow): string => {
	const record = row.record
	const service = typeof record.resource["service.name"] === "string" ? record.resource["service.name"] : ""
	const what =
		record.signal === "logs" ? (typeof record.body === "string" ? record.body : "") : (record.name ?? "")
	return Arr.join(
		Arr.filter([service, what], (part) => part !== ""),
		" · ",
	)
}

// Keys and values in two columns, so a row's values line up. Keyed by position: a parsed
// attribute can share its name with the severity or timestamp line.
const fieldList = (h: H, fields: ReadonlyArray<ParsedField>) =>
	h.dl
		.class("grid grid-cols-[minmax(0,auto)_minmax(0,1fr)] gap-x-3 gap-y-0.5 font-mono text-2xs")
		.children(
			Arr.flatMap(fields, (field, index) => [
				h.dt.class("text-muted-foreground max-w-48 break-all").key(`k:${index}`).children(field.key),
				h.dd.class("break-words").key(`v:${index}`).children(field.value),
			]),
		)

const ROW_BADGES = {
	dropped: { variant: "warn", label: "Drop" },
	redacted: { variant: "info", label: "Redact" },
	parsed: { variant: "ok", label: "Parsed" },
	failed: { variant: "warn", label: "Failed" },
} as const

const badgeOf = (row: PreviewRow) =>
	ROW_BADGES[row._tag === "parsed" && row.failure !== null ? "failed" : row._tag]

const rowDetails = (h: H, row: PreviewRow) => {
	if (row._tag === "redacted") return Arr.map(row.changes, (change) => changeLine(h, change))
	if (row._tag === "dropped") return []
	return [
		...(row.failure === null
			? []
			: [Typography(h, { size: "2xs", tone: "warning", mono: true, as: "p" }).children(row.failure)]),
		...(row.fields.length === 0 ? [] : [fieldList(h, row.fields)]),
	]
}

const previewRow = (h: H, row: PreviewRow, index: number) =>
	VStack(h, { gap: "1.5", as: "li", className: "border-t px-4 py-2.5 first:border-t-0" })
		.key(String(index))
		.children(
			HStack(h, { gap: "2", shrink: true }).children(
				Badge(h, { variant: badgeOf(row).variant, size: "sm" }).children(badgeOf(row).label),
				Typography(h, { size: "xs", truncate: true }).children(recordLabel(row)),
			),
			rowDetails(h, row),
		)

const headline = (h: H, result: ReturnType<typeof runPreview>, actionType: ActionType) =>
	Typography(h, { size: "sm", weight: "medium", as: "p" }).children(
		actionType === "drop"
			? `Would drop ${result.dropped} of ${result.total} (${percent(result.dropped, result.total)})`
			: actionType === "parse"
				? `Would parse ${result.parsed} of ${result.total}; ${result.failed} fail (${percent(result.failed, result.parsed)})`
				: `Would redact ${result.redacted} of ${result.total} (${percent(result.redacted, result.total)})`,
	)

const body = (h: H, v: V) => {
	if (!v.draft.signals.includes("logs") && !v.draft.signals.includes("traces"))
		return Typography(h, { size: "sm", tone: "muted", as: "p", className: "px-4 py-3" }).children(
			"The preview covers logs and traces.",
		)
	return matchRead<Samples, LoadFailure, View.Content<Message>>(v.queries.samples, {
		onEmpty: () =>
			VStack(h, { gap: "2", className: "px-4 py-3" }).children(
				Skeleton(h, { className: "h-4 w-40" }),
				Skeleton(h, { className: "h-24 w-full" }),
			),
		onFailure: (failure) =>
			ErrorState(h, {
				failure,
				title: "Couldn't load recent data",
				onRetry: Message.ClickedRetryPreview(),
				className: "border-0",
			}),
		onData: (samples) => {
			const records = recordsOf(samples)
			if (records.length === 0)
				return Typography(h, { size: "sm", tone: "muted", as: "p", className: "px-4 py-3" }).children(
					"No records in the last hour to preview",
				)
			if (
				Arr.filter(draftProblems(v.draft), (problem) => problem !== "give the rule a name").length > 0
			)
				return Typography(h, { size: "sm", tone: "muted", as: "p", className: "px-4 py-3" }).children(
					"Fix the rule to see its effect.",
				)
			const result = runPreview(specOf(v.draft), records)
			const isHash = v.draft.actionType === "redact" && v.draft.method === "hash"
			return h.div(
				VStack(h, { gap: "1", className: "px-4 py-3" }).children(
					headline(h, result, v.draft.actionType),
					Typography(h, { size: "xs", tone: "muted", as: "p" }).children(
						`Most recent ${result.total} records, last hour.${isHash ? " Preview hash, differs from stored." : ""}`,
					),
				),
				result.rows.length === 0
					? h.p
							.class("text-muted-foreground border-t px-4 py-3 text-sm")
							.children("Nothing in the sample matches.")
					: h.ul
							.class("border-t")
							.attr("aria-label", "Preview")
							.children(
								Arr.map(result.rows.slice(0, MAX_ROWS), (row, index) =>
									previewRow(h, row, index),
								),
							),
				result.rows.length > MAX_ROWS &&
					ListFooter(h, {
						shown: MAX_ROWS,
						total: result.rows.length,
						noun: "matches",
						singular: "match",
						className: "border-t",
					}),
			)
		},
	})
}

const controls = (h: H, v: V) =>
	HStack(h, { gap: "2", align: "center", wrap: true, className: "border-b px-4 py-2.5" }).children(
		SegmentedSelect(h, {
			size: "xs",
			ariaLabel: "Preview signal",
			value: previewSignalOf(v),
			onChange: (signal) => Message.PickedPreviewSignal({ signal }),
			options: [
				{ value: "logs", label: "Logs", isDisabled: !v.draft.signals.includes("logs") },
				{ value: "traces", label: "Traces", isDisabled: !v.draft.signals.includes("traces") },
			],
		}),
		SelectControl(h, {
			id: "ingest-rule-preview-service",
			value: v.model.previewService,
			size: "sm",
			className: "w-auto min-w-36",
			ariaLabel: "Preview service",
			entries: [
				selectOption("", "All services"),
				...Arr.map(
					AsyncResult.isSuccess(v.queries.services) ? v.queries.services.value : [],
					(service) => selectOption(service, service),
				),
			],
			onChange: (service) => Message.PickedPreviewService({ service }),
		}),
	)

const callout = (h: H, text: string, variant: "info" | "warn" = "info") =>
	Alert(h, { variant, size: "sm" }).children(
		Icon(h, variant === "warn" ? "CircleWarningIcon" : "CircleInfoIcon"),
		AlertDescription(h).children(text),
	)

export const callouts = (h: H, v: V) => [
	callout(h, "Applies to new data within 30 seconds. Data already stored is unchanged."),
	...(v.draft.actionType === "drop" && v.draft.signals.includes("traces")
		? [callout(h, "Dropped spans are missing from service metrics and the service map.", "warn")]
		: []),
	...(v.draft.actionType === "redact" && v.draft.method === "hash"
		? [
				callout(
					h,
					"Hashing is pseudonymization: values with few possibilities, like phone numbers, can be guessed.",
					"warn",
				),
			]
		: []),
	...(v.draft.actionType === "parse"
		? [
				callout(
					h,
					"Stored samples keep attributes as text and bodies flattened, so types and structured bodies can differ at ingest.",
				),
			]
		: []),
	...(v.draft.actionType === "redact" && v.draft.scopes.includes("events")
		? [
				callout(
					h,
					"The preview sample carries no span events, so redactions there only show in stored data.",
				),
			]
		: []),
]

export const previewPanel = (h: H, v: V) =>
	VStack(h, { gap: "3" }).children(
		Panel(h, { className: cn("overflow-hidden") }).children(
			PanelHeader(h, { title: "Preview" }),
			estimateBlock(h, v),
			controls(h, v),
			body(h, v),
		),
		callouts(h, v),
	)
