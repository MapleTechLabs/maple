// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { TONE_TEXT } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { Dialog } from "@maple/views/kit/Dialog"
import { DialogPanel, DialogPortal } from "@maple/views/kit/DialogView"
import { SheetDetailHeader } from "../../../kit/SheetDetailHeader"
import { DotLoader } from "./view-dot-loader"
import type { TaskPart, ToolPart } from "./ui-message"
import { agentPresentation } from "./view-cards"
import { RunningClock } from "./view-tool"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { vstackClass } from "@maple/views/ui/stack.helpers"
import { Array as Arr } from "effect"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { SectionHeading } from "../../../kit/SectionHeading"
import { Alert, AlertDescription } from "@maple/views/kit/Alert"
import { Icon } from "@maple/views/kit/Icon"
import { Pressable } from "@maple/views/kit/Pressable"
import { HStack, VStack } from "@maple/views/kit/Stack"
import { Trace, TraceDescription, TraceIcon, TraceLine } from "@maple/views/kit/Trace"
import { Typography } from "@maple/views/kit/Typography"

// One sub-agent run as a line that opens its sheet: the question in full, the answer, and
// whatever of the child's own steps reached the parent.

/** What a task row needs from its host: its sheet, and how the answer and steps are drawn. */
export type TaskHost<M> = Readonly<{
	/** Whether this run's sheet is open; the host keeps it. */
	isOpen: (toolCallId: string) => boolean
	onOpen: (toolCallId: string) => M
	onClose: (toolCallId: string) => M
	richText: (text: string) => View.Content<M>
	tool: (part: ToolPart) => View.Content<M>
	hasClock: boolean
}>

/** `taskSheetId`: the sheet a task row opens. */
export const taskSheetId = (toolCallId: string): string => `chat-task-${toolCallId}`

const OUTCOME = new Map([
	["completed", "answered"],
	["error", "failed"],
	["aborted", "stopped"],
])

const taskGlyph = <M>(h: Html.H<M>, status: TaskPart["status"]) => {
	if (status === "running") return DotLoader(h)
	if (status === "error") return Icon(h, "CircleXmarkIcon", { className: "size-3.5 text-severity-error" })
	if (status === "aborted")
		return Icon(h, "CircleWarningIcon", { className: "size-3.5 text-muted-foreground" })
	return Icon(h, "CircleCheckIcon", { className: "size-3.5 text-severity-info" })
}

const outcomeTag = <M>(h: Html.H<M>, part: TaskPart): ReadonlyArray<View.Content<M>> =>
	part.status === "error"
		? [h.span.class(cn("shrink-0 text-2xs", TONE_TEXT.crit)).children("failed")]
		: part.budgetExhausted === true
			? [h.span.class(cn("shrink-0 text-2xs", TONE_TEXT.warn)).children("partial")]
			: []

/** The line: what it is doing (or who it was), its question, its outcome. */
const taskLine = <M>(h: Html.H<M>, host: TaskHost<M>, part: TaskPart) => {
	const running = part.status === "running"
	const agent = agentPresentation(part.agent)
	return TraceLine(
		h,
		running ? { status: "running" } : part.status === "error" ? { status: "error" } : {},
	).children(
		TraceIcon(h, running ? "size-5" : undefined).children(taskGlyph(h, part.status)),
		running
			? []
			: [TraceIcon(h).children(Icon(h, agent.icon, { className: "size-3.5 text-foreground-subtle" }))],
		h.span
			.class("min-w-0 truncate motion-reduce:shimmer-none shrink-0 font-medium text-foreground")
			.attr("data-slot", "trace-title")
			.children(running ? `${agent.activity}…` : agent.label),
		TraceDescription(h, "min-w-0 shrink truncate text-2xs").children(
			h.span.class("mr-1 text-foreground-faint").children("·"),
			part.prompt,
		),
		outcomeTag(h, part),
		running ? RunningClock(h, host.hasClock) : [],
		TraceIcon(h).children(Icon(h, "ChevronRightIcon", { className: "size-3 text-foreground-subtle" })),
	)
}

