// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The span popover's Details, Logs and Tool calls tabs and its meta strip, over the trace span panel's parts. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { AiSessionSpan } from "@maple/domain/http"
import {
	classifyAiSpan,
	formatCost,
	payload,
	spanFailed,
	type SpanToolCall,
	spanTtftMs,
} from "@maple/agent-sessions"
import { formatDuration, formatNumber } from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import type { LoadFailure } from "@maple/views/data/load-failure"
import { Badge } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { ErrorState } from "@maple/views/kit/ErrorState"
import { Icon } from "@maple/views/kit/Icon"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { Skeleton } from "@maple/views/kit/Skeleton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { SpanLogsView } from "@maple/views/kit/traces/SpanPanel"
import {
	AttributesSection,
	CopyableValue,
	SpanErrorSection,
	type SpanPanelViewEvents,
	type SpanPanelViewState,
} from "@maple/views/kit/traces/SpanPanelParts"
import { matchRead } from "@maple/views/kit/traces/SpanQueries"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import type { LogEntry, SpanDetail } from "@maple/views/traces/trace-source"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { hstackClass } from "@maple/views/kit/stack.helpers"
import { cn } from "@maple/ui/lib/utils"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, String as Str } from "effect"
import type { AsyncResult } from "effect/reactivity"
import { docsUrl } from "../../../kit/docs"
import type { BodyHost } from "./Bodies"
import { SessionMessage as Msg } from "./messages"
import { PayloadCard } from "./SpanPopoverMessages"
import { ToolIo } from "./ToolIo"

type H = Html.H<Msg>

export type DetailRead = AsyncResult.AsyncResult<Option.Option<SpanDetail>, LoadFailure>
export type LogsRead = AsyncResult.AsyncResult<ReadonlyArray<LogEntry>, LoadFailure>

/** The popover's copies and disclosures, as the trace span panel's parts send them. */
export const PANEL_EVENTS: SpanPanelViewEvents<Msg> = {
	clickedCopy: (id, text) => Msg.ClickedPanelCopy({ id, text }),
	toggledCollapsible: (id) => Msg.ToggledPanelCollapsible({ id }),
	toggledErrorExpanded: Msg.ToggledPanelError(),
	clickedAttributeFilter: () => Msg.Ignored(),
}

export type PanelInputs = Readonly<{
	span: AiSessionSpan
	state: SpanPanelViewState
	timeZone: string
	nowMs: number
}>

const attributesOf = (detail: DetailRead): Readonly<Record<string, string>> =>
	matchRead(detail, {
		onEmpty: () => ({}),
		onFailure: () => ({}),
		onData: (found) => Option.match(found, { onNone: () => ({}), onSome: (row) => row.spanAttributes }),
	})

/** One invocation as one card: the call and its result drawn together. */
const ToolCallCard = (
	h: H,
	host: BodyHost,
	call: SpanToolCall,
	options: Readonly<{ isFailed: boolean; statusCode: string; keyPrefix: string }>,
) =>
	h.div.class("min-w-0 overflow-hidden rounded-md border border-border-subtle").children(
		HStack(h, { gap: "2", align: "center", className: "bg-surface-sunken px-2.5 py-1.5" }).children(
			h.span.attrs({ "aria-hidden": "true", class: "size-1.5 shrink-0 rounded-xs bg-chart-4" }),
			h.span.class("shrink-0 font-medium font-mono text-chart-4 text-xs").children("tool"),
			call.name !== undefined &&
				TruncatedText(h, {
					text: call.name,
					mono: true,
					className: typographyClass({ size: "xs", tone: "foreground" }),
				}),
			call.id !== undefined &&
				TruncatedText(h, {
					text: call.id,
					mono: true,
					className: "ml-auto max-w-40 shrink-0 text-2xs text-foreground-subtle",
				}),
		),
		call.description !== undefined &&
			h.p
				.class("border-border-subtle border-t px-2.5 py-1.5 text-muted-foreground text-xs")
				.children(call.description),
		...ToolIo(h, host, {
			args: payload(call.argumentsText),
			result: payload(call.resultText),
			isFailed: options.isFailed,
			resultMeta: options.isFailed ? `span status ${options.statusCode}` : undefined,
			missingResultNote: "not captured, so whether the call succeeded is unknown.",
			keyPrefix: options.keyPrefix,
		}),
	)

