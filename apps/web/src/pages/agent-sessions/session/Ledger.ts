// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The Overview's tool ledger: each tool's calls, failures and times, its calls on the session's axis. */
import type { Html } from "effect/ui/html"
import type { SessionSummary, SessionToolCall, SessionToolUsage } from "@maple/agent-sessions"
import { formatDuration, formatNumber } from "@maple/ui/lib/format"
import { formatSessionDuration } from "@maple/ui/lib/replay-format"
import { cn } from "@maple/ui/lib/utils"
import { Separator } from "@maple/views/kit/Display"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { KeyValue, KeyValueList } from "@maple/views/kit/KeyValue"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { styleText } from "@maple/views/kit/style-text"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Number as Num, Array as Arr } from "effect"
import { buildSessionAxis, type SessionAxis } from "../model/kit/session-axis"
import { SectionHeading } from "../../../kit/SectionHeading"
import { ErrorChip } from "../Marks"
import { DisclosureChevron, openSpan } from "./Kit"
import { SessionMessage as Msg } from "./messages"

type H = Html.H<Msg>

const LEDGER_NAME = "w-44 min-w-0 shrink-0"
const LEDGER_COUNT = "w-11 shrink-0 text-right"
const LEDGER_TIME = "w-16 shrink-0 text-right"

const callWhen = (event: SessionToolCall, sessionStartMs: number): string => {
	const offsetMs = Num.subtract(event.startMs, sessionStartMs)
	const at = `${offsetMs <= 0 ? "0s" : formatSessionDuration(offsetMs)} in, ${formatDuration(event.durationMs)}`
	return event.turnIndex === undefined ? at : `turn ${event.turnIndex}, ${at}`
}

const callTitle = (toolName: string, event: SessionToolCall, sessionStartMs: number): string => {
	const where = `${toolName} · ${callWhen(event, sessionStartMs)}`
	return event.failed ? `${where} · ${event.errorLabel ?? "error"}` : where
}

const LedgerHeader = (h: H, summary: SessionSummary) => {
	const calls = Arr.reduce(summary.tools, 0, (total, tool) => Num.sum(total, tool.calls))
	const failed = Arr.reduce(summary.tools, 0, (total, tool) => Num.sum(total, tool.failed))
	const toolMs = Arr.reduce(summary.tools, 0, (total, tool) => Num.sum(total, tool.totalMs))
	return HStack(h, {
		align: "baseline",
		justify: "between",
		wrap: true,
		className: "gap-x-5 gap-y-2",
	}).children(
		SectionHeading(h, { variant: "eyebrow", as: "h3", title: "Tools", className: "mb-0" }),
		summary.tools.length > 0 &&
			HStack(h, { align: "baseline", wrap: true, className: "gap-x-4 gap-y-1" }).children(
				KeyValueList(h, { layout: "inline" }).children(
					KeyValue(h, { label: "Distinct", mono: true, valueClassName: "font-semibold" }, [
						formatNumber(summary.tools.length),
					]),
					KeyValue(h, { label: "Calls", mono: true, valueClassName: "font-semibold" }, [
						formatNumber(calls),
					]),
					KeyValue(
						h,
						{ label: "Tool time", mono: true, valueClassName: "font-semibold text-chart-4" },
						[formatDuration(toolMs)],
					),
				),
				failed > 0 &&
					ErrorChip(h, { iconName: "GearIcon", count: failed, noun: "failed call", tone: "warn" }),
			),
	)
}

const LedgerColumns = (h: H, axis: SessionAxis) =>
	Eyebrow(h, { as: "div", className: "flex items-end gap-4 border-b pb-2" }, [
		h.span.class(LEDGER_NAME).children("Tool"),
		h.span.class(LEDGER_COUNT).children("Calls"),
		h.span.class(LEDGER_COUNT).children("Fail"),
		h.span.class(LEDGER_TIME).children("Total"),
		h.span.class(LEDGER_TIME).children("Slowest"),
		h.span.class("relative h-3.5 min-w-0 grow").children(
			...Arr.flatMap(axis.ticks, (tick) =>
				tick.fraction === 0
					? []
					: [
							h.span
								.key(tick.label)
								.attrs({
									class: cn(
										"absolute top-0 whitespace-nowrap font-mono font-normal text-3xs normal-case tracking-normal",
										tick.fraction < 0.92 && "-translate-x-1/2",
									),
									style: styleText(
										tick.fraction < 0.92
											? { left: `${Num.multiply(tick.fraction, 100)}%` }
											: {
													right: `${Num.multiply(Num.subtract(1, tick.fraction), 100)}%`,
												},
									),
								})
								.children(tick.label),
						],
			),
		),
	])

