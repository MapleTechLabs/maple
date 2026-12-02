// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The span popover's Messages tab; its open and raw state lives in `openRows` under the popover's prefix. */
import type { Html } from "@effect/ui/html"
import type { AiSessionSpan } from "@maple/domain/http"
import { callMetaLine, type SpanMessage, type SpanMessagePart } from "@maple/agent-sessions"
import { cn } from "@maple/ui/lib/utils"
import { tryParseJson } from "@maple/views/lib/display-text"
import { SubtleSeparator } from "@maple/views/kit/Display"
import { EmptyMessage } from "@maple/views/kit/Empty"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { Array as Arr, Option, String as Str } from "effect"
import {
	type BodyHost,
	ClampedBody,
	disclosed,
	firstLine,
	jsonPayload,
	messageBody,
	PayloadCopyButton,
	previewOf,
	shownMarkdown,
	ViewSwitch,
} from "./Bodies"
import { SessionMessage as Msg } from "./messages"

type H = Html.H<Msg>

/** The overlay is a reading surface: twice the transcript's clamp before it asks to be expanded. */
const PANEL_CLAMP = 24

/** Every popover disclosure key starts here. */
export const POPOVER_KEY = "popover"

const ROLE_TEXT = new Map([
	["system", "text-muted-foreground"],
	["user", "text-primary"],
	["assistant", "text-chart-2"],
	["tool", "text-chart-4"],
	["reasoning", "text-chart-5"],
])

const roleColor = (role: string): string => ROLE_TEXT.get(Str.toLowerCase(role)) ?? "text-muted-foreground"

/** A message's parts as one preview body; reasoning is labelled rather than dropped. */
const collapsedText = (parts: ReadonlyArray<SpanMessagePart>): string =>
	Str.trim(
		Arr.join(
			Arr.filter(
				Arr.map(parts, (part) => {
					if (part.kind === "text") return part.text
					if (part.kind === "reasoning")
						return part.text === undefined
							? "[thinking, no text captured]"
							: `THINKING\n${part.text}`
					return ""
				}),
				(text) => text !== "",
			),
			"\n",
		),
	)

const PanelBody = (
	h: H,
	host: BodyHost,
	options: Readonly<{ text: string; key: string; isRaw: boolean }>,
) => {
	const body = messageBody(options.text)
	return ClampedBody(h, host, {
		text: options.isRaw ? options.text : body.formatted,
		textKey: `${options.key}:text`,
		rendering: options.isRaw ? "text" : body.rendered,
		isMono: !options.isRaw && body.rendered === "json",
		clampLines: PANEL_CLAMP,
		proseClassName: "text-sm",
	})
}

const PayloadBody = (h: H, host: BodyHost, text: string, copyLabel: string, key: string) => {
	const { formatted, isJson } = jsonPayload(text)
	const isRaw = disclosed(host.openRows, `${key}:raw`, false)
	return HStack(h, {
		gap: "1.5",
		align: "start",
		className: "border-border-subtle border-t bg-surface-well px-2.5 py-2",
	}).children(
		h.div.class("min-w-0 grow").children(
			ClampedBody(h, host, {
				text: isRaw ? text : formatted,
				textKey: `${key}:text`,
				rendering: !isRaw && isJson ? "json" : "text",
				clampLines: PANEL_CLAMP,
				isMono: true,
			}),
		),
		isJson && ViewSwitch(h, { rendered: "json", isRaw, rawKey: `${key}:raw`, className: "self-start" }),
		PayloadCopyButton(h, host, {
			key: `${key}:copy`,
			value: isRaw ? text : formatted,
			label: copyLabel,
			className: "-my-1 shrink-0",
			hasTooltip: false,
		}),
	)
}

/** A tool call or result inside a message, its body behind a json/raw switch. */
export const PayloadCard = (
	h: H,
	host: BodyHost,
	options: Readonly<{
		label: string
		name?: string | undefined
		meta?: string | undefined
		body?: string | undefined
		key: string
	}>,
) =>
	h.div.class("min-w-0 overflow-hidden rounded-md border border-border-subtle").children(
		HStack(h, { gap: "2", align: "center", className: "bg-surface-sunken px-2.5 py-1.5" }).children(
			h.span.attrs({ "aria-hidden": "true", class: "size-1.5 shrink-0 rounded-xs bg-chart-4" }),
			h.span.class("shrink-0 font-medium font-mono text-chart-4 text-xs").children(options.label),
			options.name !== undefined &&
				Typography(h, {
					size: "xs",
					tone: "foreground",
					mono: true,
					truncate: true,
					className: "min-w-0",
				}).children(options.name),
			options.meta !== undefined &&
				h.span
					.class("ml-auto min-w-0 truncate font-mono text-2xs text-foreground-subtle")
					.children(options.meta),
		),
		options.body !== undefined && PayloadBody(h, host, options.body, options.label, options.key),
	)

/** Reasoning is the model thinking, set apart from the reply it precedes. */
const ReasoningPart = (
	h: H,
	host: BodyHost,
	part: Extract<SpanMessagePart, { kind: "reasoning" }>,
	key: string,
) =>
	h.div
		.class("min-w-0 border-chart-5/50 border-l-2 pl-2.5")
		.children(
			Eyebrow(h, { variant: "mono", className: roleColor("reasoning") }, ["Reasoning"]),
			part.redacted || part.text === undefined
				? Typography(h, { size: "xs", tone: "muted", as: "p", className: "italic" }).children(
						part.redacted
							? "Redacted by the provider. The reasoning was returned sealed."
							: "No reasoning text was captured",
					)
				: ClampedBody(h, host, { text: part.text, textKey: `${key}:text`, clampLines: PANEL_CLAMP }),
		)

