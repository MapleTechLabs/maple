import { encodeJson } from "@maple/views/data/request-key"
import { Clock, Effect, Option, Array as Arr, Record as Rec } from "effect"
import { Mount } from "foldkit"
import { defineMessageUnion } from "foldkit/message"
import type { Html, HtmlBuilder } from "foldkit/html"
import { icon } from "@maple/views/ui/icon"
import { spinner } from "@maple/views/ui/spinner"
import {
	trace,
	traceCollapsible,
	traceDescription,
	traceIcon,
	traceLine,
	traceTitle,
} from "@maple/views/ui/trace"
import { dotLoader } from "./dot-loader"
import { toolActivity, toolIcon, toolLabel } from "../../../../native/pages/investigations/conversation/tool-metadata"
import {
	extractOutputText,
	extractStructuredData,
	inputRecord,
	type StructuredPayload,
	toolSummary,
} from "../../../../native/pages/investigations/conversation/tool-output"
import { deriveToolStatus, type ToolStatus } from "../../../../native/pages/investigations/conversation/transcript-rows"
import type { ToolPart } from "../../../../native/pages/investigations/conversation/ui-message"
import { hstack } from "@maple/views/ui/stack"
import { typography } from "@maple/views/ui/typography"

/** What a tool row needs from its host: whether a panel is open, and the Message that toggles it. */
export type PanelHost<M> = Readonly<{
	isOpen: (id: string) => boolean
	onToggle: (id: string) => M
	/** The structured renderer for a `__maple_ui` payload (lab and page draw the same one). */
	structured?: (payload: StructuredPayload) => Html
	/** `MountRunningClock` lifted to the host's Message; without it no clock is drawn. */
	clockMount?: Parameters<HtmlBuilder<M>["OnMount"]>[0]
}>

/** `4s`, `1m 12s`; nothing under two seconds. */
export const formatElapsed = (seconds: number): string =>
	seconds < 2 ? "" : seconds < 60 ? `${seconds}s` : `${Math.floor(seconds / 60)}m ${seconds % 60}s`

export const CompletedMountClock = defineMessageUnion({ CompletedMountClock: {} }).CompletedMountClock

/** Its own one-second timer from when it appeared; hidden while it has nothing to say. */
export const MountRunningClock = Mount.define("MountChatRunningClock", {
	messages: [CompletedMountClock],
	execute: ({ element }) =>
		Effect.gen(function* () {
			const startedAt = yield* Clock.currentTimeMillis
			const tick = Effect.flatMap(Clock.currentTimeMillis, (nowMs) =>
				Effect.sync(() => {
					const text = formatElapsed(Math.floor((nowMs - startedAt) / 1000))
					element.textContent = text
					element.toggleAttribute("hidden", text === "")
				}),
			)
			// Forked into the Mount's scope, so it stops when the element unmounts.
			yield* Effect.forkScoped(Effect.forever(Effect.delay(tick, "1 second")))
			return CompletedMountClock()
		}),
})

/** The clock's span, drawn hidden; its Mount fills and shows it. */
export const runningClock = <M>(h: HtmlBuilder<M>, mount: PanelHost<M>["clockMount"]): ReadonlyArray<Html> =>
	mount === undefined
		? []
		: [
				typography(
					h,
					{
						size: "2xs",
						tone: "subtle",
						numeric: true,
						className: "shrink-0",
						attributes: [h.Attribute("hidden", ""), h.OnMount(mount)],
					},
					[],
				),
			]

const statusGlyph = <M>(h: HtmlBuilder<M>, status: ToolStatus, live: boolean, toolName: string): Html => {
	if (status === "running")
		return live ? dotLoader(h) : spinner(h, "size-3.5 text-muted-foreground motion-reduce:animate-none")
	if (status === "error") return icon(h, "CircleXmarkIcon", { className: "size-3.5 text-severity-error" })
	if (status === "stopped")
		return icon(h, "CircleWarningIcon", { className: "size-3.5 text-muted-foreground" })
	return icon(h, toolIcon(toolName), { className: "size-3.5" })
}

