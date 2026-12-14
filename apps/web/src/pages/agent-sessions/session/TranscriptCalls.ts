// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/** The transcript's model calls: assistant replies, prompts without replies, structure-only rows and tool cards. */
import type { Html } from "effect/ui/html"
import type { AiSessionSpan } from "@maple/domain/http"
import { callMetaLine, callMetaParts, spanModel, type TranscriptRow } from "@maple/agent-sessions"
import { formatDuration } from "@maple/ui/lib/format"
import { shortId } from "@maple/ui/lib/ids"
import { cn } from "@maple/ui/lib/utils"
import { Icon } from "@maple/views/kit/Icon"
import { Panel } from "@maple/views/kit/Panel"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Timestamp } from "@maple/views/kit/Timestamp"
import { TruncatedText } from "@maple/views/kit/TruncatedText"
import { Typography } from "@maple/views/kit/Typography"
import type { IconName } from "@maple/views/kit/icon.helpers"
import { typographyClass } from "@maple/views/kit/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import { type BodyHost, ClampedBody, disclosed, jsonPayload, PayloadCopyButton, ViewSwitch } from "./Bodies"
import { FailedBadge } from "./Kit"
import { SessionMessage as Msg } from "./messages"
import { ToolIo, ToolIoSummary } from "./ToolIo"
import { MessageBodyView, RowViewSwitch } from "./TranscriptMessages"
import { Avatar, Clock, clockOf, InlineNote, META, ON_HOVER, Row, SPEAKER } from "./TranscriptShell"

type H = Html.H<Msg>
type AssistantRow = Extract<TranscriptRow, { kind: "assistant" }>

export type CallState = Readonly<{
	isContinued: boolean
	isSelected: boolean
	timeZone: string
	nowMs: number
}>

const Mono = (h: H, text: string) => Typography(h, { mono: true }).children(text)

const AssistantError = (h: H, host: BodyHost, assistant: AssistantRow) => {
	const message = assistant.span.statusMessage
	const error = jsonPayload(message)
	const rawKey = `${assistant.key}:error-raw`
	const isRaw = disclosed(host.openRows, rawKey, false)
	return VStack(h, { gap: "1.5", className: "pt-2.5" }).children(
		message !== "" &&
			HStack(h, { gap: "1.5", align: "start" }).children(
				h.div.class("min-w-0 grow").children(
					ClampedBody(h, host, {
						text: isRaw ? message : error.formatted,
						textKey: `${assistant.key}:error-text`,
						rendering: !isRaw && error.isJson ? "json" : "text",
						isMono: true,
						clampLines: 14,
						toneClass: "text-ui text-severity-error",
					}),
				),
				error.isJson && ViewSwitch(h, { rendered: "json", isRaw, rawKey, className: "self-start" }),
				PayloadCopyButton(h, host, {
					key: `${assistant.key}:error`,
					value: isRaw ? message : error.formatted,
					label: "error message",
					className: "-my-1 shrink-0",
				}),
			),
		Typography(h, { size: "xs", tone: "muted", as: "p" }).children("No reply was produced by this call"),
	)
}

const AssistantHeader = (h: H, assistant: AssistantRow, state: CallState) => {
	const model = spanModel(assistant.span)
	const timing = callMetaParts(assistant.span, { usage: false }).slice(model === undefined ? 0 : 1)
	const { isContinued, isSelected } = state
	return Pressable(h, { isSelected, className: "flex min-w-0 grow items-center gap-2 text-left" })
		.on("click", Msg.ClickedSpan({ spanId: isSelected ? undefined : assistant.span.spanId }))
		.children(
			// A continued call keeps a quieter speaker label, so its clock never sits alone over the text.
			h.span
				.class(
					!isContinued || assistant.failed
						? cn(SPEAKER)
						: cn(SPEAKER, "font-medium text-muted-foreground"),
				)
				.children("Assistant"),
			assistant.failed && FailedBadge(h),
			Clock(h, assistant.startMs, state.timeZone, state.nowMs),
			assistant.span.genAi.errorType !== undefined &&
				Typography(h, { size: "2xs", tone: "error", mono: true, className: "shrink-0" }).children(
					assistant.span.genAi.errorType,
				),
			!isContinued &&
				model !== undefined &&
				Typography(h, { ...META, className: cn("min-w-0", "shrink-0") }).children(model),
			Typography(h, { ...META, className: cn("min-w-0", !isSelected && ON_HOVER) }).children(
				Arr.join(timing, " · "),
			),
		)
}

