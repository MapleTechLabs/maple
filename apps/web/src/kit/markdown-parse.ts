import type * as Mdast from "mdast"
import type { ContainerDirective, LeafDirective } from "mdast-util-directive"
import { Array as Arr, Option, Record as Rec, String as Str } from "effect"
import remarkDirective from "remark-directive"
import remarkFrontmatter from "remark-frontmatter"
import remarkGfm from "remark-gfm"
import remarkParse from "remark-parse"
import { unified } from "unified"
import {
	type Alignment,
	type Block,
	Blockquote,
	CodeBlock,
	Emphasis,
	HardBreak,
	Heading,
	Image,
	type Inline,
	InlineCode,
	Island,
	Link,
	List,
	ListItem,
	type MarkdownDocument,
	Paragraph,
	Strikethrough,
	Strong,
	Table,
	TableCell,
	TableRow,
	Text,
	ThematicBreak,
} from "./markdown-document"

// Markdown source to a `MarkdownDocument`: remark (CommonMark + GFM, with frontmatter and directives
// recognised so they never read as other nodes), then each mdast node into the document vocabulary.
// Anything outside it (raw HTML, references, footnotes, task items, frontmatter, inline
// directives, an unsafe URL scheme) rejects the whole text: `Option.none()`.

const processor = unified()
	.use(remarkParse)
	.use(remarkFrontmatter)
	.use(remarkGfm)
	.use(remarkDirective)
	.freeze()

/** Same pipeline without `remark-directive`, for prose surfaces that do not render directives. */
const proseProcessor = unified().use(remarkParse).use(remarkFrontmatter).use(remarkGfm).freeze()

const URL_SCHEME = /^[a-zA-Z][a-zA-Z0-9+.-]*:/
const SAFE_URL_SCHEME = /^(?:https?|mailto|tel):/i

/** A relative URL or an http(s), mailto or tel one; browsers drop control characters and spaces first. */
const safeUrl = (url: string): Option.Option<string> => {
	// oxlint-disable-next-line no-control-regex -- the characters a browser strips from a URL
	const compact = Str.replace(/[\x00-\x20]/g, "")(url)
	if (Str.startsWith("//")(compact) || Str.startsWith("/\\")(compact) || Str.startsWith("\\")(compact))
		return Option.none()
	return URL_SCHEME.test(compact) && !SAFE_URL_SCHEME.test(compact) ? Option.none() : Option.some(url)
}

const all = <A, B>(items: ReadonlyArray<A>, f: (item: A) => Option.Option<B>): Option.Option<Array<B>> =>
	Option.all(Arr.map(items, f))

/** `<scheme:rest>` with a scheme that is not safe, as the text it was written as: it is prose, not a link. */
const unsafeAutolinkText = (node: Mdast.Link): Option.Option<Inline> => {
	const label = node.children[0]
	return node.children.length === 1 && label?.type === "text" && label.value === node.url
		? Option.some(Text({ value: `<${node.url}>` }))
		: Option.none()
}

const toInline = (node: Mdast.PhrasingContent): Option.Option<Inline> => {
	switch (node.type) {
		case "text":
			return Option.some(Text({ value: node.value }))
		case "inlineCode":
			return Option.some(InlineCode({ value: node.value }))
		case "break":
			return Option.some(HardBreak())
		case "emphasis":
			return Option.map(all(node.children, toInline), (content) => Emphasis({ content }))
		case "strong":
			return Option.map(all(node.children, toInline), (content) => Strong({ content }))
		case "delete":
			return Option.map(all(node.children, toInline), (content) => Strikethrough({ content }))
		case "link":
			return Option.match(safeUrl(node.url), {
				onNone: () => unsafeAutolinkText(node),
				onSome: (url) =>
					Option.map(all(node.children, toInline), (content): Inline =>
						Link({ url, maybeTitle: Option.fromNullishOr(node.title), content }),
					),
			})
		case "image":
			return Option.map(safeUrl(node.url), (url) =>
				Image({ url, alt: node.alt ?? "", maybeTitle: Option.fromNullishOr(node.title) }),
			)
		default:
			return Option.none()
	}
}

