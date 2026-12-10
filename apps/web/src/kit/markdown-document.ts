import { type Array as Arr, type Option, Schema } from "effect"
import { taggedStruct } from "@maple/views/data/tagged-union"

// A parsed markdown document as data: the blocks and inlines chat answers and agent sessions draw.
// Its encoded form (absent options as `null`) is what the agent session query stores.

export type Text = Readonly<{ _tag: "Text"; value: string }>
export type InlineCode = Readonly<{ _tag: "InlineCode"; value: string }>
export type HardBreak = Readonly<{ _tag: "HardBreak" }>
export type Emphasis = Readonly<{ _tag: "Emphasis"; content: ReadonlyArray<Inline> }>
export type Strong = Readonly<{ _tag: "Strong"; content: ReadonlyArray<Inline> }>
export type Strikethrough = Readonly<{ _tag: "Strikethrough"; content: ReadonlyArray<Inline> }>
export type Link = Readonly<{
	_tag: "Link"
	url: string
	maybeTitle: Option.Option<string>
	content: ReadonlyArray<Inline>
}>
export type Image = Readonly<{ _tag: "Image"; url: string; alt: string; maybeTitle: Option.Option<string> }>
export type Inline = Text | InlineCode | HardBreak | Emphasis | Strong | Strikethrough | Link | Image

type InlineEncoded =
	| Readonly<{ _tag: "Text"; value: string }>
	| Readonly<{ _tag: "InlineCode"; value: string }>
	| Readonly<{ _tag: "HardBreak" }>
	| Readonly<{ _tag: "Emphasis"; content: ReadonlyArray<InlineEncoded> }>
	| Readonly<{ _tag: "Strong"; content: ReadonlyArray<InlineEncoded> }>
	| Readonly<{ _tag: "Strikethrough"; content: ReadonlyArray<InlineEncoded> }>
	| Readonly<{
			_tag: "Link"
			url: string
			maybeTitle: string | null | undefined
			content: ReadonlyArray<InlineEncoded>
	  }>
	| Readonly<{ _tag: "Image"; url: string; alt: string; maybeTitle: string | null | undefined }>

const maybeString = Schema.OptionFromNullishOr(Schema.String, { onNoneEncoding: null })

export const Text = taggedStruct("Text", { value: Schema.String })
export const InlineCode = taggedStruct("InlineCode", { value: Schema.String })
export const HardBreak = taggedStruct("HardBreak")
export const Inline: Schema.Codec<Inline, InlineEncoded> = Schema.suspend(
	(): Schema.Codec<Inline, InlineEncoded> =>
		Schema.Union([Text, InlineCode, HardBreak, Emphasis, Strong, Strikethrough, Link, Image]),
)
export const Emphasis = taggedStruct("Emphasis", { content: Schema.Array(Inline) })
export const Strong = taggedStruct("Strong", { content: Schema.Array(Inline) })
export const Strikethrough = taggedStruct("Strikethrough", { content: Schema.Array(Inline) })
export const Link = taggedStruct("Link", {
	url: Schema.String,
	maybeTitle: maybeString,
	content: Schema.Array(Inline),
})
export const Image = taggedStruct("Image", {
	url: Schema.String,
	alt: Schema.String,
	maybeTitle: maybeString,
})

export const HeadingLevel = Schema.Literals([1, 2, 3, 4, 5, 6])
export type HeadingLevel = typeof HeadingLevel.Type
/** A table column's alignment, from the delimiter row. */
export const Alignment = Schema.Literals(["None", "Left", "Center", "Right"])
export type Alignment = typeof Alignment.Type

