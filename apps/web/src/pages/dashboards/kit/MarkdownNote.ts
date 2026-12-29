/** A markdown widget's note, parsed by the shared pipeline and drawn in the tile's own type. */
import { InlineCode } from "@maple/views/kit/InlineCode"
import { TextLink } from "@maple/views/kit/TextLink"
import { Array as Arr, Effect, Option, Schema, String as Str } from "effect"
import { AsyncResult } from "effect/reactivity"
import { Component, Query } from "effect/ui"
import { Html } from "effect/ui/html"
import { parseMarkdownTexts } from "../../../kit/markdown"
import { MarkdownDocument } from "../../../kit/markdown-document"
import { inlineContent, type MdViews, viewBlocks } from "../../../kit/markdown-fold"
import { streamdownViews } from "../../../kit/MessageResponse"

const FENCE_RE = /^\s*(?:(?:[-*+]|\d+[.)])\s+)?(`{3,}(?=[^`]*$)|~{3,})/
const BULLET_RE = /^\s*[-*+]\s+\S/
const NUMBERED_RE = /^\s*(\d+)[.)]\s+\S/
const HEADING_RE = /^ {0,3}#{1,6}(?:\s|$)/

type NoteLines = Readonly<{ open: "none" | "text" | "list"; fence: string | null }>

/** A number other than 1 starts no list under text, as the parser reads it. */
const isListItem = (line: string, { open }: NoteLines) => {
	const number = NUMBERED_RE.exec(line)?.[1]
	return BULLET_RE.test(line) || (number !== undefined && (open !== "text" || Number(number) === 1))
}

const noteLine = (state: NoteLines, line: string): readonly [NoteLines, string] => {
	if (state.fence !== null) {
		const trimmed = Str.trim(line)
		const isClosed =
			Str.startsWith(state.fence)(trimmed) && Arr.every([...trimmed], (char) => char === trimmed[0])
		return [isClosed ? { open: "none", fence: null } : state, line]
	}
	const fence = FENCE_RE.exec(line)?.[1]
	if (fence !== undefined) return [{ open: "none", fence }, line]
	if (Str.trim(line) === "") return [{ open: "none", fence: null }, line]
	if (isListItem(line, state)) return [{ open: "list", fence: null }, line]
	if (state.open === "list" && /^\s/.test(line)) return [state, line]
	// A heading ends on its own line, so no text is open under it.
	const open = HEADING_RE.test(line) ? "none" : "text"
	return [{ open, fence: null }, state.open === "list" ? `\n${line}` : line]
}

/** Text typed right under a list ends it, as notes always read; CommonMark folds it into the last item. */
const withListsEnded = (text: string): string =>
	Arr.join(Arr.mapAccum(Str.split(/\r?\n/)(text), { open: "none", fence: null }, noteLine)[1], "\n")

/** A note's parse, unknown blocks (raw HTML, a task list) as typed; `null` when the parser failed. */
export class ParseNoteMarkdown extends Query.Service<ParseNoteMarkdown>()("maple/ParseNoteMarkdown", {
	args: { text: Schema.String },
	success: Schema.NullOr(MarkdownDocument),
	staleTime: "Infinity",
}) {
	static readonly layer = this.toLayer(({ text }) =>
		Effect.map(
			parseMarkdownTexts([withListsEnded(text)], { keepsUnknownAsTyped: true }),
			(parsed) => parsed[0]?.document ?? null,
		),
	)
}

const HEADING_CLASSES = {
	1: "text-lg font-semibold",
	2: "text-base font-semibold",
	3: "text-sm font-medium",
	4: "text-sm font-medium",
	5: "text-xs font-medium",
	6: "text-xs font-medium",
} as const

const noteViews = <M>(h: Html.H<M>): MdViews<M> => {
	const views: MdViews<M> = {
		...streamdownViews(h),
		InlineCode: ({ value }) => InlineCode(h).children(value),
		Strong: (_node, content) => h.strong(content),
		Heading: ({ level }, content) =>
			h.div.class(`${HEADING_CLASSES[level]} mt-2 first:mt-0`).children(content),
		Paragraph: (_node, content) => h.p.class("leading-relaxed").children(content),
		// A linked image is its label: an image is a link itself, and links do not nest.
		Link: ({ url, content }) =>
			TextLink(h, { href: url, weight: "normal", isUnderlined: true })
				.attrs({ target: "_blank", rel: "noreferrer" })
				.children(
					inlineContent(
						{ ...views, Image: (image) => (image.alt === "" ? image.url : image.alt) },
						content,
					),
				),
		List: ({ isOrdered, maybeStartNumber }, items) =>
			isOrdered
				? h.ol
						.class("pl-5 list-decimal space-y-0.5")
						.attr("start", Option.getOrUndefined(Option.map(maybeStartNumber, String)))
						.children(items)
				: h.ul.class("pl-5 list-disc space-y-0.5").children(items),
		ListItem: ({ blocks: [first, ...rest] }, blocks) =>
			h.li(
				first?._tag === "Paragraph" && Arr.isArrayEmpty(rest)
					? inlineContent(views, first.content)
					: blocks,
			),
	}
	return views
}

const NoteDef = Html.component({
	name: "MarkdownNote",
	props: Schema.Struct({ content: Schema.String }),
	model: Schema.Struct({}),
	message: Schema.Never,
	queries: { document: { query: ParseNoteMarkdown, args: ({ props }) => ({ text: props.content }) } },
})

export const MarkdownNote = NoteDef.make({
	init: () => ({}),
	update: ($) => $.model,
	view: (h) => {
		const { document } = h.queries
		return h.div
			.class("text-xs text-foreground space-y-2")
			.children(
				AsyncResult.isInitial(document)
					? null
					: AsyncResult.isSuccess(document) && document.value !== null
						? viewBlocks(document.value, noteViews(h))
						: h.p
								.class("leading-relaxed whitespace-pre-wrap")
								.children(Str.trim(h.props.content)),
			)
	},
}).pipe(Component.provide([ParseNoteMarkdown.layer]))
