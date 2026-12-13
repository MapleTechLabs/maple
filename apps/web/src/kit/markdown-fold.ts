// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
/**
 * A parsed markdown document folded into Effect UI nodes, one view per node, with a default view
 * for each node a caller does not replace.
 */
import type * as Markdown from "@/kit/markdown-document"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { Number as Num, Array as Arr, Option } from "effect"

/** A child of a rendered node: an element, a run of text, or nothing (an island). */
export type MdChild<M> = View.Content<M> | string | null
/** Rendered inline content, ready to pass as element children. */
export type MdInline<M> = ReadonlyArray<MdChild<M>>

/** One view per markdown node; container nodes get their rendered content beside the node. */
export type MdViews<M> = Readonly<{
	Text: (text: Markdown.Text) => MdChild<M>
	InlineCode: (code: Markdown.InlineCode) => MdChild<M>
	HardBreak: (hardBreak: Markdown.HardBreak) => MdChild<M>
	Emphasis: (node: Markdown.Emphasis, content: MdInline<M>) => MdChild<M>
	Strong: (node: Markdown.Strong, content: MdInline<M>) => MdChild<M>
	Strikethrough: (node: Markdown.Strikethrough, content: MdInline<M>) => MdChild<M>
	Link: (link: Markdown.Link, content: MdInline<M>) => MdChild<M>
	Image: (image: Markdown.Image) => MdChild<M>
	Heading: (heading: Markdown.Heading, content: MdInline<M>) => MdChild<M>
	Paragraph: (paragraph: Markdown.Paragraph, content: MdInline<M>) => MdChild<M>
	CodeBlock: (codeBlock: Markdown.CodeBlock, occurrenceIndex: number) => MdChild<M>
	List: (list: Markdown.List, items: MdInline<M>) => MdChild<M>
	ListItem: (item: Markdown.ListItem, blocks: MdInline<M>) => MdChild<M>
	Blockquote: (quote: Markdown.Blockquote, blocks: MdInline<M>) => MdChild<M>
	ThematicBreak: (rule: Markdown.ThematicBreak) => MdChild<M>
	Table: (table: Markdown.Table, headerRow: MdChild<M>, bodyRows: MdInline<M>) => MdChild<M>
	TableRow: (row: Markdown.TableRow, cells: MdInline<M>) => MdChild<M>
	TableCell: (
		cell: Markdown.TableCell,
		content: MdInline<M>,
		alignment: Markdown.Alignment,
		isHeader: boolean,
	) => MdChild<M>
}>

const TEXT_ALIGN = { Left: "left", Center: "center", Right: "right" } as const

/** Unstyled semantic defaults for every node, as `Markdown.defaultViews`. */
export const defaultMdViews = <M>(h: Html.H<M>): MdViews<M> => ({
	Text: ({ value }) => value,
	InlineCode: ({ value }) => h.code(value),
	HardBreak: () => h.br,
	Emphasis: (_node, content) => h.em(content),
	Strong: (_node, content) => h.strong(content),
	Strikethrough: (_node, content) => h.del(content),
	Link: ({ url, maybeTitle }, content) =>
		h.a.attrs({ href: url, title: Option.getOrUndefined(maybeTitle) }).children(content),
	Image: ({ url, alt, maybeTitle }) =>
		h.img.attrs({ src: url, alt, title: Option.getOrUndefined(maybeTitle) }),
	Heading: ({ level }, content) =>
		level === 1
			? h.h1(content)
			: level === 2
				? h.h2(content)
				: level === 3
					? h.h3(content)
					: level === 4
						? h.h4(content)
						: level === 5
							? h.h5(content)
							: h.h6(content),
	Paragraph: (_node, content) => h.p(content),
	CodeBlock: ({ value }) => h.pre(h.code(value)),
	List: ({ isOrdered, maybeStartNumber }, items) =>
		isOrdered
			? h.ol.attr("start", Option.getOrUndefined(Option.map(maybeStartNumber, String))).children(items)
			: h.ul(items),
	ListItem: (_node, blocks) => h.li(blocks),
	Blockquote: (_node, blocks) => h.blockquote(blocks),
	ThematicBreak: () => h.hr,
	Table: (_node, headerRow, bodyRows) => h.table(h.thead(headerRow), h.tbody(bodyRows)),
	TableRow: (_node, cells) => h.tr(cells),
	TableCell: (_node, content, alignment, isHeader) =>
		alignment === "None"
			? isHeader
				? h.th(content)
				: h.td(content)
			: isHeader
				? h.th.attr("style", styleText({ textAlign: TEXT_ALIGN[alignment] })).children(content)
				: h.td.attr("style", styleText({ textAlign: TEXT_ALIGN[alignment] })).children(content),
})

const inlineView = <M>(views: MdViews<M>, inline: Markdown.Inline): MdChild<M> => {
	switch (inline._tag) {
		case "Text":
			return views.Text(inline)
		case "InlineCode":
			return views.InlineCode(inline)
		case "HardBreak":
			return views.HardBreak(inline)
		case "Emphasis":
			return views.Emphasis(inline, inlineContent(views, inline.content))
		case "Strong":
			return views.Strong(inline, inlineContent(views, inline.content))
		case "Strikethrough":
			return views.Strikethrough(inline, inlineContent(views, inline.content))
		case "Link":
			return views.Link(inline, inlineContent(views, inline.content))
		case "Image":
			return views.Image(inline)
	}
}

/** Inline nodes rendered in order. */
export const inlineContent = <M>(views: MdViews<M>, content: ReadonlyArray<Markdown.Inline>): MdInline<M> =>
	Arr.map(content, (inline) => inlineView(views, inline))

const tableRow = <M>(views: MdViews<M>, table: Markdown.Table, row: Markdown.TableRow, isHeader: boolean) =>
	views.TableRow(
		row,
		Arr.map(row.cells, (cell, column) =>
			views.TableCell(
				cell,
				inlineContent(views, cell.content),
				table.alignments[column] ?? "None",
				isHeader,
			),
		),
	)

type FoldState = { codeBlocks: number }

const blockView = <M>(views: MdViews<M>, state: FoldState, block: Markdown.Block): MdChild<M> => {
	switch (block._tag) {
		case "Heading":
			return views.Heading(block, inlineContent(views, block.content))
		case "Paragraph":
			return views.Paragraph(block, inlineContent(views, block.content))
		case "CodeBlock": {
			const index = state.codeBlocks
			state.codeBlocks = Num.increment(index)
			return views.CodeBlock(block, index)
		}
		case "List":
			return views.List(
				block,
				Arr.map(block.items, (item) => views.ListItem(item, blocksOf(views, state, item.blocks))),
			)
		case "Blockquote":
			return views.Blockquote(block, blocksOf(views, state, block.blocks))
		case "ThematicBreak":
			return views.ThematicBreak(block)
		case "Table":
			return views.Table(
				block,
				tableRow(views, block, block.headerRow, true),
				Arr.map(block.bodyRows, (row) => tableRow(views, block, row, false)),
			)
		// No islands are registered: like Foldkit's fold with none, an island draws nothing.
		case "Island":
			return null
	}
}

const blocksOf = <M>(
	views: MdViews<M>,
	state: FoldState,
	blocks: ReadonlyArray<Markdown.Block>,
): MdInline<M> => Arr.map(blocks, (block) => blockView(views, state, block))

/** One node per top-level block, for the caller's own container. */
export const viewBlocks = <M>(
	document: Pick<Markdown.MarkdownDocument, "blocks">,
	views: MdViews<M>,
): MdInline<M> => blocksOf(views, { codeBlocks: 0 }, document.blocks)