export type Heading = Readonly<{ _tag: "Heading"; level: HeadingLevel; content: ReadonlyArray<Inline> }>
export type Paragraph = Readonly<{ _tag: "Paragraph"; content: ReadonlyArray<Inline> }>
/** A fenced code block; `maybeMeta` is what follows the language on the opening fence. */
export type CodeBlock = Readonly<{
	_tag: "CodeBlock"
	maybeLanguage: Option.Option<string>
	maybeMeta: Option.Option<string>
	value: string
}>
export type ListItem = Readonly<{ _tag: "ListItem"; blocks: ReadonlyArray<Block> }>
export type List = Readonly<{
	_tag: "List"
	isOrdered: boolean
	maybeStartNumber: Option.Option<number>
	items: Arr.NonEmptyReadonlyArray<ListItem>
}>
export type Blockquote = Readonly<{ _tag: "Blockquote"; blocks: ReadonlyArray<Block> }>
export type ThematicBreak = Readonly<{ _tag: "ThematicBreak" }>
export type TableCell = Readonly<{ _tag: "TableCell"; content: ReadonlyArray<Inline> }>
export type TableRow = Readonly<{ _tag: "TableRow"; cells: ReadonlyArray<TableCell> }>
/** A GFM table; the first source row is the header row. */
export type Table = Readonly<{
	_tag: "Table"
	alignments: ReadonlyArray<Alignment>
	headerRow: TableRow
	bodyRows: ReadonlyArray<TableRow>
}>
/** A directive (`::Name{a="b"}`, or `:::Name` holding blocks). */
export type Island = Readonly<{
	_tag: "Island"
	name: string
	attributes: Readonly<Record<string, string>>
	blocks: ReadonlyArray<Block>
}>
export type Block = Heading | Paragraph | CodeBlock | List | Blockquote | ThematicBreak | Table | Island

type TableCellEncoded = Readonly<{ _tag: "TableCell"; content: ReadonlyArray<InlineEncoded> }>
type TableRowEncoded = Readonly<{ _tag: "TableRow"; cells: ReadonlyArray<TableCellEncoded> }>
type BlockEncoded =
	| Readonly<{ _tag: "Heading"; level: HeadingLevel; content: ReadonlyArray<InlineEncoded> }>
	| Readonly<{ _tag: "Paragraph"; content: ReadonlyArray<InlineEncoded> }>
	| Readonly<{
			_tag: "CodeBlock"
			maybeLanguage: string | null | undefined
			maybeMeta: string | null | undefined
			value: string
	  }>
	| Readonly<{
			_tag: "List"
			isOrdered: boolean
			maybeStartNumber: number | null | undefined
			items: Arr.NonEmptyReadonlyArray<
				Readonly<{ _tag: "ListItem"; blocks: ReadonlyArray<BlockEncoded> }>
			>
	  }>
	| Readonly<{ _tag: "Blockquote"; blocks: ReadonlyArray<BlockEncoded> }>
	| Readonly<{ _tag: "ThematicBreak" }>
	| Readonly<{
			_tag: "Table"
			alignments: ReadonlyArray<Alignment>
			headerRow: TableRowEncoded
			bodyRows: ReadonlyArray<TableRowEncoded>
	  }>
	| Readonly<{
			_tag: "Island"
			name: string
			attributes: Readonly<Record<string, string>>
			blocks: ReadonlyArray<BlockEncoded>
	  }>

export const Block: Schema.Codec<Block, BlockEncoded> = Schema.suspend(
	(): Schema.Codec<Block, BlockEncoded> =>
		Schema.Union([Heading, Paragraph, CodeBlock, List, Blockquote, ThematicBreak, Table, Island]),
)
export const Heading = taggedStruct("Heading", { level: HeadingLevel, content: Schema.Array(Inline) })
export const Paragraph = taggedStruct("Paragraph", { content: Schema.Array(Inline) })
export const CodeBlock = taggedStruct("CodeBlock", {
	maybeLanguage: maybeString,
	maybeMeta: maybeString,
	value: Schema.String,
})
export const ListItem = taggedStruct("ListItem", { blocks: Schema.Array(Block) })
export const List = taggedStruct("List", {
	isOrdered: Schema.Boolean,
	maybeStartNumber: Schema.OptionFromNullishOr(Schema.Number, { onNoneEncoding: null }),
	items: Schema.NonEmptyArray(ListItem),
})
export const Blockquote = taggedStruct("Blockquote", { blocks: Schema.Array(Block) })
export const ThematicBreak = taggedStruct("ThematicBreak")
export const TableCell = taggedStruct("TableCell", { content: Schema.Array(Inline) })
export const TableRow = taggedStruct("TableRow", { cells: Schema.Array(TableCell) })
export const Table = taggedStruct("Table", {
	alignments: Schema.Array(Alignment),
	headerRow: TableRow,
	bodyRows: Schema.Array(TableRow),
})
export const Island = taggedStruct("Island", {
	name: Schema.String,
	attributes: Schema.Record(Schema.String, Schema.String),
	blocks: Schema.Array(Block),
})

/** A parsed document: its block sequence. */
export const MarkdownDocument = Schema.Struct({ blocks: Schema.Array(Block) })
export type MarkdownDocument = typeof MarkdownDocument.Type
