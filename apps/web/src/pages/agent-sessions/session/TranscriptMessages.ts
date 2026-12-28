/** The transcript's turn chapters and its user, system and thinking blocks. */
import type { Html } from "effect/ui/html"
import { formatCost, type SessionTurn, tokenFlowLabel, type TranscriptRow } from "@maple/agent-sessions"
import { countLabel, formatDuration } from "@maple/ui/lib/format"
import { cn } from "@maple/ui/lib/utils"
import { SubtleSeparator } from "@maple/views/kit/Display"
import { Heading } from "@maple/views/kit/Heading"
import { DisclosureChevron } from "@maple/views/kit/DisclosureChevron"
import { Icon } from "@maple/views/kit/Icon"
import { Pressable } from "@maple/views/kit/Pressable"
import { FillRule } from "@maple/views/kit/Rule"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { TextLinkButton } from "@maple/views/kit/TextLink"
import { tooltipTrigger } from "@maple/views/kit/TooltipTrigger"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr } from "effect"
import {
	type BodyHost,
	ClampedBody,
	type ClampLines,
	disclosed,
	firstLine,
	messageBody,
	PayloadCopyButton,
	ViewSwitch,
} from "./Bodies"
import { FailedBadge } from "./Kit"
import { SessionMessage as Msg } from "./messages"
import { Avatar, Clock, clockOf, IndentLanes, LABEL, META, ON_HOVER, Row, SPEAKER } from "./TranscriptShell"

type H = Html.H<Msg>

/** The chosen reading of a captured message, clamped. */
export const MessageBodyView = (
	h: H,
	host: BodyHost,
	options: Readonly<{ text: string; rowKey: string; clampLines?: ClampLines; proseClassName?: string }>,
) => {
	const body = messageBody(options.text)
	const isRaw = disclosed(host.openRows, `${options.rowKey}:raw`, false)
	return ClampedBody(h, host, {
		text: isRaw ? options.text : body.formatted,
		textKey: `${options.rowKey}:text`,
		rendering: isRaw ? "text" : body.rendered,
		isMono: !isRaw && body.rendered === "json",
		clampLines: options.clampLines,
		proseClassName: options.proseClassName,
	})
}

/** The rendered/raw switch of a message row, keyed `${rowKey}:raw`. */
export const RowViewSwitch = (h: H, host: BodyHost, rowKey: string, text: string, className?: string) => {
	const isRaw = disclosed(host.openRows, `${rowKey}:raw`, false)
	return ViewSwitch(h, {
		rendered: messageBody(text).rendered,
		isRaw,
		rawKey: `${rowKey}:raw`,
		className: className ?? (isRaw ? undefined : ON_HOVER),
	})
}

const turnOrdinal = (turn: SessionTurn): string =>
	`${turn.anchorKind === "trace" ? "Segment" : "Turn"} ${turn.index}`

const summariseTurn = (chapter: Extract<TranscriptRow, { kind: "turn" }>): string =>
	Arr.join(
		[
			countLabel(chapter.llmCalls, "LLM call"),
			...(chapter.toolNames.length > 0 ? [Arr.join(chapter.toolNames, ", ")] : []),
		],
		" · ",
	)

const Rule = (h: H) => SubtleSeparator(h, "horizontal", "flex-1")

