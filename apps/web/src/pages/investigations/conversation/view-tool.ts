// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { floor } from "@maple/math"
import { encodeJson } from "@maple/views/data/request-key"
import { Number as Num, Clock, Effect, Option, Stream, Array as Arr, Record as Rec } from "effect"
import { Mount } from "effect/ui"
import { DotLoader } from "./view-dot-loader"
import { toolActivity, toolIcon, toolLabel } from "./tool-metadata"
import {
	extractOutputText,
	extractStructuredData,
	inputRecord,
	type StructuredPayload,
	toolSummary,
} from "./tool-output"
import { deriveToolStatus, type ToolStatus } from "./transcript-rows"
import type { ToolPart } from "./ui-message"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { Icon } from "@maple/views/kit/Icon"
import { Spinner } from "@maple/views/kit/Spinner"
import { HStack } from "@maple/views/kit/Stack"
import {
	Trace,
	TraceCollapsible,
	TraceDescription,
	TraceIcon,
	TraceLine,
	TraceTitle,
} from "@maple/views/kit/Trace"
import { Typography } from "@maple/views/kit/Typography"

/** What a tool row needs from its host: whether a panel is open, and the Message that toggles it. */
export type PanelHost<M> = Readonly<{
	isOpen: (id: string) => boolean
	onToggle: (id: string) => M
	/** The structured renderer for a `__maple_ui` payload (lab and page draw the same one). */
	structured?: (payload: StructuredPayload) => View.Content<M>
	/** Draws a running row's clock (`MountRunningClock`); without it no clock is drawn. */
	hasClock?: boolean
}>

/** `4s`, `1m 12s`; nothing under two seconds. */
export const formatElapsed = (seconds: number): string =>
	seconds < 2
		? ""
		: seconds < 60
			? `${seconds}s`
			: `${floor(Num.divideUnsafe(seconds, 60))}m ${Num.remainder(seconds, 60)}s`

/** Its own one-second timer from when it appeared; hidden while it has nothing to say. */
export const MountRunningClock = Mount.makeStream("MountChatRunningClock", {}, (element: Element) =>
	Stream.unwrap(
		Effect.map(Clock.currentTimeMillis, (startedAt) =>
			Stream.drain(
				Stream.mapEffect(Stream.drop(Stream.tick("1 second"), 1), () =>
					Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
						Effect.sync(() => {
							const text = formatElapsed(
								floor(Num.divideUnsafe(Num.subtract(nowMs, startedAt), 1000)),
							)
							element.textContent = text
							element.toggleAttribute("hidden", text === "")
						}),
					),
				),
			),
		),
	),
)

/** The clock's span, drawn hidden; its Mount fills and shows it. */
export const RunningClock = <M>(
	h: Html.H<M>,
	hasClock: boolean | undefined,
): ReadonlyArray<View.Content<M>> =>
	hasClock !== true
		? []
		: [
				Typography(h, { size: "2xs", tone: "subtle", numeric: true, className: "shrink-0" })
					.attr("hidden", "")
					.onMount(MountRunningClock()),
			]

const statusGlyph = <M>(h: Html.H<M>, status: ToolStatus, live: boolean, toolName: string) => {
	if (status === "running")
		return live ? DotLoader(h) : Spinner(h, "size-3.5 text-muted-foreground motion-reduce:animate-none")
	if (status === "error") return Icon(h, "CircleXmarkIcon", { className: "size-3.5 text-severity-error" })
	if (status === "stopped")
		return Icon(h, "CircleWarningIcon", { className: "size-3.5 text-muted-foreground" })
	return Icon(h, toolIcon(toolName), { className: "size-3.5" })
}

const argumentRows = <M>(
	h: Html.H<M>,
	record: Readonly<Record<string, unknown>>,
): ReadonlyArray<View.Content<M>> =>
	Arr.map(
		Arr.filter(Rec.toEntries(record), ([, value]) => value !== null && value !== undefined),
		([key, value]) =>
			HStack(h, { gap: "2", align: "stretch" }).children(
				h.span.class("shrink-0").children(key, ":"),
				Typography(h, {
					tone: "foreground",
					mono: true,
					className: "min-w-0 break-all whitespace-pre-wrap",
				}).children(typeof value === "string" ? value : encodeJson(value)),
			),
	)

const panelContent = <M>(
	h: Html.H<M>,
	part: ToolPart,
	host: PanelHost<M>,
): ReadonlyArray<View.Content<M>> => {
	const record = Option.filter(inputRecord(part.input), (input) => Rec.keys(input).length > 0)
	const structured = extractStructuredData(part.output)
	const outputText = extractOutputText(part.output)
	return [
		...Option.match(record, {
			onNone: () => [],
			onSome: (input) => [
				h.div(
					h.p.class("mb-1 font-medium").children("Arguments"),
					h.div.class("max-h-60 space-y-0.5 overflow-auto").children(argumentRows(h, input)),
				),
			],
		}),
		...(part.errorText === undefined
			? []
			: [
					h.div(
						h.p.class("mb-1 font-medium text-severity-error").children("Error"),
						h.pre
							.class("max-h-40 overflow-auto whitespace-pre-wrap text-severity-error")
							.children(part.errorText),
					),
				]),
		...Option.match(structured, {
			onSome: (data) => [
				Typography(h, { tone: "foreground", as: "div" }).children(
					host.structured === undefined ? [] : [host.structured(data)],
				),
			],
			onNone: () =>
				outputText === null
					? []
					: [
							h.div(
								h.p.class("mb-1 font-medium").children("Result"),
								h.pre
									.class("max-h-80 overflow-auto whitespace-pre-wrap")
									.children(outputText),
							),
						],
		}),
	]
}