/** The failure of a span with no status message: the pills name the attributes it was read from. */
const FailureBanner = (h: H, span: AiSessionSpan) => {
	const errorType = span.genAi.errorType
	const responseStatus = span.genAi.responseStatus
	const hasErrorType = errorType !== undefined && errorType !== ""
	const pill = (text: string) =>
		Badge(h, { pill: true, size: "xs", mono: true, variant: "crit" }).children(text)
	return VStack(h, {
		gap: "1.5",
		className: "rounded-md border border-severity-error-a4 bg-severity-error-a1 p-3",
	}).children(
		HStack(h, { gap: "2", wrap: true }).children(
			Icon(h, "CircleWarningIcon", { size: 14, className: "shrink-0 text-severity-error" }),
			h.span.class("font-medium text-ui text-severity-error").children("This call failed"),
			span.statusCode === "Error" && pill("span status Error"),
			hasErrorType && pill(`error.type ${errorType}`),
			span.statusCode !== "Error" &&
				!hasErrorType &&
				responseStatus !== undefined &&
				pill(`response.status ${responseStatus}`),
		),
		h.p
			.class(typographyClass({ size: "xs", tone: "muted", className: "leading-relaxed" }))
			.children(
				"The pills here are the attributes the failure was read from; the span carries no status message.",
			),
	)
}

/** A failed span leads with its failure: the status message, or the attributes it was read from. */
const FailureView = (h: H, inputs: PanelInputs, detail: DetailRead) =>
	inputs.span.statusMessage === ""
		? FailureBanner(h, inputs.span)
		: SpanErrorSection(h, inputs.state, PANEL_EVENTS, {
				message: inputs.span.statusMessage,
				badge: inputs.span.genAi.errorType,
				prompt: {
					serviceName: inputs.span.serviceName,
					operation: inputs.span.spanName,
					attributes: attributesOf(detail),
				},
				className: "mx-0 my-0",
			})

/** Identity and timing, every value click-to-copy: the trace panel's "Span" card. */
const IdentityRows = (h: H, { span, state, timeZone }: PanelInputs) => {
	const ttftMs = spanTtftMs(span)
	const rows: ReadonlyArray<readonly [string, string | undefined]> = [
		["Started", formatTimestampInTimezone(span.timestamp, { timeZone, withMilliseconds: true })],
		["Duration", formatDuration(span.durationMs)],
		[
			"Time to first token",
			Option.getOrUndefined(Option.map(Option.fromUndefinedOr(ttftMs), formatDuration)),
		],
		[
			"Status",
			span.statusMessage === "" ? span.statusCode : `${span.statusCode} · ${span.statusMessage}`,
		],
		["Kind", span.spanKind],
		["Service", span.serviceName],
		["Span ID", span.spanId],
		["Trace ID", span.traceId],
		["Parent span ID", span.parentSpanId === "" ? undefined : span.parentSpanId],
	]
	return KeyValueList(h, {
		layout: "grid",
		divided: true,
		className: "rounded-md border border-border-subtle px-2.5",
	}).children(
		Arr.flatMap(rows, ([label, value]) =>
			value === undefined
				? []
				: [
						KeyValue(h, { label, mono: true }, [
							CopyableValue(
								h,
								state,
								PANEL_EVENTS,
								{ id: `identity:${label}`, value, className: "min-w-0" },
								[Typography(h, { truncate: true, className: "block" }).children(value)],
							),
						]),
					],
		),
	)
}

/** The call's own settings and identity, shown only where the span reported them. */
export const MetaStrip = (h: H, { span, state, timeZone, nowMs }: PanelInputs) => {
	const ttftMs = spanTtftMs(span)
	const cost = span.genAi.mapleCost
	const pairs: ReadonlyArray<readonly [string, View.Content<Msg> | string | number | undefined]> = [
		["provider", span.genAi.providerName],
		["started", Timestamp(h, { value: span.timestamp, timeZone, nowMs, withMilliseconds: true })],
		["ttft", Option.getOrUndefined(Option.map(Option.fromUndefinedOr(ttftMs), formatDuration))],
		[
			"max_tokens",
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(span.genAi.requestMaxTokens), formatNumber),
			),
		],
		["temperature", span.genAi.requestTemperature],
		[
			"cost",
			Option.getOrUndefined(
				Option.map(Option.fromUndefinedOr(cost), (cost) =>
					Typography(h, { tone: "primary" }).children(formatCost(cost)),
				),
			),
		],
	]
	return HStack(h, { className: "flex-wrap items-baseline gap-x-4 gap-y-1 py-2.5" }).children(
		...Arr.flatMap(pairs, ([label, value]) =>
			value === undefined
				? []
				: [
						HStack(h, { as: "span", align: "baseline", gap: "1.5" }).children(
							h.span.class(typographyClass({ size: "2xs", tone: "muted" })).children(label),
							h.span
								.class(typographyClass({ className: "font-mono text-foreground text-xs" }))
								.children(typeof value === "number" ? String(value) : value),
						),
					],
		),
		h.span
			.class(
				// The meta strip's ids sit right, `ml-auto` leading as the trace panel draws them.
				cn(
					"ml-auto",
					hstackClass({
						align: "baseline",
						gap: "1.5",
						className: "font-mono text-2xs text-foreground-subtle",
					}),
				),
			)
			.children(
				CopyableValue(
					h,
					state,
					PANEL_EVENTS,
					{ id: "meta:span", value: span.spanId, label: "Span ID" },
					["span ", span.spanId],
				),
				h.span.attr("aria-hidden", "true").children("·"),
				CopyableValue(
					h,
					state,
					PANEL_EVENTS,
					{ id: "meta:trace", value: span.traceId, label: "Trace ID" },
					["trace ", shortId(span.traceId, "trace"), "…", Str.slice(-4)(span.traceId)],
				),
			),
	)
}