export const TurnChapter = (
	h: H,
	chapter: Extract<TranscriptRow, { kind: "turn" }>,
	timeZone: string,
	isCollapsed: boolean,
) => {
	const { turn } = chapter
	const detail = Arr.join(
		Arr.filter(
			[
				turn.agentName,
				countLabel(turn.traceIds.length, "trace"),
				countLabel(chapter.aiSpanCount, "agent span"),
			],
			(part) => part !== undefined,
		),
		" · ",
	)
	return Heading(h, {
		level: 3,
		variant: "subsection",
		className: "mt-7 flex items-center px-2 pb-1",
	}).children(
		...IndentLanes(h, chapter.depth),
		Pressable(h, {
			// The chapter's own spans set their type; the weight they inherit stays normal.
			className: cn(
				"group/turn flex min-w-0 max-w-[924px] flex-1 items-center gap-2.5 rounded-xs text-left font-normal",
				"focus-visible:ring-ring focus-visible:ring-inset",
			),
		})
			.attrs({ "aria-expanded": isCollapsed ? "false" : "true", title: detail })
			.on("click", Msg.ToggledTurn({ turnId: turn.id }))
			.children(
				!isCollapsed && Rule(h),
				isCollapsed
					? Icon(h, "ChevronRightIcon", { size: 12, className: "shrink-0 text-muted-foreground" })
					: Icon(h, "ChevronDownIcon", {
							size: 12,
							className:
								"shrink-0 text-muted-foreground opacity-0 group-hover/turn:opacity-100",
						}),
				h.span
					.class(
						cn(
							"shrink-0 font-medium text-muted-foreground text-xs group-hover/turn:text-foreground",
						),
					)
					.children(turnOrdinal(turn)),
				turn.failed && FailedBadge(h),
				...(isCollapsed
					? [
							h.span
								.class(cn("min-w-0 shrink truncate text-ui text-foreground"))
								.children(
									turn.label ??
										Typography(h, { tone: "muted", className: "italic" }).children(
											"no prompt captured",
										),
								),
							Typography(h, { ...META, className: cn("min-w-0", "grow basis-0") }).children(
								summariseTurn(chapter),
							),
						]
					: []),
				Typography(h, { ...META, className: cn("min-w-0", "shrink-0") }).children(
					chapter.usage.tokens.total > 0 && `${tokenFlowLabel(chapter.usage.tokens)} · `,
					chapter.usage.cost !== undefined && `${formatCost(chapter.usage.cost)} · `,
					clockOf(turn.startMs, timeZone),
					" · ",
					formatDuration(turn.durationMs),
				),
				!isCollapsed && Rule(h),
			),
	)
}

export const EmptyTurnRow = (h: H, chapter: Extract<TranscriptRow, { kind: "empty-turn" }>) =>
	Row(h, { depth: chapter.depth, className: "pt-2", isFlush: true }, [
		HStack(h, { gap: "2.5", align: "center", className: "text-muted-foreground" }).children(
			Icon(h, "DotsIcon", { size: 14, className: "shrink-0" }),
			Typography(h, { size: "xs", weight: "semibold", className: "shrink-0" }).children(
				turnOrdinal(chapter.turn),
			),
			Typography(h, { size: "xs", truncate: true, className: "min-w-0" }).children(
				"no agent activity (HTTP/DB work only, see Traces)",
			),
			FillRule(h),
		),
	])

type UserRow = Extract<TranscriptRow, { kind: "user" }>

const HistoryToggle = (h: H, host: BodyHost, user: UserRow) => {
	const historyKey = `${user.key}:history`
	const isShown = disclosed(host.openRows, historyKey, false)
	return TextLinkButton(h, { tone: "muted", size: "2xs", className: cn("shrink-0", !isShown && ON_HOVER) })
		.attrs({
			"aria-expanded": isShown ? "true" : "false",
			"data-base-ui-tooltip-trigger": "",
			"data-slot": "tooltip-trigger",
			...tooltipTrigger(
				`${countLabel(user.earlierCount, "earlier message")} re-sent with this one, shown once`,
			),
		})
		.on("click", Msg.ToggledRow({ key: historyKey }))
		.children(isShown ? "hide history" : `+${user.earlierCount} re-sent`)
}

const History = (h: H, host: BodyHost, user: UserRow) =>
	VStack(h, {
		gap: "3",
		className: "rounded-md border border-border-subtle bg-surface-faint p-3",
	}).children(
		Typography(h, { size: "2xs", tone: "muted", as: "p" }).children(
			"The messages this call re-sent, as captured. Tool calls, results and reasoning are only named here; the span's Messages tab has them.",
		),
		...Arr.map(user.history, (message, index) =>
			VStack(h, { gap: "1" })
				.key(String(index))
				.children(
					h.span.class(cn(LABEL, "text-muted-foreground")).children(message.role),
					ClampedBody(h, host, {
						text: Arr.join(
							Arr.map(message.parts, (part) =>
								part.kind === "text" ? part.text : `[${part.kind}]`,
							),
							"\n",
						),
						textKey: `${user.key}:history-${index}`,
						clampLines: 6,
					}),
				),
		),
	)