export const AssistantBlock = (h: H, host: BodyHost, assistant: AssistantRow, state: CallState) => {
	const { text } = assistant
	const hasFace = !state.isContinued || assistant.failed
	return Row(
		h,
		{
			depth: assistant.depth,
			avatar: hasFace
				? Avatar(
						h,
						assistant.failed ? "CircleWarningIcon" : "PixelSparkleIcon",
						assistant.failed
							? "bg-severity-error-a2 text-severity-error"
							: "bg-chart-2/15 text-chart-2",
					)
				: undefined,
			className: cn(
				"rounded-lg py-1.5",
				state.isContinued ? "mt-1" : "mt-3",
				state.isSelected && "bg-card ring-1 ring-border",
			),
		},
		[
			HStack(h, { gap: "2", align: "center", className: "h-6" }).children(
				AssistantHeader(h, assistant, state),
				text !== undefined && RowViewSwitch(h, host, assistant.key, text),
			),
			text !== undefined &&
				h.div.class("pt-1").children(MessageBodyView(h, host, { text, rowKey: assistant.key })),
			assistant.failed && AssistantError(h, host, assistant),
			!assistant.failed &&
				!assistant.toolCallsOnly &&
				text === undefined &&
				InlineNote(
					h,
					[
						"The reply isn't captured. This emitter recorded the request but not",
						" ",
						Mono(h, "gen_ai.output.messages"),
						", so the call's text is gone. It did not fail.",
					],
					"mt-2.5",
				),
		],
	)
}

export const PromptBlock = (
	h: H,
	host: BodyHost,
	prompt: Extract<TranscriptRow, { kind: "prompt" }>,
	timeZone: string,
	nowMs: number,
) =>
	Row(
		h,
		{
			depth: prompt.depth,
			avatar: Avatar(h, "PixelSparkleIcon", "bg-chart-2/15 text-chart-2"),
			className: "pt-4",
		},
		[
			VStack(h, { gap: "1.5" }).children(
				HStack(h, { gap: "2", align: "center", className: "h-6" }).children(
					h.span.class(cn(SPEAKER)).children("Prompt"),
					Clock(h, prompt.startMs, timeZone, nowMs),
					Typography(h, { ...META, className: cn("min-w-0", ON_HOVER) }).children(
						callMetaLine(prompt.span, { usage: false }),
						" · ",
						prompt.span.serviceName,
					),
					h.span.class("grow"),
					RowViewSwitch(h, host, prompt.key, prompt.text),
				),
				MessageBodyView(h, host, { text: prompt.text, rowKey: prompt.key }),
				InlineNote(h, [
					"The reply isn't captured. This emitter records",
					" ",
					Mono(h, "gen_ai.input.messages"),
					" but not",
					" ",
					Mono(h, "gen_ai.output.messages"),
					". The call finished normally, but the text is gone.",
				]),
			),
		],
	)

type StructureCategory = "tool" | "agent" | "inference"

const STRUCTURE_ICON = {
	tool: "GearIcon",
	agent: "FaceRobotIcon",
	inference: "PixelSparkleIcon",
} satisfies Record<StructureCategory, IconName>
const STRUCTURE_TONE = {
	tool: "text-chart-4",
	agent: "text-chart-1",
	inference: "text-chart-2",
} satisfies Record<StructureCategory, string>

const structureMeta = (
	span: AiSessionSpan,
	category: StructureCategory,
): Readonly<{ shown: string; onHover: string }> => {
	if (category === "tool") return { shown: `${span.serviceName} · payloads not captured`, onHover: "" }
	if (category === "agent") return { shown: `trace ${shortId(span.traceId, "trace")}`, onHover: "" }
	const parts = callMetaParts(span, { usage: false })
	return { shown: "", onHover: Arr.join(spanModel(span) === undefined ? parts : parts.slice(1), " · ") }
}

