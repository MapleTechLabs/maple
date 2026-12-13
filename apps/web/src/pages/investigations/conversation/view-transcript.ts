// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { MarkdownDocument } from "@/kit/markdown-document"
import type { AnnotationSegment } from "@maple/domain/chat-annotations"
import { stripChatContext } from "@maple/domain/chat-preamble"
import { formatTimestampInTimezone } from "@maple/ui/lib/timezone-format"
import { cn } from "@maple/ui/lib/utils"
import { type MdOverrides, MessageResponse } from "../../../kit/MessageResponse"
import { Bubble, BubbleContent } from "@maple/views/kit/Bubble"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { DotLoader } from "./view-dot-loader"
import { type MinimapState, TurnMinimap } from "./turn-minimap"
import type { MinimapEvent } from "./turn-minimap-mount"
import { MountJumpToMessage, MountMessageScroller } from "./scroller"
import { richTextSegments, transcriptMarkdown } from "./rich-text"
import {
	buildTranscriptRows,
	isMachineTurn,
	isToolPart,
	messageText,
	rendersOwnCard,
	showsThinkingRow,
	toolPartsOf,
} from "./transcript-rows"
import type { ToolPart, UIMessage, UIMessagePart } from "./ui-message"
import { type PanelHost, RunningClock, ToolNodes, ToolStandalone } from "./view-tool"
import { hstackClass, vstackClass } from "@maple/views/kit/stack.helpers"
import { Number as Num, Array as Arr, String as Str } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Button } from "@maple/views/kit/Button"
import { Icon } from "@maple/views/kit/Icon"
import { Marker, MarkerContent, MarkerIcon } from "@maple/views/kit/Marker"
import { Message, MessageContent, MessageFooter } from "@maple/views/kit/Message"
import {
	MessageScroller,
	MessageScrollerButton,
	MessageScrollerContent,
	MessageScrollerItem,
	MessageScrollerViewport,
} from "@maple/views/kit/MessageScroller"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { Typography } from "@maple/views/kit/Typography"

export type MarkdownCache = Readonly<
	Record<string, { readonly document: MarkdownDocument | null; readonly isStale: boolean }>
>

/** Everything a transcript needs from its host besides the messages. */
export type TranscriptHost<M> = PanelHost<M> &
	Readonly<{
		markdown: MarkdownCache
		timeZone: string
		/** The page's clock, for the message times' hover card. */
		nowMs: number
		isLoading: boolean
		readOnly: "resolved" | "transcript" | null
		/** A `?m=` permalink the scroller opens on (`MountMessageScroller`). */
		focusMessageId: string | null
		/** The turn rail's state, and what its mount reports. */
		minimap: MinimapState
		onMinimap: (event: MinimapEvent) => M
		inlineCard?: (segment: Exclude<AnnotationSegment, { type: "text" }>) => View.Content<M>
		ownCard?: (part: ToolPart, messageId: string) => View.Content<M> | null
		/** A sub-agent row; `draw` renders its answer and steps the way the thread does. */
		taskCard?: (
			part: Extract<UIMessagePart, { _tag: "task" }>,
			draw: Readonly<{
				richText: (text: string) => View.Content<M>
				tool: (part: ToolPart) => View.Content<M>
			}>,
		) => View.Content<M>
		markdownOverrides?: MdOverrides<M>
		/** The report card an investigation thread leads with until its own turn lands. */
		fallback?: View.Content<M>
		/** The thread's `submit_diagnosis` turn, which its jump button brings back. */
		jumpMessageId?: string
	}>

const TRANSCRIPT_ITEM = "[content-visibility:visible] [contain-intrinsic-size:none]"
const PART_STACK = vstackClass({ gap: "2" })

const READ_ONLY_LABEL = new Map([
	["resolved", "Investigation resolved · read-only"],
	["transcript", "Agent reasoning log · read-only"],
])

const markdownBody = <M>(h: Html.H<M>, host: TranscriptHost<M>, text: string, className?: string) =>
	// Prose in the sans face; code blocks and inline code stay mono.
	MessageResponse(
		h,
		host.markdown[text]?.document ?? null,
		text,
		cn("font-prose", className),
		undefined,
		host.markdownOverrides,
	)

/** Markdown, split at inline cards when the text carries any. */
export const RichText = <M>(h: Html.H<M>, host: TranscriptHost<M>, text: string) => {
	const body = richTextSegments(text)
	if (body._tag === "Plain") return markdownBody(h, host, text)
	return VStack(h, { gap: "2" }).children(
		Arr.flatMap(body.segments, (segment) => {
			if (segment.type === "text")
				return Str.trim(segment.content) === "" ? [] : [markdownBody(h, host, segment.content)]
			return host.inlineCard === undefined ? [] : [host.inlineCard(segment)]
		}),
	)
}

