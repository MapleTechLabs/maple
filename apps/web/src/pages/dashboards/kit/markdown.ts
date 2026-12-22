import { validateUrlScheme } from "@maple/ui/lib/sanitizers"
import { Number as Num, Array as Arr, String as Str } from "effect"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { InlineCode } from "@maple/views/kit/InlineCode"
import { TextLink } from "@maple/views/kit/TextLink"
import { Typography } from "@maple/views/kit/Typography"

// Headings, bullet and numbered lists, paragraphs; inline links, bold, italic and code.

const HEADING_RE = /^(#{1,6})\s+(.*)$/
const LIST_RE = /^[-*]\s+(.*)$/
const ORDERED_LIST_RE = /^(\d+)\.\s+(.*)$/
const INLINE_RE = /(\[[^\]]+\]\([^)]+\))|(\*\*[^*]+\*\*)|(\*[^*]+\*)|(`[^`]+`)/g
const LINK_RE = /^\[([^\]]+)\]\(([^)]+)\)$/

/** The text between tokens stays plain, each token its element. */
const renderInline = <M>(h: Html.H<M>, text: string): ReadonlyArray<View.Content<M> | string> => {
	const matches = [...Str.matchAll(INLINE_RE)(text)]
	const pieces = Arr.reduce<
		(typeof matches)[number],
		{ cursor: number; nodes: ReadonlyArray<View.Content<M> | string> }
	>(matches, { cursor: 0, nodes: [] }, (state, match) => {
		const segment = match[0]
		const index = match.index ?? 0
		const before = index > state.cursor ? [Str.slice(state.cursor, index)(text)] : []
		return {
			cursor: Num.sum(index, segment.length),
			nodes: [...state.nodes, ...before, ...inlineToken(h, segment)],
		}
	})
	return pieces.cursor < text.length ? [...pieces.nodes, Str.slice(pieces.cursor)(text)] : pieces.nodes
}

const inlineToken = <M>(h: Html.H<M>, segment: string): ReadonlyArray<View.Content<M> | string> => {
	if (Str.startsWith("[")(segment)) {
		const link = LINK_RE.exec(segment)
		if (link === null) return []
		const label = link[1] ?? ""
		const target = link[2] ?? ""
		const safeHref = validateUrlScheme(target)
		// A `javascript:` or `data:` target renders as plain text, never a link.
		return safeHref === null
			? [
					Typography(h, { tone: "muted" })
						.attr("title", `Blocked unsupported link scheme: ${target}`)
						.children(label),
				]
			: [
					TextLink(h, {
						href: safeHref,
						weight: "normal",
						isUnderlined: true,
					})
						.attrs({ target: "_blank", rel: "noreferrer" })
						.children(label),
				]
	}
	if (Str.startsWith("**")(segment)) return [h.strong(Str.slice(2, -2)(segment))]
	if (Str.startsWith("*")(segment)) return [h.em(Str.slice(1, -1)(segment))]
	return [InlineCode(h).children(Str.slice(1, -1)(segment))]
}

/** `start`: the number typed on an ordered list's first item. */
type List = Readonly<{ isOrdered: boolean; start: number; items: ReadonlyArray<string> }>

type Block =
	| Readonly<{ kind: "paragraph"; text: string }>
	| Readonly<{ kind: "list" } & List>
	| Readonly<{ kind: "heading"; level: number; text: string }>

type ParseState = Readonly<{
	blocks: ReadonlyArray<Block>
	paragraph: ReadonlyArray<string>
	list: List | null
}>

const flushParagraph = (state: ParseState): ParseState =>
	state.paragraph.length === 0
		? state
		: {
				...state,
				blocks: [...state.blocks, { kind: "paragraph", text: Arr.join(state.paragraph, " ") }],
				paragraph: [],
			}

const flushList = (state: ParseState): ParseState =>
	state.list === null || state.list.items.length === 0
		? { ...state, list: null }
		: { ...state, blocks: [...state.blocks, { kind: "list", ...state.list }], list: null }

const parseLine = (state: ParseState, rawLine: string): ParseState => {
	const line = Str.trim(rawLine)
	if (line === "") return flushList(flushParagraph(state))
	const heading = HEADING_RE.exec(line)
	if (heading !== null) {
		const flushed = flushList(flushParagraph(state))
		return {
			...flushed,
			blocks: [
				...flushed.blocks,
				{ kind: "heading", level: (heading[1] ?? "#").length, text: heading[2] ?? "" },
			],
		}
	}
	const numbered = ORDERED_LIST_RE.exec(line)
	const item = LIST_RE.exec(line)?.[1] ?? numbered?.[2]
	if (item !== undefined) {
		const isOrdered = numbered !== null
		const flushed = flushParagraph(state)
		const continued =
			flushed.list !== null && flushed.list.isOrdered === isOrdered
				? flushed
				: { ...flushList(flushed), list: null }
		const list = continued.list ?? { isOrdered, start: Number(numbered?.[1] ?? 1), items: [] }
		return { ...continued, list: { ...list, items: [...list.items, item] } }
	}
	// The list above ends here, so the text stays below it.
	const flushed = flushList(state)
	return { ...flushed, paragraph: [...flushed.paragraph, line] }
}

const HEADING_SIZES = ["text-lg", "text-base", "text-sm", "text-sm", "text-xs", "text-xs"]

const renderBlock = <M>(h: Html.H<M>, block: Block) => {
	switch (block.kind) {
		case "paragraph":
			return h.p.class("leading-relaxed").children(renderInline(h, block.text))
		case "heading": {
			const weight = block.level <= 2 ? "font-semibold" : "font-medium"
			return h.div
				.class(`${HEADING_SIZES[Num.decrement(block.level)] ?? "text-xs"} ${weight} mt-2 first:mt-0`)
				.children(renderInline(h, block.text))
		}
		case "list": {
			const className = `pl-5 ${block.isOrdered ? "list-decimal" : "list-disc"} space-y-0.5`
			const items = Arr.map(block.items, (item) => h.li(renderInline(h, item)))
			return block.isOrdered
				? h.ol.class(className).attr("start", String(block.start)).children(items)
				: h.ul.class(className).children(items)
		}
	}
}

/** The note's blocks in order. */
export const renderMarkdown = <M>(h: Html.H<M>, content: string): ReadonlyArray<View.Content<M>> => {
	const parsed = Arr.reduce<string, ParseState>(
		Str.split(/\r?\n/)(content),
		{ blocks: [], paragraph: [], list: null },
		parseLine,
	)
	return Arr.map(flushList(flushParagraph(parsed)).blocks, (block) => renderBlock(h, block))
}
