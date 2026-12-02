import { cn } from "@maple/ui/lib/utils"
import type { StackFrame, StackFrameContext } from "@maple/domain/errors/js-stack"
import { Array as Arr } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { highlightCode } from "../lib/highlight"
import { icon } from "./icon"
import { typography } from "./typography"
import {
	stackFrameRows,
	isStackRowOpen,
	framePosition,
	STACK_TOGGLE_CLASS,
	STACK_ROW_CLASS,
} from "./stack-frames.helpers"
export {
	stackFrameRows,
	type StackFrameRow,
	isStackRowOpen,
	framePosition,
	STACK_TOGGLE_CLASS,
	STACK_ROW_CLASS,
} from "./stack-frames.helpers"

export type StackFrameListOptions<M> = Readonly<{
	/** Top of stack first, as the backend symbolicated them. */
	frames: ReadonlyArray<StackFrame>
	/** Row keys flipped from their default (the top in-app frame open, the rest closed). */
	toggled: ReadonlyArray<string>
	onToggle: (key: string) => M
	/** Prefixes the panel ids, unique on the page. */
	idPrefix: string
	className?: string
}>

const chevron = <M>(h: HtmlBuilder<M>, isOpen: boolean): Html =>
	icon(h, isOpen ? "ChevronDownIcon" : "ChevronRightIcon", { size: 12, className: "shrink-0" })

const chevronSpacer = <M>(h: HtmlBuilder<M>): Html => h.span([h.Class("size-3 shrink-0")], [])

/** The frame's function, then where it is: the original source path once a map resolved it. */
const frameLabel = <M>(h: HtmlBuilder<M>, frame: StackFrame): ReadonlyArray<Html> => [
	typography(
		h,
		{
			size: "xs",
			mono: true,
			tone: frame.in_app ? "foreground" : "subtle",
			weight: frame.in_app ? "medium" : "normal",
			className: "min-w-0 break-all",
		},
		[frame.function ?? "(anonymous)"],
	),
	typography(
		h,
		{ size: "xs", mono: true, tone: frame.in_app ? "muted" : "subtle", className: "min-w-0 break-all" },
		[frame.file ?? "unknown location", framePosition(frame)],
	),
]

const labelLine = <M>(h: HtmlBuilder<M>, lead: Html, label: ReadonlyArray<Html>): Html =>
	h.span(
		[h.Class("flex min-w-0 items-baseline gap-2")],
		[lead, h.span([h.Class("flex min-w-0 flex-wrap items-baseline gap-x-2")], label)],
	)

const codeLine = <M>(
	h: HtmlBuilder<M>,
	number: number | null,
	text: string,
	isError: boolean,
	key: string,
	lang: string,
): Html =>
	h.div(
		[
			h.Key(key),
			h.Class(cn("flex", isError && "bg-severity-error-a2")),
			...(isError ? [h.DataAttribute("error-line", "")] : []),
		],
		[
			h.span(
				[
					h.Class(
						cn(
							"w-12 shrink-0 pr-3 text-right tabular-nums select-none",
							isError ? "text-severity-error" : "text-foreground-subtle",
						),
					),
					h.AriaHidden(true),
				],
				[number === null ? "" : String(number)],
			),
			// Highlighted line by line: each row keeps its own number and error tint.
			h.span(
				[
					h.Class("pr-4 whitespace-pre text-foreground"),
					h.InnerHTML(text === "" ? " " : highlightCode(text, lang)),
				],
				[],
			),
		],
	)

/** The frame's source around the error line, numbered, the error line marked. */
const codeContext = <M>(
	h: HtmlBuilder<M>,
	frame: StackFrame,
	context: StackFrameContext,
	id: string,
): Html => {
	const first = frame.line === null ? null : frame.line - context.pre.length
	const numberAt = (offset: number) => (first === null ? null : first + offset)
	const lang = frame.file ?? ""
	return h.div(
		[
			h.Id(id),
			h.Class(
				"overflow-x-auto border-y border-border-subtle bg-surface-sunken py-1.5 font-mono text-xs leading-5",
			),
		],
		[
			h.div(
				[h.Class("w-max min-w-full")],
				[
					...Arr.map(context.pre, (text, i) =>
						codeLine(h, numberAt(i), text, false, `pre-${i}`, lang),
					),
					codeLine(h, numberAt(context.pre.length), context.line, true, "line", lang),
					...Arr.map(context.post, (text, i) =>
						codeLine(h, numberAt(context.pre.length + 1 + i), text, false, `post-${i}`, lang),
					),
				],
			),
		],
	)
}

const frameRow = <M>(
	h: HtmlBuilder<M>,
	options: StackFrameListOptions<M>,
	frame: StackFrame,
	key: string,
): Html => {
	const id = `${options.idPrefix}-${key}`
	const context = frame.context
	if (context === null || !frame.in_app)
		return h.li(
			[h.Key(key), h.Class(STACK_ROW_CLASS)],
			[labelLine(h, chevronSpacer(h), frameLabel(h, frame))],
		)
	const isOpen = isStackRowOpen(options.frames, options.toggled, key)
	return h.li(
		[h.Key(key)],
		[
			h.button(
				[
					h.Type("button"),
					h.Class(STACK_TOGGLE_CLASS),
					h.AriaExpanded(isOpen),
					...(isOpen ? [h.AriaControls(id)] : []),
					h.OnClick(options.onToggle(key)),
				],
				[labelLine(h, chevron(h, isOpen), frameLabel(h, frame))],
			),
			...(isOpen ? [codeContext(h, frame, context, id)] : []),
		],
	)
}

const libraryRow = <M>(
	h: HtmlBuilder<M>,
	options: StackFrameListOptions<M>,
	frames: ReadonlyArray<StackFrame>,
	key: string,
): Html => {
	const id = `${options.idPrefix}-${key}`
	const isOpen = isStackRowOpen(options.frames, options.toggled, key)
	return h.li(
		[h.Key(key)],
		[
			h.button(
				[
					h.Type("button"),
					h.Class(STACK_TOGGLE_CLASS),
					h.AriaExpanded(isOpen),
					...(isOpen ? [h.AriaControls(id)] : []),
					h.OnClick(options.onToggle(key)),
				],
				[
					labelLine(h, chevron(h, isOpen), [
						typography(h, { size: "xs", tone: "muted" }, [`${frames.length} library frames`]),
					]),
				],
			),
			...(isOpen
				? [
						h.ol(
							[h.Id(id), h.Class("pl-5")],
							Arr.map(frames, (frame, i) =>
								h.li(
									[h.Key(`${key}-${i}`), h.Class(STACK_ROW_CLASS)],
									[labelLine(h, chevronSpacer(h), frameLabel(h, frame))],
								),
							),
						),
					]
				: []),
		],
	)
}

/**
 * `StackFrameList`: a symbolicated stack trace, top of stack first. Library frames are muted and
 * consecutive ones fold into one "N library frames" row; in-app frames with source open on their
 * code context, the top one open by default. The owner's Model holds the flipped row keys.
 */
export const stackFrameList = <M>(h: HtmlBuilder<M>, options: StackFrameListOptions<M>): Html =>
	h.ol(
		[h.Class(cn("min-w-0 py-1", options.className)), h.DataAttribute("slot", "stack-frames")],
		Arr.map(stackFrameRows(options.frames), (row) =>
			row._tag === "Frame"
				? frameRow(h, options, row.frame, row.key)
				: libraryRow(h, options, row.frames, row.key),
		),
	)