/** Message parts to nodes; consecutive tool calls collapse into one group. */
const messageParts = <M>(
	h: Html.H<M>,
	host: TranscriptHost<M>,
	message: UIMessage,
): ReadonlyArray<View.Content<M>> => {
	const { nodes, buffer } = Arr.reduce<
		(typeof message.parts)[number],
		{
			nodes: ReadonlyArray<View.Content<M>>
			buffer: ReadonlyArray<ToolPart>
		}
	>(message.parts, { nodes: [], buffer: [] }, (acc, part, index) => {
		const flushed = [...acc.nodes, ...ToolNodes(h, acc.buffer, `tool-${acc.nodes.length}`, host)]
		if (part._tag === "text") {
			const text = stripChatContext(part.text)
			return { nodes: text === "" ? flushed : [...flushed, RichText(h, host, text)], buffer: [] }
		}
		if (part._tag === "task")
			return {
				nodes:
					host.taskCard === undefined
						? flushed
						: [
								...flushed,
								host.taskCard(part, {
									richText: (text) => RichText(h, host, text),
									tool: (leaf) => ToolStandalone(h, leaf, host),
								}),
							],
				buffer: [],
			}
		if (!isToolPart(part)) return acc
		if (rendersOwnCard(part)) {
			const card = host.ownCard?.(part, `${message.id}:${index}`) ?? null
			return { nodes: card === null ? flushed : [...flushed, card], buffer: [] }
		}
		return { nodes: acc.nodes, buffer: [...acc.buffer, part] }
	})
	return [...nodes, ...ToolNodes(h, buffer, `tool-${nodes.length}`, host)]
}

/** The live "Thinking…" row. */
export const StatusMarker = <M>(h: Html.H<M>, label = "Thinking…", hasClock?: boolean) =>
	Marker(h, { variant: "default", className: "text-xs", role: "status" }).children(
		MarkerIcon(h, "size-5").children(DotLoader(h)),
		MarkerContent(h, hstackClass({ gap: "2" })).children(
			h.span.class("shimmer").children(label),
			RunningClock(h, hasClock),
		),
	)

/** Keyed by message id, so the scroller sees rows added, never patched in place. */
const scrollerItem = <M>(
	h: Html.H<M>,
	id: string,
	isAnchor: boolean,
	children: ReadonlyArray<View.Content<M>>,
) =>
	MessageScrollerItem(h, id, { className: TRANSCRIPT_ITEM })
		.attrs({ "data-message-id": id, "data-scroll-anchor": String(isAnchor) })
		.children(children)

const separator = <M>(h: Html.H<M>, text: string) =>
	Marker(h, { variant: "separator" }).children(MarkerContent(h).children(text))

const messageActions = <M>(h: Html.H<M>, host: TranscriptHost<M>, message: UIMessage) => {
	const text = messageText(message)
	const copy = (id: string, value: string, label: string) =>
		CopyButton(h, {
			key: id,
			props: { value, label, size: "icon-xs", iconSize: 12, className: "size-5" },
		})

	return HStack(h, {
		gap: "0.5",
		align: "center",
		className:
			"-my-1 opacity-0 transition-opacity group-hover/message:opacity-100 focus-within:opacity-100 pointer-coarse:opacity-100",
	}).children(
		text === "" ? [] : [copy(`copy:${message.id}`, text, "Message")],
		message.createdAt === undefined
			? []
			: [
					Timestamp(h, {
						value: message.createdAt,
						timeZone: host.timeZone,
						nowMs: host.nowMs,
						label: formatTimestampInTimezone(message.createdAt, {
							timeZone: host.timeZone,
							style: "range",
						}),
						className: "ml-1 text-2xs text-muted-foreground tabular-nums",
					}),
				],
	)
}

const messageItem = <M>(h: Html.H<M>, host: TranscriptHost<M>, message: UIMessage, showThinking: boolean) => {
	const isUser = message.role === "user"
	if (isUser && isMachineTurn(message))
		return scrollerItem(h, message.id, false, [separator(h, "Investigation started")])
	return scrollerItem(h, message.id, isUser, [
		Message(h, { align: isUser ? "end" : "start", className: "text-sm" }).children(
			MessageContent(h).children(
				Bubble(h, {
					variant: isUser ? "secondary" : "ghost",
					align: isUser ? "end" : "start",
				}).children(
					BubbleContent(h, isUser ? "rounded-lg px-3.5 py-2.5 text-sm" : "text-sm").children(
						h.div
							.class(PART_STACK)
							.children(
								messageParts(h, host, message),
								showThinking ? [StatusMarker(h, undefined, host.hasClock)] : [],
							),
					),
				),
				isUser || messageText(message) === ""
					? []
					: [MessageFooter(h, "-mt-1").children(messageActions(h, host, message))],
			),
		),
	])
}