const CallLane = (
	h: H,
	openSpanId: string | undefined,
	tool: SessionToolUsage,
	axis: SessionAxis,
	sessionStartMs: number,
) =>
	h.span.class("relative h-6 min-w-0 grow").children(
		Separator(h, "horizontal", "absolute top-1/2 left-0"),
		...Arr.map(tool.events, (event) =>
			Pressable(h, {
				className: cn(
					"absolute rounded-2xs",
					event.failed ? "top-[5px] h-3.5 bg-severity-error" : "top-[7px] h-2.5 bg-chart-4",
				),
			})
				.key(event.spanId)
				.attrs({
					"aria-haspopup": "dialog",
					style: styleText({
						left: `min(${Num.multiply(axis.fraction(event.startMs), 100)}%, 100% - 3px)`,
						width: `max(3px, ${Num.multiply(Num.divideUnsafe(event.durationMs, axis.totalMs), 100)}%)`,
					}),
					title: callTitle(tool.name, event, sessionStartMs),
				})
				.on("click", openSpan(openSpanId, event.spanId))
				.children(h.span.class("sr-only").children(callTitle(tool.name, event, sessionStartMs))),
		),
	)

const FailedCallRow = (
	h: H,
	openSpanId: string | undefined,
	event: SessionToolCall,
	sessionStartMs: number,
) =>
	HStack(h, {
		align: "baseline",
		wrap: true,
		className: "gap-x-3 gap-y-1 border-severity-error border-l-2 bg-severity-error-a1 py-1.5 pr-2 pl-2.5",
	})
		.key(event.spanId)
		.children(
			Typography(h, { size: "xs", tone: "error", weight: "medium", mono: true }).children(
				event.errorLabel ?? "error",
			),
			Typography(h, { size: "xs", tone: "muted", mono: true }).children(
				callWhen(event, sessionStartMs),
			),
			event.errorDetail !== undefined &&
				Typography(h, { size: "xs", tone: "muted", className: "min-w-0" }).children(
					event.errorDetail,
				),
			TextLinkButton(h, { size: "xs", className: "ml-auto" })
				.attr("aria-haspopup", "dialog")
				.on("click", openSpan(openSpanId, event.spanId))
				.children("Open span", Icon(h, "ArrowRightIcon")),
		)

const countClass = (className?: string) =>
	cn(LEDGER_COUNT, typographyClass({ size: "xs", numeric: true }), className)

const LedgerRow = (
	h: H,
	options: Readonly<{ openSpanId: string | undefined; ledgerOpen: string | null }>,
	tool: SessionToolUsage,
	axis: SessionAxis,
	sessionStartMs: number,
) => {
	const failures = Arr.filter(tool.events, (event) => event.failed)
	const isDisclosable = tool.description !== undefined || failures.length > 0
	const isExpanded = options.ledgerOpen === tool.name
	return VStack(h, { className: tool.failed > 0 ? "bg-severity-error-a1" : undefined })
		.key(tool.name)
		.children(
			HStack(h, { gap: "4", align: "center", className: "h-6" }).children(
				isDisclosable
					? Pressable(h, {
							className: cn(
								LEDGER_NAME,
								"flex items-center gap-1.5 text-left hover:text-primary active:text-primary",
							),
						})
							.attr("aria-expanded", isExpanded ? "true" : "false")
							.on("click", Msg.ToggledLedgerTool({ name: tool.name }))
							.children(
								DisclosureChevron(h, { isOpen: isExpanded, size: 9 }),
								TruncatedText(h, { text: tool.name, mono: true, className: "text-xs" }),
							)
					: TruncatedText(h, {
							text: tool.name,
							mono: true,
							className: cn(LEDGER_NAME, "pl-[calc(--spacing(4)-1px)] text-xs"),
						}),
				h.span.class(countClass()).children(String(tool.calls)),
				h.span
					.class(countClass(tool.failed > 0 ? "text-severity-error" : "text-foreground-faint"))
					.children(String(tool.failed)),
				h.span
					.class(cn(LEDGER_TIME, typographyClass({ size: "xs", numeric: true })))
					.children(formatDuration(tool.totalMs)),
				h.span
					.class(cn(LEDGER_TIME, typographyClass({ size: "xs", tone: "muted", numeric: true })))
					.children(formatDuration(tool.slowestMs)),
				CallLane(h, options.openSpanId, tool, axis, sessionStartMs),
			),
			isExpanded &&
				VStack(h, { gap: "2", className: "py-2 pr-3 pl-[calc(--spacing(4)-1px)]" }).children(
					tool.description !== undefined &&
						h.p
							.class("max-w-[70ch] text-muted-foreground text-xs leading-relaxed")
							.children(tool.description),
					...Arr.map(failures, (event) =>
						FailedCallRow(h, options.openSpanId, event, sessionStartMs),
					),
				),
		)
}

export const ToolLedger = (
	h: H,
	options: Readonly<{ openSpanId: string | undefined; ledgerOpen: string | null }>,
	summary: SessionSummary,
) => {
	const axis = buildSessionAxis({ startMs: summary.startMs, endMs: summary.endMs, collapsedGaps: [] })
	return VStack(h, { gap: "3", as: "section", className: "scroll-mt-14" })
		.attr("data-session-tools", "")
		.children(
			LedgerHeader(h, summary),
			summary.tools.length === 0
				? Typography(h, { size: "xs", tone: "muted", as: "p" }).children("no tool calls")
				: VStack(h).children(
						LedgerColumns(h, axis),
						...Arr.map(summary.tools, (tool) =>
							LedgerRow(h, options, tool, axis, summary.startMs),
						),
					),
		)
}