const AttributesSkeleton = (h: H) =>
	VStack(h, { gap: "2" }).children(
		Skeleton(h, { className: "h-4 w-32" }),
		Skeleton(h, { className: "h-24 w-full" }),
		Skeleton(h, { className: "h-4 w-32" }),
		Skeleton(h, { className: "h-24 w-full" }),
	)

const detailOf = (found: Option.Option<SpanDetail>) =>
	Option.getOrElse(found, () => ({ spanAttributes: {}, resourceAttributes: {}, events: [] }))

/** The Details tab: the failure, a failed tool's captured result, the identity rows, then the attribute maps. */
export const DetailsSection = (
	h: H,
	host: BodyHost,
	inputs: PanelInputs,
	detail: DetailRead,
	toolCalls: ReadonlyArray<SpanToolCall>,
	keyPrefix: string,
) => {
	const { span, state } = inputs
	const isFailed = spanFailed(span)
	const failedToolResult =
		isFailed && classifyAiSpan(span) === "tool"
			? Option.getOrUndefined(
					Option.flatMapNullishOr(
						Arr.findFirst(toolCalls, (call) => call.own),
						(call) => call.resultText,
					),
				)
			: undefined
	return VStack(h, { gap: "3", className: "pb-1" }).children(
		isFailed && FailureView(h, inputs, detail),
		failedToolResult !== undefined &&
			PayloadCard(h, host, {
				label: "result",
				name: toolCalls[0]?.name,
				meta: span.statusCode === "Error" ? "span status Error" : undefined,
				body: failedToolResult,
				key: `${keyPrefix}:failed-result`,
			}),
		IdentityRows(h, inputs),
		matchRead(detail, {
			onEmpty: () => AttributesSkeleton(h),
			onFailure: (failure) =>
				ErrorState(h, {
					failure,
					title: "Couldn't load this span's full attributes",
					variant: "quiet",
					onRetry: Msg.ClickedRetrySpanDetail(),
				}),
			onData: (found) =>
				AttributesSection(
					h,
					state,
					PANEL_EVENTS,
					"span",
					detailOf(found).spanAttributes,
					"Span attributes",
					{
						isFilterable: false,
					},
				),
		}),
		matchRead(detail, {
			onEmpty: () => null,
			onFailure: () => null,
			onData: (found) =>
				AttributesSection(
					h,
					state,
					PANEL_EVENTS,
					"resource",
					detailOf(found).resourceAttributes,
					"Resource attributes",
					{ isFilterable: false },
				),
		}),
	)
}

/** The trace panel's span logs; a row's click changes nothing here. */
export const LogsSection = (h: H, logs: LogsRead, timeZone: string) =>
	h.div
		.class("overflow-hidden rounded-md border border-border-subtle")
		.children(SpanLogsView(h, logs, timeZone, docsUrl("logs"), () => Msg.Ignored()))

/** The Tool calls tab: a failed span condemns only the call it executed (`call.own`). */
export const ToolCallsSection = (
	h: H,
	host: BodyHost,
	span: AiSessionSpan,
	toolCalls: ReadonlyArray<SpanToolCall>,
	keyPrefix: string,
) => {
	if (toolCalls.length === 0) return EmptyMessage(h).children("No tool calls were captured on this span")
	const isFailed = spanFailed(span)
	return VStack(h, { gap: "3", className: "pb-1" }).children(
		Arr.map(toolCalls, (call, index) =>
			ToolCallCard(h, host, call, {
				isFailed: isFailed && call.own,
				statusCode: span.statusCode,
				keyPrefix: `${keyPrefix}:tool-call-${index}`,
			}),
		),
	)
}