/** The answer section: live, the error, the answer, or the note that none came back. */
const answer = <M>(h: Html.H<M>, host: TaskHost<M>, part: TaskPart) => {
	if (part.status === "running")
		return HStack(h, {
			gap: "2",
			align: "center",
			className: typographyClass({ size: "sm", tone: "muted" }),
		}).children(
			DotLoader(h),
			h.span.class("shimmer").children(`${agentPresentation(part.agent).activity}…`),
			RunningClock(h, host.hasClock),
		)
	if (part.errorText !== undefined)
		return h.pre
			.class("max-h-60 overflow-auto whitespace-pre-wrap text-xs text-severity-error")
			.children(part.errorText)
	if (part.answer !== undefined)
		return Typography(h, { size: "sm", as: "div" }).children(host.richText(part.answer))
	return Typography(h, { size: "sm", tone: "muted", as: "p" }).children(
		"The run ended without returning an answer.",
	)
}

/** The sheet's header (not mono) over the panel of answer and steps. */
const sheetContent = <M>(h: Html.H<M>, host: TaskHost<M>, part: TaskPart, id: string) => {
	const agent = agentPresentation(part.agent)
	const kind = HStack(h, { gap: "2", align: "center", inline: true, as: "span" }).children(
		Icon(h, agent.icon, { className: "size-3 shrink-0" }),
		agent.label,
		" sub-agent",
		Typography(h, { tone: "faint" }).children("·"),
		part.status === "running" ? "running" : (OUTCOME.get(part.status) ?? ""),
	)
	return [
		SheetDetailHeader(h, {
			dialogId: id,
			kind: [kind],
			title: [part.prompt],
			description: "What this sub-agent was asked, and what it came back with.",
			mono: false,
		}),
		DialogPanel(h, "sheet", id, { className: vstackClass({ gap: "6" }) }).children(
			part.budgetExhausted === true
				? Alert(h, { variant: "warn", size: "sm" }).children(
						AlertDescription(h).children(
							"Answered from what it had: the run spent its budget before it finished searching.",
						),
					)
				: null,
			VStack(h, { gap: "2", as: "section" }).children(
				SectionHeading(h, { variant: "eyebrow", as: "h3", title: "Answer", className: "mb-0" }),
				answer(h, host, part),
			),
			steps(h, host, part),
		),
	]
}

/** One sub-agent run: its line is the trigger of its own sheet. */
export const TaskCard = <M>(h: Html.H<M>, host: TaskHost<M>, part: TaskPart) => {
	const id = taskSheetId(part.toolCallId)
	return Dialog(h, {
		key: id,
		props: { id, kind: "sheet", open: host.isOpen(part.toolCallId) },
		onEmit: (event) =>
			event._tag === "RequestedOpen" ? host.onOpen(part.toolCallId) : host.onClose(part.toolCallId),
		view: (dialog) =>
			Trace(h).children(
				dialog.trigger(Pressable(h)).children(taskLine(h, host, part)),
				DialogPortal(h, dialog, { side: "right", size: "detail", hasDescription: true })?.children(
					sheetContent(h, host, part, id),
				) ?? null,
			),
	})
}

/** Its own steps: the child's prose and tool calls, when the conversation recorded them. */
const steps = <M>(h: Html.H<M>, host: TaskHost<M>, part: TaskPart): ReadonlyArray<View.Content<M>> =>
	part.messages.length === 0
		? []
		: [
				VStack(h, { gap: "2", as: "section" }).children(
					SectionHeading(h, {
						variant: "eyebrow",
						as: "h3",
						title: "Its own steps",
						className: "mb-0",
					}),
					Arr.map(part.messages, (message) =>
						h.div
							.key(message.id)
							.class(vstackClass({ gap: "1.5" }))
							.children(
								Arr.flatMap(message.parts, (leaf) =>
									leaf._tag === "text"
										? [host.richText(leaf.text)]
										: leaf._tag === "dynamic-tool"
											? [host.tool(leaf)]
											: [],
								),
							),
					),
				),
			]
