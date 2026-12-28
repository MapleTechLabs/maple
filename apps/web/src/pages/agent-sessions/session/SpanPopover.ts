/** The span popover: one span inspected over the whole page, from the Overview, the waterfall and the flow. */
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { AiSessionSpan } from "@maple/domain/http"
import {
	classifyAiSpan,
	type SessionToolResults,
	type SessionTurn,
	spanFailed,
	spanMessages,
	spanModel,
	spanToolCalls,
} from "@maple/agent-sessions"
import { formatDuration } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { Button, LinkButton } from "@maple/views/kit/Button"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogPortal } from "@maple/views/kit/DialogView"
import { Icon } from "@maple/views/kit/Icon"
import { IconButton } from "@maple/views/kit/IconButton"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { ToggleGroup } from "@maple/views/kit/ToggleGroup"
import { Tooltip, TooltipPortal } from "@maple/views/kit/Tooltip"
import { Typography } from "@maple/views/kit/Typography"
import { logCount } from "@maple/views/kit/traces/SpanPanel"
import { Array as Arr, Option, Schema } from "effect"
import { AppRoute, hrefOf } from "../../../route"
import { orderedSearch } from "../../../route/tanstack-search"
import { type BodyHost, PayloadCopyButton } from "./Bodies"
import { type SessionData, viewOf } from "./data"
import { SessionMessage as Msg, type SpanDetailTab, type SpanPanelState } from "./messages"
import { CATEGORY_ICON, CATEGORY_TEXT } from "./span-visuals"
import {
	type DetailRead,
	DetailsSection,
	type LogsRead,
	LogsSection,
	MetaStrip,
	ToolCallsSection,
} from "./SpanPopoverDetails"
import { MessagesSection, POPOVER_KEY } from "./SpanPopoverMessages"

type H = Html.H<Msg>

const encodePrettyJson = Schema.encodeSync(Schema.fromJsonString(Schema.Unknown, { space: 2 }))

export const SPAN_DIALOG_ID = "agent-session-span"
const CLOSE_TOOLTIP_ID = "agent-session-span-close"

/** Each span opens on its own payload until the reader picks a tab: an error, messages, a tool call. */
export const activeTab = (
	spanTab: SpanDetailTab | null,
	span: AiSessionSpan,
	toolResults: SessionToolResults,
): SpanDetailTab =>
	spanTab ??
	(spanFailed(span)
		? "details"
		: spanMessages(span).length > 0
			? "messages"
			: spanToolCalls(span, toolResults).length > 0
				? "tools"
				: "details")

/** Every popover disclosure of a span starts with this key. */
export const popoverKeyOf = (spanId: string) => `${POPOVER_KEY}:${spanId}`

export type PopoverSpan = Readonly<{ span: AiSessionSpan; turn: SessionTurn }>

/** The selected span among the session's, with its turn. */
export const findSpan = (data: SessionData, spanId: string | undefined): PopoverSpan | undefined =>
	Option.getOrUndefined(
		Option.map(Option.fromUndefinedOr(spanId), (spanId) =>
			Option.getOrUndefined(
				Arr.findFirst(
					Arr.flatMap(data.turns, (turn) => Arr.map(turn.spans, (span) => ({ span, turn }))),
					({ span }) => span.spanId === spanId,
				),
			),
		),
	)

const OVERLAY_VIEWS = new Set(["overview", "trace", "flow"])

/** The span the overlay shows: selected in a view that draws it, and among the session's spans. */
export const popoverSpanOf = (
	search: Readonly<{ view?: string | undefined; span?: string | undefined }>,
	data: SessionData,
): PopoverSpan | undefined =>
	OVERLAY_VIEWS.has(viewOf(search.view)) ? findSpan(data, search.span) : undefined

export type SpanPopoverInputs = Readonly<{
	span: AiSessionSpan
	toolResults: SessionToolResults
	/** The Flow names the span's turn. */
	turnOrdinal: string | undefined
	/** Offered only where the reader is not already in the Traces view. */
	isTraceDoor: boolean
	timeZone: string
	nowMs: number
	spanTab: SpanDetailTab | null
	panel: SpanPanelState
	detail: DetailRead
	logs: LogsRead
}>

/** The same wording the waterfall's headers use for the fallback partition. */
export const turnOrdinal = (turn: SessionTurn): string =>
	`${turn.anchorKind === "trace" ? "Segment" : "Turn"} ${turn.index}`

const TabCount = (h: H, count: number | string | null) =>
	count === 0 || count === null
		? []
		: [Typography(h, { size: "3xs", tone: "muted", numeric: true }).children(String(count))]

const isSpanTab = (value: string): value is SpanDetailTab =>
	value === "details" || value === "messages" || value === "tools" || value === "logs"

const TabStrip = (h: H, active: SpanDetailTab, messageCount: number, toolCount: number, logs: LogsRead) =>
	ToggleGroup(h, {
		label: "Span detail",
		values: [active],
		highlightedIndex: null,
		// Clicking the pressed tab keeps it.
		onClick: (value) => Msg.PickedSpanTab({ tab: isSpanTab(value) && value !== active ? value : null }),
		onArrow: () => Msg.Ignored(),
		items: [
			{ value: "details", label: "Details" },
			{ value: "messages", label: "Messages", children: ["Messages", ...TabCount(h, messageCount)] },
			{ value: "tools", label: "Tool calls", children: ["Tool calls", ...TabCount(h, toolCount)] },
			{ value: "logs", label: "Logs", children: ["Logs", ...TabCount(h, logCount(logs))] },
		],
		size: "xs",
	})