const toolRunItem = <M>(
	h: Html.H<M>,
	host: TranscriptHost<M>,
	id: string,
	messages: ReadonlyArray<UIMessage>,
	showThinking: boolean,
) =>
	scrollerItem(h, id, false, [
		Message(h, { align: "start", className: "text-sm" }).children(
			MessageContent(h).children(
				Bubble(h, { variant: "ghost", align: "start" }).children(
					BubbleContent(h, "text-sm").children(
						h.div
							.class(PART_STACK)
							.children(
								ToolNodes(h, toolPartsOf(messages), id, host),
								showThinking ? [StatusMarker(h, undefined, host.hasClock)] : [],
							),
					),
				),
			),
		),
	])

/** Back to the report once it scrolled away (its Mount shows and presses it). */
const jumpButton = <M>(h: Html.H<M>, messageId: string) =>
	h.div
		.key(`jump:${messageId}`)
		.class("contents")
		.children(
			Button(
				h,
				{
					size: "sm",
					variant: "outline",
					shape: "pill",
					isFloating: true,
					className: "absolute bottom-4 start-4 max-w-[45%]",
				},
				[Icon(h, "PulseIcon"), Typography(h, { truncate: true }).children("Jump to diagnosis")],
			).onMount(MountJumpToMessage({ messageId })),
		)

/** The thread, or `emptyState` centred in its place while there is nothing to scroll. */
export const Transcript = <M>(
	h: Html.H<M>,
	host: TranscriptHost<M>,
	messages: ReadonlyArray<UIMessage>,
	emptyState: () => View.Content<M>,
) => {
	if (messages.length === 0 && host.fallback === undefined)
		return HStack(h, { align: "center", justify: "center", className: "min-h-0 flex-1 px-4 py-6" })
			.key("transcript-empty")
			.children(emptyState())
	const last = messages[Num.decrement(messages.length)]
	const awaitingFirstToken = host.isLoading && last?.role === "user"
	const rows = buildTranscriptRows(messages)
	const readOnlyLabel = host.readOnly === null ? undefined : READ_ONLY_LABEL.get(host.readOnly)
	const isMarkdownPending = Arr.some(
		transcriptMarkdown(messages),
		(text) => host.markdown[text]?.isStale ?? true,
	)
	// Keyed apart from the empty state: patched in place, the scroller's Mount would never run.
	return MessageScroller(h, { key: "transcript-scroller", className: "min-h-0 flex-1" })
		.onMount(MountMessageScroller({ focusMessageId: host.focusMessageId }))
		.children(
			MessageScrollerViewport(h)
				.attrs({ "aria-label": "Messages", role: "region", tabindex: "0" })
				.children(
					MessageScrollerContent(h, { className: "mx-auto w-full max-w-3xl gap-4 px-4 py-6" })
						.attrs({
							"aria-relevant": "additions",
							"data-markdown-pending": isMarkdownPending ? "" : undefined,
							role: "log",
						})
						.children(
							readOnlyLabel === undefined
								? []
								: [scrollerItem(h, "__read-only", false, [separator(h, readOnlyLabel)])],
							host.fallback === undefined
								? []
								: [scrollerItem(h, "__fallback-diagnosis", false, [host.fallback])],
							Arr.map(rows, (row) => {
								if (row.kind === "tool-run") {
									const lastOfRun = row.messages[Num.decrement(row.messages.length)]
									const thinking =
										lastOfRun !== undefined &&
										showsThinkingRow(lastOfRun, host.isLoading, lastOfRun.id === last?.id)
									return toolRunItem(h, host, row.id, row.messages, thinking)
								}
								return messageItem(
									h,
									host,
									row.message,
									showsThinkingRow(
										row.message,
										host.isLoading,
										row.message.id === last?.id,
									),
								)
							}),
							awaitingFirstToken
								? [
										scrollerItem(h, "__status", false, [
											StatusMarker(h, undefined, host.hasClock),
										]),
									]
								: [],
							h.div.key("__spacer").attrs({
								"aria-hidden": "true",
								"data-message-scroller-spacer": "",
								hidden: "",
							}),
						),
				),
			TurnMinimap(h, rows, host.minimap, host.onMinimap),
			MessageScrollerButton(h),
			host.jumpMessageId === undefined ? [] : [jumpButton(h, host.jumpMessageId)],
		)
}