const ALIGNMENT = { left: "Left", center: "Center", right: "Right" } as const satisfies Record<
	Exclude<Mdast.AlignType, null>,
	Alignment
>

const toTableRow = (row: Mdast.TableRow): Option.Option<TableRow> =>
	Option.map(
		all(row.children, (cell) =>
			Option.map(all(cell.children, toInline), (content) => TableCell({ content })),
		),
		(cells) => TableRow({ cells }),
	)

const toIsland = (directive: LeafDirective | ContainerDirective, blocks: ReadonlyArray<Block>): Island =>
	Island({
		name: directive.name,
		attributes: Rec.map(directive.attributes ?? {}, (value) => value ?? ""),
		blocks,
	})

const toListItem = (node: Mdast.ListItem): Option.Option<ListItem> =>
	node.checked === null || node.checked === undefined
		? Option.map(all(node.children, toBlock), (blocks) => ListItem({ blocks }))
		: Option.none()

const toBlock = (node: Mdast.RootContent): Option.Option<Block> => {
	switch (node.type) {
		case "heading":
			return Option.map(all(node.children, toInline), (content) =>
				Heading({ level: node.depth, content }),
			)
		case "paragraph":
			return Option.map(all(node.children, toInline), (content) => Paragraph({ content }))
		case "code":
			return Option.some(
				CodeBlock({
					maybeLanguage: Option.fromNullishOr(node.lang),
					maybeMeta: Option.fromNullishOr(node.meta),
					value: node.value,
				}),
			)
		case "list":
			return Option.flatMap(all(node.children, toListItem), (items) =>
				Arr.isArrayNonEmpty(items)
					? Option.some(
							List({
								isOrdered: node.ordered === true,
								maybeStartNumber: Option.fromNullishOr(node.start),
								items,
							}),
						)
					: Option.none(),
			)
		case "blockquote":
			return Option.map(all(node.children, toBlock), (blocks) => Blockquote({ blocks }))
		case "thematicBreak":
			return Option.some(ThematicBreak())
		case "table":
			return Option.flatMap(all(node.children, toTableRow), (rows) =>
				Arr.matchLeft(rows, {
					onEmpty: () => Option.none(),
					onNonEmpty: (headerRow, bodyRows) =>
						Option.some(
							Table({
								alignments: Arr.map(node.align ?? [], (align) =>
									align === null ? "None" : ALIGNMENT[align],
								),
								headerRow,
								bodyRows,
							}),
						),
				}),
			)
		case "leafDirective":
			return Arr.isArrayEmpty(node.children) ? Option.some(toIsland(node, [])) : Option.none()
		case "containerDirective":
			return Option.map(all(node.children, toBlock), (blocks) => toIsland(node, blocks))
		default:
			return Option.none()
	}
}

/** A top-level block outside the vocabulary, as the lines it was typed on. */
const typedBlock = (source: string, node: Mdast.RootContent): Block =>
	Paragraph({
		content: Arr.intersperse(
			Arr.map(
				Str.split("\n")(Str.slice(node.position?.start.offset, node.position?.end.offset)(source)),
				(value): Inline => Text({ value }),
			),
			HardBreak(),
		),
	})

export type ParseMarkdownOptions = Readonly<{ directives?: boolean; keepsUnknownAsTyped?: boolean }>

/**
 * The document `source` holds, or `Option.none()` when it holds a node outside the vocabulary;
 * `keepsUnknownAsTyped` draws just that block as typed. `directives: false` is for prose surfaces.
 */
export const parseMarkdown = (
	source: string,
	options?: ParseMarkdownOptions,
): Option.Option<MarkdownDocument> => {
	const active = options?.directives === false ? proseProcessor : processor
	const nodes = active.parse(source).children
	return options?.keepsUnknownAsTyped === true
		? Option.some({
				blocks: Arr.map(nodes, (node) =>
					Option.getOrElse(toBlock(node), () => typedBlock(source, node)),
				),
			})
		: Option.map(all(nodes, toBlock), (blocks) => ({ blocks }))
}