const CloseButton = (h: H) =>
	IconButton(h, { label: "Close span detail", hasTooltip: false }, [Icon(h, "XmarkIcon")]).on(
		"click",
		Msg.ClickedCloseSpan(),
	)

const TitleRow = (h: H, inputs: SpanPopoverInputs, closeButton: View.Content<Msg>) => {
	const { span } = inputs
	const category = classifyAiSpan(span)
	const isErrored = spanFailed(span)
	const subtitle = Arr.join(
		Arr.filter(
			[inputs.turnOrdinal, spanModel(span), formatDuration(span.durationMs)],
			(part): part is string => part !== undefined,
		),
		" · ",
	)
	return HStack(h, {
		align: "center",
		wrap: true,
		className: "shrink-0 gap-x-3 gap-y-1 px-5 pt-4 pb-3",
	}).children(
		Icon(h, isErrored ? "CircleXmarkIcon" : CATEGORY_ICON[category], {
			size: 14,
			className: cn("shrink-0", isErrored ? "text-severity-error" : CATEGORY_TEXT[category]),
		}),
		Typography(h, {
			size: "sm",
			weight: "medium",
			mono: true,
			truncate: true,
			className: "min-w-0",
		}).children(span.spanName),
		subtitle !== "" && Typography(h, { size: "xs", tone: "muted" }).children(subtitle),
		HStack(h, { gap: "2", className: "ml-auto" }).children(
			inputs.isTraceDoor &&
				Button(h, { variant: "outline", size: "xs" }, ["Open in Traces view"]).on(
					"click",
					Msg.ClickedOpenInTraceView(),
				),
			closeButton,
		),
	)
}

/** The title and tab strip are fixed chrome; only the payload under them scrolls. */
const Expansion = (h: H, host: BodyHost, inputs: SpanPopoverInputs, closeButton: View.Content<Msg>) => {
	const { span, toolResults, timeZone } = inputs
	const messages = spanMessages(span)
	const toolCalls = spanToolCalls(span, toolResults)
	const active = activeTab(inputs.spanTab, span, toolResults)
	const keyPrefix = popoverKeyOf(span.spanId)
	const panelInputs = { span, state: inputs.panel, timeZone, nowMs: inputs.nowMs }
	const section = () => {
		switch (active) {
			case "details":
				return DetailsSection(h, host, panelInputs, inputs.detail, toolCalls, keyPrefix)
			case "messages":
				return MessagesSection(h, host, messages, span, keyPrefix)
			case "tools":
				return ToolCallsSection(h, host, span, toolCalls, keyPrefix)
			case "logs":
				return LogsSection(h, inputs.logs, timeZone)
		}
	}
	return VStack(h, { shrink: true, className: "min-h-0 grow text-left" }).children(
		TitleRow(h, inputs, closeButton),
		HStack(h, {
			gap: "2",
			align: "center",
			wrap: true,
			className: "shrink-0 border-border border-b px-5 pb-2",
		}).children(
			TabStrip(h, active, messages.length, toolCalls.length, inputs.logs),
			HStack(h, { gap: "2", className: "ml-auto" }).children(
				PayloadCopyButton(h, host, {
					key: `${keyPrefix}:json`,
					value: encodePrettyJson(span),
					label: "Span JSON",
					idleLabel: "Copy JSON",
					iconSize: 12,
					variant: "outline",
					size: "sm",
					className: "h-6.5 gap-1.5 text-xs",
					hasTooltip: false,
				}),
				LinkButton(
					h,
					{
						variant: "outline",
						size: "sm",
						className: "h-6.5 gap-1.5",
						href: `${hrefOf(AppRoute.Trace({ traceId: span.traceId, search: {} }))}${orderedSearch(
							[
								["t", span.timestamp],
								["spanId", span.spanId],
							],
						)}`,
					},
					["Open in Traces", Icon(h, "ExternalLinkIcon")],
				),
			),
		),
		h.div
			.class("min-h-0 grow overflow-y-auto overscroll-contain px-5 pb-6")
			.children(MetaStrip(h, panelInputs), section()),
	)
}

/** The overlay, open exactly while the active view has a span selected; its close carries a keyboard tooltip. */
export const SpanPopover = (h: H, host: BodyHost, inputs: SpanPopoverInputs | undefined) =>
	Tooltip(h, {
		key: CLOSE_TOOLTIP_ID,
		props: { id: CLOSE_TOOLTIP_ID },
		view: (tooltip) =>
			Dialog(h, {
				key: SPAN_DIALOG_ID,
				props: { id: SPAN_DIALOG_ID, kind: "dialog", open: inputs !== undefined, hasTrigger: false },
				onEmit: () => Msg.ClickedCloseSpan(),
				view: (dialog) =>
					DialogPortal(h, dialog, {
						showCloseButton: false,
						hasTitle: false,
						hasDescription: false,
						isBottomStickOnMobile: false,
						className: cn(
							"h-[86vh] w-[86vw] max-w-none",
							"max-sm:h-[calc(100dvh-2rem)] max-sm:w-[calc(100vw-2rem)]",
						),
					})?.children(
						inputs !== undefined &&
							VStack(h, { shrink: true, className: "min-h-0 grow" })
								.attr("data-slot", "span-popover")
								.children(Expansion(h, host, inputs, tooltip.trigger(CloseButton(h)))),
						TooltipPortal(h, tooltip, { layout: "icon-button" })?.children("Close span detail"),
					) ?? h.text(""),
			}),
	})