export const UserBlock = (h: H, host: BodyHost, user: UserRow, timeZone: string, nowMs: number) =>
	Row(h, { depth: user.depth, className: "pt-5" }, [
		VStack(h, { gap: "1.5" }).children(
			HStack(h, { gap: "2", align: "center", justify: "end", className: "h-6" }).children(
				user.earlierCount > 0 && HistoryToggle(h, host, user),
				RowViewSwitch(h, host, user.key, user.text),
				Clock(h, user.startMs, timeZone, nowMs),
				h.span.class(cn(SPEAKER)).children("User"),
				Avatar(h, "UserIcon", "bg-foreground text-background"),
			),
			h.div
				.class(
					cn(
						"mr-8 ml-auto w-fit max-w-[85%] rounded-lg rounded-tr-sm bg-surface-sunken px-3.5 py-2.5",
					),
				)
				.children(MessageBodyView(h, host, { text: user.text, rowKey: user.key })),
			disclosed(host.openRows, `${user.key}:history`, false) && History(h, host, user),
		),
	])

const Chevron = (h: H, isOpen: boolean, className: string) =>
	DisclosureChevron(h, { isOpen, size: 12, className })

const systemCoverage = (calls: number, turnCalls: number): string =>
	calls >= turnCalls
		? calls === 1
			? "sent on 1 call"
			: `sent on all ${calls} calls`
		: `sent on ${calls} of ${turnCalls} calls`

/** System instructions collapse to one line: emitters re-send them on every call. */
export const SystemBlock = (h: H, host: BodyHost, system: Extract<TranscriptRow, { kind: "system" }>) => {
	const isOpen = disclosed(host.openRows, system.key, false)
	return Row(h, { depth: system.depth, className: "pt-3" }, [
		Pressable(h, {
			className:
				"flex w-full items-center gap-2 py-0.5 text-left text-muted-foreground hover:text-foreground active:text-foreground",
		})
			.attr("aria-expanded", isOpen ? "true" : "false")
			.on("click", Msg.ToggledRow({ key: system.key }))
			.children(
				Chevron(h, isOpen, "shrink-0 text-muted-foreground"),
				Typography(h, { size: "xs", weight: "medium", className: "shrink-0" }).children(
					"System prompt",
				),
				!isOpen &&
					h.span
						.class(cn("min-w-0 grow truncate text-foreground-subtle text-xs"))
						.children(firstLine(system.text)),
				h.span.class("grow"),
				// Every prompt row says its call coverage, so two variants in a turn read side by side.
				Typography(h, { ...META, className: cn("min-w-0", "shrink-0") }).children(
					systemCoverage(system.callCount, system.turnCallCount),
				),
			),
		isOpen &&
			HStack(h, {
				gap: "1.5",
				align: "start",
				className: "mt-1 rounded-lg bg-surface-sunken px-3.5 py-2.5",
			}).children(
				h.div.class("min-w-0 grow").children(
					MessageBodyView(h, host, {
						text: system.text,
						rowKey: system.key,
						proseClassName: "text-sm",
					}),
				),
				RowViewSwitch(h, host, system.key, system.text, "self-start"),
				PayloadCopyButton(h, host, {
					key: system.key,
					value: system.text,
					label: "system prompt",
					className: "-my-1 shrink-0",
				}),
			),
	])
}

/** Reasoning: collapsed by default, never set as assistant prose. */
export const ThinkingBlock = (
	h: H,
	host: BodyHost,
	thinking: Extract<TranscriptRow, { kind: "thinking" }>,
	timeZone: string,
) => {
	const isOpen = disclosed(host.openRows, thinking.key, false)
	const { text } = thinking
	return Row(h, { depth: thinking.depth, className: "pt-2" }, [
		Pressable(h, {
			isDisabled: text === undefined,
			// Nothing to expand reads as a plain line, not a dimmed control.
			className:
				"flex w-full items-center gap-2 py-0.5 text-left disabled:cursor-default disabled:opacity-100",
		})
			.attrs({ "aria-expanded": isOpen ? "true" : "false", title: clockOf(thinking.startMs, timeZone) })
			.on("click", Msg.ToggledRow({ key: thinking.key }))
			.children(
				text === undefined
					? h.span.attrs({ "aria-hidden": "true", class: "w-[11px] shrink-0" })
					: Chevron(h, isOpen, "shrink-0 text-chart-5"),
				h.span.class(cn("shrink-0 font-medium text-chart-5 text-xs italic")).children("Thinking"),
				(thinking.redacted || text === undefined) &&
					Typography(h, { size: "xs", tone: "muted", className: "shrink-0" }).children(
						thinking.redacted ? "redacted by the provider" : "no reasoning text captured",
					),
			),
		isOpen &&
			text !== undefined &&
			h.div
				.class(cn("mt-1 mb-1 rounded-lg bg-chart-5/6 px-3.5 py-2.5"))
				.children(ClampedBody(h, host, { text, textKey: `${thinking.key}:text` })),
	])
}
