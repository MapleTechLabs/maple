import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { StackFrame, StackFrameContext } from "@maple/domain/errors/js-stack"
import { cn } from "@maple/ui/lib/utils"
import { Number as Num, Array as Arr, Option } from "effect"
import { highlightRuns } from "../lib/highlight"
import { Icon } from "./Icon"
import { Typography } from "./Typography"
// `StackFrameList` (Effect UI): a symbolicated stack trace as a frame list, as `../ui/stack-frames`.
// Library runs fold, in-app frames open on their code. The owner's Model holds the flipped row keys.
// Code is coloured by Pierre (`../lib/highlight`) once it has loaded: until then the lines are plain.

// A symbolicated stack trace as a frame list: library runs fold, in-app frames open on their code.

/** One row of the list: an app frame, or a run of two or more library frames folded into one. */
type StackFrameRow =
	| Readonly<{ _tag: "Frame"; key: string; frame: StackFrame }>
	| Readonly<{ _tag: "Library"; key: string; frames: ReadonlyArray<StackFrame> }>

type Run = Readonly<{ start: number; inApp: boolean; frames: ReadonlyArray<StackFrame> }>

/** The frames as rows, top of stack first: consecutive library frames fold into one row. */
const stackFrameRows = (frames: ReadonlyArray<StackFrame>): ReadonlyArray<StackFrameRow> => {
	const none: ReadonlyArray<Run> = []
	const runs = Arr.reduce(frames, none, (acc, frame, index) =>
		Option.match(Arr.last(acc), {
			onSome: (run) =>
				run.inApp === frame.in_app
					? [...Arr.dropRight(acc, 1), { ...run, frames: [...run.frames, frame] }]
					: [...acc, { start: index, inApp: frame.in_app, frames: [frame] }],
			onNone: () => [{ start: index, inApp: frame.in_app, frames: [frame] }],
		}),
	)
	return Arr.flatMap(runs, (run): ReadonlyArray<StackFrameRow> =>
		!run.inApp && run.frames.length > 1
			? [{ _tag: "Library", key: `lib-${run.start}`, frames: run.frames }]
			: Arr.map(run.frames, (frame, offset) => ({
					_tag: "Frame",
					key: `frame-${Num.sum(run.start, offset)}`,
					frame,
				})),
	)
}

/** The row open on load: the top in-app frame, when it carries code context. */
const defaultOpenFrameKey = (frames: ReadonlyArray<StackFrame>): string | null =>
	Option.match(
		Arr.findFirstIndex(frames, (frame) => frame.in_app),
		{
			onNone: () => null,
			onSome: (index) => (frames[index]?.context === null ? null : `frame-${index}`),
		},
	)

/** Whether a row is open: its default, flipped when its key is in `toggled`. */
const isStackRowOpen = (
	frames: ReadonlyArray<StackFrame>,
	toggled: ReadonlyArray<string>,
	key: string,
): boolean => (defaultOpenFrameKey(frames) === key) !== toggled.includes(key)

const STACK_ROW_CLASS = "w-full min-w-0 px-4 py-1.5 text-left"
const STACK_TOGGLE_CLASS = cn(
	STACK_ROW_CLASS,
	"cursor-pointer outline-none hover:bg-surface-sunken active:bg-surface-sunken focus-visible:ring-1 focus-visible:ring-ring focus-visible:ring-inset",
)

const framePosition = (frame: StackFrame): string =>
	frame.line === null ? "" : frame.column === null ? `:${frame.line}` : `:${frame.line}:${frame.column}`

export type StackFrameListOptions<M> = Readonly<{
	/** Top of stack first, as the backend symbolicated them. */
	frames: ReadonlyArray<StackFrame>
	/** Row keys flipped from their default (the top in-app frame open, the rest closed). */
	toggled: ReadonlyArray<string>
	onToggle: (key: string) => M
	/** Prefixes the panel ids, unique on the page. */
	idPrefix: string
	className?: string | undefined
}>

const Chevron = <M>(h: Html.H<M>, isOpen: boolean) =>
	Icon(h, isOpen ? "ChevronDownIcon" : "ChevronRightIcon", { size: 12, className: "shrink-0" })

const ChevronSpacer = <M>(h: Html.H<M>) => h.span.class("size-3 shrink-0")

/** The frame's function, then where it is: the original source path once a map resolved it. */
const FrameLabel = <M>(h: Html.H<M>, frame: StackFrame) => [
	Typography(h, {
		size: "xs",
		mono: true,
		tone: frame.in_app ? "foreground" : "subtle",
		weight: frame.in_app ? "medium" : "normal",
		className: "min-w-0 break-all",
	}).children(frame.function ?? "(anonymous)"),
	Typography(h, {
		size: "xs",
		mono: true,
		tone: frame.in_app ? "muted" : "subtle",
		className: "min-w-0 break-all",
	}).children(frame.file ?? "unknown location", framePosition(frame)),
]

const LabelLine = <M>(h: Html.H<M>, lead: View.Content<M>, label: View.Children<M, never>) =>
	h.span
		.class("flex min-w-0 items-baseline gap-2")
		.children(lead, h.span.class("flex min-w-0 flex-wrap items-baseline gap-x-2").children(label))