const hasPanel = (part: ToolPart): boolean =>
	Option.exists(inputRecord(part.input), (input) => Rec.keys(input).length > 0) ||
	Option.isSome(extractStructuredData(part.output)) ||
	extractOutputText(part.output) !== null ||
	part.errorText !== undefined

/** One tool call as a quiet line that opens to its arguments and result. */
export const ToolRow = <M>(h: Html.H<M>, part: ToolPart, host: PanelHost<M>, live = false) => {
	const status = deriveToolStatus(part.state)
	const label = status === "running" ? toolActivity(part.toolName) : toolLabel(part.toolName)
	const summary = toolSummary(part.input)
	// A failure reds the glyph only; the label stays legible in the line's own colour.
	const line = TraceLine(h, status === "running" ? { status } : {}).children(
		TraceIcon(h, live ? "size-5" : undefined).children(statusGlyph(h, status, live, part.toolName)),
		status === "stopped" ? [h.span.class("sr-only").children("Stopped")] : [],
		status === "error" ? [h.span.class("sr-only").children("Failed")] : [],
		h.span
			.class("min-w-0 truncate motion-reduce:shimmer-none font-medium")
			.attrs({ "data-slot": "trace-title", title: label })
			.children(label),
		summary === undefined
			? []
			: [
					TraceDescription(
						h,
						"min-w-0 shrink truncate font-mono text-2xs text-foreground-subtle",
					).children(summary),
				],
		status === "running" && live ? RunningClock(h, host.hasClock) : [],
	)
	if (!hasPanel(part)) return line
	const id = `tool:${part.toolCallId}`
	return TraceCollapsible(h, {
		isOpen: host.isOpen(id),
		panelId: `${id}:panel`,
		onToggle: host.onToggle(id),
		line,
		contentClassName: "space-y-2 text-xs",
		content: () => panelContent(h, part, host),
	})
}

/** A tool call standing on its own, in a `Trace` of one. */
export const ToolStandalone = <M>(h: Html.H<M>, part: ToolPart, host: PanelHost<M>) =>
	Trace(h).children(ToolRow(h, part, host, deriveToolStatus(part.state) === "running"))

type Tally = { readonly label: string; readonly icon: ReturnType<typeof toolIcon>; readonly count: number }

const tally = (names: ReadonlyArray<string>): ReadonlyArray<Tally> =>
	Arr.reduce<(typeof names)[number], ReadonlyArray<Tally>>(names, [], (acc, name) => {
		const label = toolLabel(name)
		return Arr.some(acc, (entry) => entry.label === label)
			? Arr.map(acc, (entry) =>
					entry.label === label ? { ...entry, count: Num.increment(entry.count) } : entry,
				)
			: [...acc, { label, icon: toolIcon(name), count: 1 }]
	})

const NAMED_TOOLS = 3

/** A run of tool calls behind one line, collapsed by default; the header names the work. */
export const ToolGroup = <M>(
	h: Html.H<M>,
	parts: ReadonlyArray<ToolPart>,
	keyHint: string,
	host: PanelHost<M>,
) => {
	const running = Arr.filter(parts, (part) => deriveToolStatus(part.state) === "running")
	const errorCount = Arr.filter(parts, (part) => deriveToolStatus(part.state) === "error").length
	const current = running[Num.decrement(running.length)]
	const tools = tally(Arr.map(parts, (part) => part.toolName))
	const named = tools.slice(0, NAMED_TOOLS)
	const hidden = Num.subtract(tools.length, named.length)
	const line =
		running.length > 0
			? TraceLine(h, { status: "running" }).children(
					TraceIcon(h, "size-5").children(DotLoader(h)),
					TraceTitle(h, "font-medium").children(toolActivity(current?.toolName ?? "")),
					TraceDescription(h).children(
						`${Num.subtract(parts.length, running.length)}`,
						"/",
						`${parts.length}`,
					),
					RunningClock(h, host.hasClock),
				)
			: TraceLine(h).children(
					Arr.map(named, (tool) =>
						TraceIcon(h).children(Icon(h, tool.icon, { className: "size-3.5" })),
					),
					TraceTitle(h, "font-medium").children(
						Arr.map(named, (tool, index) =>
							h.span(
								index > 0 ? [Typography(h, { tone: "faint" }).children(" · ")] : [],
								tool.label,
								tool.count > 1
									? [
											Typography(h, {
												tone: "subtle",
												weight: "normal",
												numeric: true,
											}).children(" ", `×${tool.count}`),
										]
									: [],
							),
						),
						hidden > 0
							? [
									Typography(h, { tone: "subtle", weight: "normal" }).children(
										` +${hidden} more`,
									),
								]
							: [],
					),
					errorCount > 0
						? [TraceDescription(h, "text-severity-error").children(`${errorCount}`, " failed")]
						: [],
				)
	const id = `group:${parts[0]?.toolCallId ?? keyHint}`
	return Trace(h, undefined, "tool-group").children(
		TraceCollapsible(h, {
			isOpen: host.isOpen(id),
			panelId: `${id}:panel`,
			onToggle: host.onToggle(id),
			line,
			content: () => [
				Trace(h, "max-h-[55vh] overflow-y-auto").children(
					Arr.map(parts, (part) => ToolRow(h, part, host)),
				),
			],
		}),
	)
}

/** A buffer of tool calls: a bare line for one, a group for several. */
export const ToolNodes = <M>(
	h: Html.H<M>,
	parts: ReadonlyArray<ToolPart>,
	keyHint: string,
	host: PanelHost<M>,
): ReadonlyArray<View.Content<M>> => {
	const [only] = parts
	if (only === undefined) return []
	return parts.length === 1 ? [ToolStandalone(h, only, host)] : [ToolGroup(h, parts, keyHint, host)]
}