const argumentRows = <M>(h: HtmlBuilder<M>, record: Readonly<Record<string, unknown>>): ReadonlyArray<Html> =>
	Arr.map(
		Arr.filter(Rec.toEntries(record), ([, value]) => value !== null && value !== undefined),
		([key, value]) =>
			hstack(h, { gap: "2", align: "stretch" }, [
				h.span([h.Class("shrink-0")], [key, ":"]),
				typography(
					h,
					{ tone: "foreground", mono: true, className: "min-w-0 break-all whitespace-pre-wrap" },
					[typeof value === "string" ? value : encodeJson(value)],
				),
			]),
	)

const panelContent = <M>(h: HtmlBuilder<M>, part: ToolPart, host: PanelHost<M>): ReadonlyArray<Html> => {
	const record = Option.filter(inputRecord(part.input), (input) => Rec.keys(input).length > 0)
	const structured = extractStructuredData(part.output)
	const outputText = extractOutputText(part.output)
	return [
		...Option.match(record, {
			onNone: () => [],
			onSome: (input) => [
				h.div(
					[],
					[
						h.p([h.Class("mb-1 font-medium")], ["Arguments"]),
						h.div([h.Class("max-h-60 space-y-0.5 overflow-auto")], argumentRows(h, input)),
					],
				),
			],
		}),
		...(part.errorText === undefined
			? []
			: [
					h.div(
						[],
						[
							h.p([h.Class("mb-1 font-medium text-severity-error")], ["Error"]),
							h.pre(
								[h.Class("max-h-40 overflow-auto whitespace-pre-wrap text-severity-error")],
								[part.errorText],
							),
						],
					),
				]),
		...Option.match(structured, {
			onSome: (data) => [
				typography(
					h,
					{ tone: "foreground", as: "div" },
					host.structured === undefined ? [] : [host.structured(data)],
				),
			],
			onNone: () =>
				outputText === null
					? []
					: [
							h.div(
								[],
								[
									h.p([h.Class("mb-1 font-medium")], ["Result"]),
									h.pre(
										[h.Class("max-h-80 overflow-auto whitespace-pre-wrap")],
										[outputText],
									),
								],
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
export const toolRow = <M>(h: HtmlBuilder<M>, part: ToolPart, host: PanelHost<M>, live = false): Html => {
	const status = deriveToolStatus(part.state)
	const label = status === "running" ? toolActivity(part.toolName) : toolLabel(part.toolName)
	const summary = toolSummary(part.input)
	// A failure reds the glyph only; the label stays legible in the line's own colour.
	const line = traceLine(h, status === "running" ? { status } : {}, [
		traceIcon(h, [statusGlyph(h, status, live, part.toolName)], live ? "size-5" : undefined),
		// The glyph is hidden from assistive tech, so the state is said in words.
		...(status === "stopped" ? [h.span([h.Class("sr-only")], ["Stopped"])] : []),
		...(status === "error" ? [h.span([h.Class("sr-only")], ["Failed"])] : []),
		h.span(
			[
				h.Class("min-w-0 truncate motion-reduce:shimmer-none font-medium"),
				h.DataAttribute("slot", "trace-title"),
				h.Title(label),
			],
			[label],
		),
		...(summary === undefined
			? []
			: [
					traceDescription(
						h,
						[summary],
						"min-w-0 shrink truncate font-mono text-2xs text-foreground-subtle",
					),
				]),
		...(status === "running" && live ? runningClock(h, host.clockMount) : []),
	])
	if (!hasPanel(part)) return line
	const id = `tool:${part.toolCallId}`
	return traceCollapsible(h, {
		isOpen: host.isOpen(id),
		panelId: `${id}:panel`,
		onToggle: host.onToggle(id),
		line,
		contentClassName: "space-y-2 text-xs",
		content: () => panelContent(h, part, host),
	})
}

/** A tool call standing on its own, in a `Trace` of one. */
export const toolStandalone = <M>(h: HtmlBuilder<M>, part: ToolPart, host: PanelHost<M>): Html =>
	trace(h, [toolRow(h, part, host, deriveToolStatus(part.state) === "running")])

type Tally = { readonly label: string; readonly icon: ReturnType<typeof toolIcon>; readonly count: number }

const tally = (names: ReadonlyArray<string>): ReadonlyArray<Tally> =>
	Arr.reduce<(typeof names)[number], ReadonlyArray<Tally>>(names, [], (acc, name) => {
		const label = toolLabel(name)
		return Arr.some(acc, (entry) => entry.label === label)
			? Arr.map(acc, (entry) => (entry.label === label ? { ...entry, count: entry.count + 1 } : entry))
			: [...acc, { label, icon: toolIcon(name), count: 1 }]
	})

const NAMED_TOOLS = 3

/** A run of tool calls behind one line, collapsed by default; the header names the work. */
export const toolGroup = <M>(
	h: HtmlBuilder<M>,
	parts: ReadonlyArray<ToolPart>,
	keyHint: string,
	host: PanelHost<M>,
): Html => {
	const running = Arr.filter(parts, (part) => deriveToolStatus(part.state) === "running")
	const errorCount = Arr.filter(parts, (part) => deriveToolStatus(part.state) === "error").length
	const current = running[running.length - 1]
	const tools = tally(Arr.map(parts, (part) => part.toolName))
	const named = tools.slice(0, NAMED_TOOLS)
	const hidden = tools.length - named.length
	const line =
		running.length > 0
			? traceLine(h, { status: "running" }, [
					traceIcon(h, [dotLoader(h)], "size-5"),
					traceTitle(h, [toolActivity(current?.toolName ?? "")], "font-medium"),
					traceDescription(h, [`${parts.length - running.length}`, "/", `${parts.length}`]),
					...runningClock(h, host.clockMount),
				])
			: traceLine(h, {}, [
					...Arr.map(named, (tool) =>
						traceIcon(h, [icon(h, tool.icon, { className: "size-3.5" })]),
					),
					traceTitle(
						h,
						[
							...Arr.map(named, (tool, index) =>
								h.span(
									[],
									[
										...(index > 0 ? [typography(h, { tone: "faint" }, [" · "])] : []),
										tool.label,
										...(tool.count > 1
											? [
													typography(
														h,
														{ tone: "subtle", weight: "normal", numeric: true },
														[" ", `×${tool.count}`],
													),
												]
											: []),
									],
								),
							),
							...(hidden > 0
								? [typography(h, { tone: "subtle", weight: "normal" }, [` +${hidden} more`])]
								: []),
						],
						"font-medium",
					),
					...(errorCount > 0
						? [traceDescription(h, [`${errorCount}`, " failed"], "text-severity-error")]
						: []),
				])
	const id = `group:${parts[0]?.toolCallId ?? keyHint}`
	return trace(
		h,
		[
			traceCollapsible(h, {
				isOpen: host.isOpen(id),
				panelId: `${id}:panel`,
				onToggle: host.onToggle(id),
				line,
				content: () => [
					trace(
						h,
						Arr.map(parts, (part) => toolRow(h, part, host)),
						"max-h-[55vh] overflow-y-auto",
					),
				],
			}),
		],
		undefined,
		"tool-group",
	)
}

/** A buffer of tool calls: a bare line for one, a group for several. */
export const toolNodes = <M>(
	h: HtmlBuilder<M>,
	parts: ReadonlyArray<ToolPart>,
	keyHint: string,
	host: PanelHost<M>,
): ReadonlyArray<Html> => {
	const [only] = parts
	if (only === undefined) return []
	return parts.length === 1 ? [toolStandalone(h, only, host)] : [toolGroup(h, parts, keyHint, host)]
}