/** A model or tool call reduced to what it was: the emitter captured no content. */
export const StructureRow = (
	h: H,
	structure: Extract<TranscriptRow, { kind: "structure" }>,
	state: CallState,
) => {
	const category: StructureCategory = Str.startsWith("tool ")(structure.label)
		? "tool"
		: Str.startsWith("agent ")(structure.label)
			? "agent"
			: "inference"
	const meta = structureMeta(structure.span, category)
	const { isSelected } = state
	return Row(h, { depth: structure.depth, className: "pt-0.5" }, [
		HStack(h, { gap: "2.5" }).children(
			Pressable(h, {
				isSelected,
				selectedLane: isSelected,
				className:
					"-mx-1.5 flex min-w-0 grow items-center gap-2 rounded-md px-1.5 py-1 text-left hover:bg-surface-sunken active:bg-surface-sunken",
			})
				.on("click", Msg.ClickedSpan({ spanId: isSelected ? undefined : structure.span.spanId }))
				.children(
					Icon(h, STRUCTURE_ICON[category], {
						size: 14,
						className: cn(
							"shrink-0",
							structure.failed ? "text-severity-error" : STRUCTURE_TONE[category],
						),
					}),
					TruncatedText(h, {
						text: structure.label,
						mono: true,
						className: typographyClass({ size: "xs", tone: "foreground", weight: "medium" }),
					}),
					Typography(h, { ...META, className: cn("min-w-0", "shrink-0") }).children(meta.shown),
					Typography(h, { ...META, className: cn("min-w-0", !isSelected && ON_HOVER) }).children(
						meta.onHover,
					),
					h.span.class("grow"),
					Typography(h, { ...META, className: cn("min-w-0", "shrink-0") }).children(
						h.span.class(ON_HOVER).children(
							Timestamp(h, {
								value: structure.startMs,
								timeZone: state.timeZone,
								nowMs: state.nowMs,
								label: clockOf(structure.startMs, state.timeZone),
							}),
							" · ",
						),
						formatDuration(structure.span.durationMs),
					),
				),
		),
	])
}

type ToolRow = Extract<TranscriptRow, { kind: "tool" }>

const missingResultNote = (tool: ToolRow): string =>
	tool.fromMessageOnly
		? "not captured. This call is known only from the message that made it. Whether it ran is unknown."
		: tool.failed
			? "not captured. The span failed without recording a result or an error message."
			: "not captured. The span carries no result attribute and no later message echoes this call id. Whether it succeeded is unknown."

const ToolHeader = (h: H, tool: ToolRow, isOpen: boolean, timeZone: string) => {
	const name = tool.toolName ?? tool.span.spanName
	return Pressable(h, { className: "group flex h-8 w-full min-w-0 items-center gap-2 px-2.5 text-left" })
		.attrs({ "aria-expanded": isOpen ? "true" : "false", title: clockOf(tool.startMs, timeZone) })
		.on("click", Msg.ToggledRow({ key: `${tool.key}:payloads` }))
		.children(
			Icon(h, "GearIcon", {
				size: 12,
				className: cn("shrink-0", tool.failed ? "text-severity-error" : "text-chart-4"),
			}),
			Typography(h, {
				size: "xs",
				tone: "foreground",
				weight: "medium",
				mono: true,
				truncate: true,
				className: "min-w-0",
			})
				.attr("title", name)
				.children(name),
			!tool.fromMessageOnly &&
				Typography(h, { ...META, className: cn("min-w-0", "shrink-0") }).children(
					formatDuration(tool.span.durationMs),
				),
			tool.failed &&
				tool.span.genAi.errorType !== undefined &&
				Typography(h, { size: "2xs", tone: "error", mono: true, className: "shrink-0" }).children(
					tool.span.genAi.errorType,
				),
			!isOpen && ToolIoSummary(h, tool.args, tool.result),
			HStack(h, { gap: "2", align: "center", as: "span", className: "ml-auto shrink-0" }).children(
				!tool.failed &&
					tool.callId !== undefined &&
					Typography(h, { ...META, className: cn("min-w-0", "shrink-0", ON_HOVER) }).children(
						tool.callId,
					),
				h.span
					.attrs({
						"aria-hidden": "true",
						class: "-mr-1 p-1 text-muted-foreground group-hover:text-foreground",
					})
					.children(Icon(h, isOpen ? "ChevronDownIcon" : "ChevronRightIcon", { size: 12 })),
			),
		)
}

export const ToolBlock = (h: H, host: BodyHost, tool: ToolRow, timeZone: string, showPayloads: boolean) => {
	const isOpen = disclosed(host.openRows, `${tool.key}:payloads`, showPayloads)
	return Row(h, { depth: tool.depth, className: "pt-1.5" }, [
		Panel(
			h,
			tool.failed
				? { tone: "crit", edge: "critStrong" }
				: isOpen
					? { edge: "hairline" }
					: { tone: "muted", edge: "none", isHoverRaised: true },
		).children(
			ToolHeader(h, tool, isOpen, timeZone),
			...(isOpen
				? ToolIo(h, host, {
						args: tool.args,
						result: tool.result,
						isFailed: tool.failed,
						resultMeta: tool.failed ? `span status ${tool.span.statusCode}` : undefined,
						missingResultNote: missingResultNote(tool),
						keyPrefix: tool.key,
					})
				: []),
		),
	])
}