/** One line of code as Pierre's token spans; an empty line keeps its height with a space. */
const HighlightedLine = <M>(h: Html.H<M>, text: string, lang: string) =>
	text === ""
		? [" "]
		: Arr.map(highlightRuns(text, lang), (run) =>
				run.color === undefined
					? run.content
					: h.span.attrs({ style: `color:${run.color}` }).children(run.content),
			)

const CodeLine = <M>(
	h: Html.H<M>,
	number: number | null,
	text: string,
	isError: boolean,
	key: string,
	lang: string,
) =>
	h.div
		.key(key)
		.attrs({
			class: cn("flex", isError && "bg-severity-error-a2"),
			"data-error-line": isError ? "" : undefined,
		})
		.children(
			h.span
				.attrs({
					class: cn(
						"w-12 shrink-0 pr-3 text-right tabular-nums select-none",
						isError ? "text-severity-error" : "text-foreground-subtle",
					),
					"aria-hidden": "true",
				})
				.children(number === null ? "" : String(number)),
			// Highlighted line by line: each row keeps its own number and error tint.
			h.span.class("pr-4 whitespace-pre text-foreground").children(HighlightedLine(h, text, lang)),
		)

/** The frame's source around the error line, numbered, the error line marked. */
const CodeContext = <M>(h: Html.H<M>, frame: StackFrame, context: StackFrameContext, id: string) => {
	const first = frame.line === null ? null : Num.subtract(frame.line, context.pre.length)
	const numberAt = (offset: number) => (first === null ? null : Num.sum(first, offset))
	const lang = frame.file ?? ""
	return h.div
		.attrs({
			id,
			class: "overflow-x-auto border-y border-border-subtle bg-surface-sunken py-1.5 font-mono text-xs leading-5",
		})
		.children(
			h.div.class("w-max min-w-full").children(
				Arr.map(context.pre, (text, i) => CodeLine(h, numberAt(i), text, false, `pre-${i}`, lang)),
				CodeLine(h, numberAt(context.pre.length), context.line, true, "line", lang),
				Arr.map(context.post, (text, i) =>
					CodeLine(
						h,
						numberAt(Num.sum(Num.increment(context.pre.length), i)),
						text,
						false,
						`post-${i}`,
						lang,
					),
				),
			),
		)
}

const Toggle = <M>(
	h: Html.H<M>,
	options: StackFrameListOptions<M>,
	key: string,
	id: string,
	isOpen: boolean,
) =>
	h.button
		.attrs({
			type: "button",
			class: STACK_TOGGLE_CLASS,
			"aria-expanded": isOpen ? "true" : "false",
			"aria-controls": isOpen ? id : undefined,
		})
		.on("click", options.onToggle(key))

const FrameRow = <M>(h: Html.H<M>, options: StackFrameListOptions<M>, frame: StackFrame, key: string) => {
	const id = `${options.idPrefix}-${key}`
	const context = frame.context
	if (context === null || !frame.in_app)
		return h.li
			.key(key)
			.class(STACK_ROW_CLASS)
			.children(LabelLine(h, ChevronSpacer(h), FrameLabel(h, frame)))
	const isOpen = isStackRowOpen(options.frames, options.toggled, key)
	return h.li
		.key(key)
		.children(
			Toggle(h, options, key, id, isOpen).children(
				LabelLine(h, Chevron(h, isOpen), FrameLabel(h, frame)),
			),
			isOpen && CodeContext(h, frame, context, id),
		)
}

const LibraryRow = <M>(
	h: Html.H<M>,
	options: StackFrameListOptions<M>,
	frames: ReadonlyArray<StackFrame>,
	key: string,
) => {
	const id = `${options.idPrefix}-${key}`
	const isOpen = isStackRowOpen(options.frames, options.toggled, key)
	return h.li.key(key).children(
		Toggle(h, options, key, id, isOpen).children(
			LabelLine(h, Chevron(h, isOpen), [
				Typography(h, { size: "xs", tone: "muted" }).children(`${frames.length} library frames`),
			]),
		),
		isOpen &&
			h.ol.attrs({ id, class: "pl-5" }).children(
				Arr.map(frames, (frame, i) =>
					h.li
						.key(`${key}-${i}`)
						.class(STACK_ROW_CLASS)
						.children(LabelLine(h, ChevronSpacer(h), FrameLabel(h, frame))),
				),
			),
	)
}

/**
 * A symbolicated stack trace, top of stack first. Library frames are muted and consecutive ones
 * fold into one "N library frames" row; in-app frames with source open on their code context.
 */
export const StackFrameList = <M>(h: Html.H<M>, options: StackFrameListOptions<M>) =>
	h.ol
		.attrs({ class: cn("min-w-0 py-1", options.className), "data-slot": "stack-frames" })
		.children(
			Arr.map(stackFrameRows(options.frames), (row) =>
				row._tag === "Frame"
					? FrameRow(h, options, row.frame, row.key)
					: LibraryRow(h, options, row.frames, row.key),
			),
		)