const MessagePart = (h: H, host: BodyHost, part: SpanMessagePart, isRaw: boolean, key: string) => {
	switch (part.kind) {
		case "text":
			return PanelBody(h, host, { text: part.text, key, isRaw })
		case "reasoning":
			return ReasoningPart(h, host, part, key)
		case "tool_call":
			return PayloadCard(h, host, {
				label: "tool_call",
				name: part.name,
				meta: part.id,
				body: part.argumentsText,
				key,
			})
		default:
			return PayloadCard(h, host, { label: "tool_result", meta: part.id, body: part.resultText, key })
	}
}

const MessageBlock = (h: H, host: BodyHost, message: SpanMessage, span: AiSessionSpan, key: string) => {
	const isRaw = disclosed(host.openRows, `${key}:raw`, false)
	const hasText = Arr.some(message.parts, (part) => part.kind === "text")
	const rendered = Arr.some(
		message.parts,
		(part) => part.kind === "text" && Option.isNone(tryParseJson(part.text)),
	)
		? "md"
		: "json"
	return VStack(h, { gap: "1.5", shrink: true }).children(
		HStack(h, { gap: "2.5" }).children(
			Eyebrow(h, { variant: "mono", className: cn("shrink-0", roleColor(message.role)) }, [
				message.role,
			]),
			message.origin === "output" &&
				Typography(h, {
					size: "2xs",
					tone: "subtle",
					mono: true,
					truncate: true,
					className: "min-w-0",
				}).children(callMetaLine(span)),
			SubtleSeparator(h, "horizontal", "min-w-4 flex-1"),
			hasText && ViewSwitch(h, { rendered, isRaw, rawKey: `${key}:raw` }),
		),
		VStack(h, { gap: "2", shrink: true }).children(
			Arr.map(message.parts, (part, index) => MessagePart(h, host, part, isRaw, `${key}:${index}`)),
		),
	)
}

/** The markdown bodies the Messages tab lays out, for the parse queries. */
export const popoverMarkdown = (
	openRows: ReadonlyArray<string>,
	messages: ReadonlyArray<SpanMessage>,
	keyPrefix: string,
): ReadonlyArray<string> =>
	Arr.flatMap(messages, (message, index) => {
		const key = `${keyPrefix}:msg${index}`
		if (Str.toLowerCase(message.role) === "system")
			return disclosed(openRows, key, false)
				? shownMarkdown(openRows, key, collapsedText(message.parts))
				: []
		if (disclosed(openRows, `${key}:raw`, false)) return []
		return Arr.flatMap(message.parts, (part, partIndex) => {
			if (part.kind !== "text" || messageBody(part.text).rendered !== "md") return []
			const partKey = `${key}:${partIndex}`
			return [disclosed(openRows, `${partKey}:text`, false) ? part.text : previewOf(part.text)]
		})
	})

/** System instructions collapse to one line: they repeat on every call. */
const SystemMessageRow = (h: H, host: BodyHost, message: SpanMessage, key: string) => {
	const isOpen = disclosed(host.openRows, key, false)
	const isRaw = disclosed(host.openRows, `${key}:raw`, false)
	const text = collapsedText(message.parts)
	return Panel(h, { tone: "muted", edge: "subtle" }).children(
		Pressable(h, { className: "flex w-full items-center gap-2 px-2.5 py-2 text-left" })
			.attr("aria-expanded", isOpen ? "true" : "false")
			.on("click", Msg.ToggledRow({ key }))
			.children(
				Icon(h, isOpen ? "ChevronDownIcon" : "ChevronRightIcon", {
					size: 12,
					className: "shrink-0 text-muted-foreground",
				}),
				Eyebrow(h, { variant: "mono", className: "shrink-0" }, [message.role]),
				!isOpen &&
					Typography(h, {
						size: "xs",
						tone: "muted",
						truncate: true,
						className: "min-w-0",
					}).children(firstLine(text)),
			),
		isOpen &&
			HStack(h, { gap: "1.5", align: "start", className: "px-2.5 pb-2.5 pl-8" }).children(
				h.div.class("min-w-0 grow").children(PanelBody(h, host, { text, key, isRaw })),
				ViewSwitch(h, {
					rendered: messageBody(text).rendered,
					isRaw,
					rawKey: `${key}:raw`,
					className: "self-start",
				}),
				PayloadCopyButton(h, host, {
					key: `${key}:copy`,
					value: text,
					label: "system message",
					className: "-my-1 shrink-0",
					hasTooltip: false,
				}),
			),
	)
}

/** The Messages tab: every captured message, system ones folded to a line. */
export const MessagesSection = (
	h: H,
	host: BodyHost,
	messages: ReadonlyArray<SpanMessage>,
	span: AiSessionSpan,
	keyPrefix: string,
) =>
	messages.length === 0
		? EmptyMessage(h).children(
				"No messages were captured on this span. Message capture is opt-in and off by default.",
			)
		: VStack(h, { gap: "4", className: "pb-1" }).children(
				Arr.map(messages, (message, index) =>
					Str.toLowerCase(message.role) === "system"
						? SystemMessageRow(h, host, message, `${keyPrefix}:msg${index}`)
						: MessageBlock(h, host, message, span, `${keyPrefix}:msg${index}`),
				),
			)
