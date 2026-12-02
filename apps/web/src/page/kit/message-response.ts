import * as Markdown from "@foldkit/markdown"
import { cn } from "@maple/ui/lib/utils"
import { Option, Array as Arr, String as Str } from "effect"
import type { Html, HtmlBuilder } from "foldkit/html"
import { iconButton } from "@maple/views/ui/icon-button"

// Markdown for agent replies, reviews and investigations, laid out with Streamdown's element
// classes. The parser loads on first use, never at startup.
// TODO(markdown-table): tables are drawn with Streamdown's own table classes, not Maple's table kit.
export { ParsedMarkdown, parseMarkdownTexts } from "./markdown"
export {
	CHECK_PATH,
	COPY_PATH,
	DOWNLOAD_PATH,
	LINE_CLASS,
	paragraphs,
	ROOT_CLASS,
} from "../../native/kit/message-response-parts"
import {
	CHECK_PATH,
	COPY_PATH,
	DOWNLOAD_PATH,
	LINE_CLASS,
	paragraphs,
	ROOT_CLASS,
} from "../../native/kit/message-response-parts"

const streamdown =
	(slot: string, className: string) =>
	<M>(h: HtmlBuilder<M>) => [h.Class(className), h.DataAttribute("streamdown", slot)]

const HEADING_CLASSES = {
	1: "mt-6 mb-2 font-semibold text-3xl",
	2: "mt-6 mb-2 font-semibold text-2xl",
	3: "mt-6 mb-2 font-semibold text-xl",
	4: "mt-6 mb-2 font-semibold text-lg",
	5: "mt-6 mb-2 font-semibold text-base",
	6: "mt-6 mb-2 font-semibold text-sm",
} as const

/** What a code block's two buttons ask the page for. */
export type CodeActions<M> = Readonly<{
	onCopy: (code: string) => M
	onDownload: (code: string, language: string) => M
	/** The code whose Copy shows its check, while Streamdown holds it. */
	copiedCode?: string | null
}>

export const glyph = <M>(h: HtmlBuilder<M>, d: string): Html =>
	h.svg(
		[
			h.AriaHidden(true),
			h.Attribute("color", "currentColor"),
			h.Attribute("height", "16"),
			h.Attribute("size", "14"),
			h.Attribute("stroke-linejoin", "round"),
			h.Attribute("viewBox", "0 0 16 16"),
			h.Attribute("width", "16"),
		],
		[
			h.path([
				h.Attribute("clip-rule", "evenodd"),
				h.Attribute("d", d),
				h.Attribute("fill", "currentColor"),
				h.Attribute("fill-rule", "evenodd"),
			]),
		],
	)

const codeAction = <M>(
	h: HtmlBuilder<M>,
	slot: string,
	label: string,
	d: string,
	onClick: M | undefined,
): Html =>
	iconButton(
		h,
		{
			label,
			size: "icon-xs",
			hasTooltip: false,
			className: "text-muted-foreground hover:text-foreground active:text-foreground",
			attributes: [
				h.DataAttribute("streamdown", slot),
				h.Title(label),
				...(onClick === undefined ? [] : [h.OnClick(onClick)]),
			],
		},
		[glyph(h, d)],
	)

const TOKEN_CLASS =
	"text-[var(--sdm-c,inherit)] dark:text-[var(--shiki-dark,var(--sdm-c,inherit))] bg-[var(--sdm-tbg)] dark:bg-[var(--shiki-dark-bg,var(--sdm-tbg))]"

/** Streamdown's code block without Shiki: the header, the copy and download actions, numbered lines. */
const codeBlock = <M>(
	h: HtmlBuilder<M>,
	value: string,
	language: string,
	actions: CodeActions<M> | undefined,
): Html => {
	const code = Str.replace(/\n+$/, "")(value)
	const isCopied = actions?.copiedCode === code
	return h.div(
		[
			h.Class(
				"relative my-4 flex w-full flex-col gap-2 rounded-md border border-border bg-sidebar p-2",
			),
			h.DataAttribute("language", language),
			h.DataAttribute("streamdown", "code-block"),
			h.Attribute("dir", "ltr"),
			h.Style({ "content-visibility": "auto", "contain-intrinsic-size": "auto 200px" }),
		],
		[
			h.div(
				[
					h.Class("flex h-8 items-center text-muted-foreground text-xs"),
					h.DataAttribute("language", language),
					h.DataAttribute("streamdown", "code-block-header"),
				],
				[h.span([h.Class("ml-1 font-mono lowercase")], [language])],
			),
			h.div(
				[h.Class("pointer-events-none absolute top-2 right-2 z-10 flex items-center")],
				[
					h.div(
						[
							h.Class(
								"pointer-events-auto flex shrink-0 items-center gap-2 rounded-md border bg-surface-float px-1.5 py-1 backdrop-blur-sm",
							),
							h.DataAttribute("streamdown", "code-block-actions"),
						],
						[
							codeAction(
								h,
								"code-block-download-button",
								"Download file",
								DOWNLOAD_PATH,
								actions?.onDownload(code, language),
							),
							codeAction(
								h,
								"code-block-copy-button",
								"Copy Code",
								isCopied ? CHECK_PATH : COPY_PATH,
								actions?.onCopy(code),
							),
							...(isCopied
								? [h.output([h.AriaLive("polite"), h.Class("sr-only")], ["Copied"])]
								: []),
						],
					),
				],
			),
			h.div(
				[
					h.Class(
						"overflow-y-auto overflow-x-auto rounded-md border border-border bg-background p-4 text-sm",
					),
					h.DataAttribute("language", language),
					h.DataAttribute("streamdown", "code-block-body"),
					h.Style({ "max-height": "400px" }),
				],
				[
					h.pre(
						[
							h.Class(
								"bg-[var(--sdm-bg,inherit)] dark:bg-[var(--shiki-dark-bg,var(--sdm-bg,inherit))]",
							),
							h.Style({ "--sdm-bg": "transparent", "--sdm-fg": "inherit" }),
						],
						[
							h.code(
								[h.Class("[counter-increment:line_0] [counter-reset:line]")],
								Arr.map(Str.split("\n")(code), (line) =>
									h.span(
										[h.Class(LINE_CLASS)],
										[
											h.span(
												[
													h.Class(TOKEN_CLASS),
													h.Style({
														"--sdm-c": "inherit",
														"--sdm-tbg": "transparent",
													}),
												],
												[line],
											),
										],
									),
								),
							),
						],
					),
				],
			),
		],
	)
}

/** A surface's own element views over Streamdown's (the chat's tables and chart fences). */
export type ViewOverrides = (views: Markdown.Views) => Partial<Markdown.Views>

const markdownLink = <M>(h: HtmlBuilder<M>, url: string, content: ReadonlyArray<Html | string>): Html =>
	h.a(
		[
			...streamdown("link", "wrap-anywhere font-medium text-primary underline")(h),
			h.Href(url),
			h.Attribute("rel", "noreferrer"),
			h.Attribute("target", "_blank"),
		],
		content,
	)

const imageLabel = (url: string, alt: string): string => (Str.trim(alt) === "" ? url : alt)

// Model output and transcripts are untrusted: an image is a link the reader opens, never a fetch.
const markdownImage = <M>(h: HtmlBuilder<M>, url: string, alt: string): Html =>
	markdownLink(h, url, [imageLabel(url, alt)])

const viewsFor = <M>(
	h: HtmlBuilder<M>,
	actions?: CodeActions<M>,
	overrides?: ViewOverrides,
): Markdown.Views => {
	const views: Markdown.Views = {
		...Markdown.defaultViews,
		InlineCode: ({ value }) =>
			h.code(streamdown("inline-code", "rounded-sm bg-muted px-1.5 py-0.5 font-mono text-sm")(h), [
				value,
			]),
		Strong: (_strong, content) => h.span(streamdown("strong", "font-semibold")(h), content),
		// Link text is re-rendered with images as plain labels, at any nesting depth
		// (`[**![a](u)**](d)`), so a linked image never puts an anchor inside an anchor.
		Link: (link) =>
			markdownLink(
				h,
				link.url,
				Markdown.viewBlocks(
					{ blocks: [{ _tag: "Paragraph", content: link.content }] },
					{
						views: {
							...viewsFor(h, actions, overrides),
							Paragraph: (_paragraph, inline) => h.span([], inline),
							Image: ({ url, alt }) => h.span([], [imageLabel(url, alt)]),
						},
					},
				),
			),
		Image: ({ url, alt }) => markdownImage(h, url, alt),
		Heading: ({ level }, content) => {
			const attributes = streamdown(`heading-${level}`, HEADING_CLASSES[level])(h)
			if (level === 1) return h.h1(attributes, content)
			if (level === 2) return h.h2(attributes, content)
			if (level === 3) return h.h3(attributes, content)
			if (level === 4) return h.h4(attributes, content)
			return level === 5 ? h.h5(attributes, content) : h.h6(attributes, content)
		},
		CodeBlock: ({ value, maybeLanguage }) =>
			codeBlock(
				h,
				value,
				Option.getOrElse(maybeLanguage, () => ""),
				actions,
			),
		List: ({ isOrdered }, items) =>
			isOrdered
				? h.ol(
						streamdown(
							"ordered-list",
							"list-inside list-decimal whitespace-normal [li_&]:pl-6",
						)(h),
						items,
					)
				: h.ul(
						streamdown(
							"unordered-list",
							"list-inside list-disc whitespace-normal [li_&]:pl-6",
						)(h),
						items,
					),
		// Streamdown unwraps an item's lone paragraph; its inline content sits in a span here.
		ListItem: (item, blocks) =>
			h.li(
				streamdown("list-item", "py-1 [&>p]:inline")(h),
				item.blocks.length === 1 && item.blocks[0]?._tag === "Paragraph"
					? Markdown.viewBlocks(
							{ blocks: item.blocks },
							{
								views: {
									...viewsFor(h, actions, overrides),
									Paragraph: (_paragraph, content) => h.span([], content),
								},
							},
						)
					: blocks,
			),
		Blockquote: (_quote, blocks) =>
			h.blockquote(
				streamdown(
					"blockquote",
					"my-4 border-foreground-faint border-l-4 pl-4 text-muted-foreground italic",
				)(h),
				blocks,
			),
		ThematicBreak: () => h.hr(streamdown("horizontal-rule", "my-6 border-border")(h)),
		Table: (_table, headerRow, bodyRows) =>
			h.div(
				[h.DataAttribute("streamdown", "table-wrapper")],
				[
					h.table(streamdown("table", "w-full border-collapse border border-border")(h), [
						h.thead(streamdown("table-header", "bg-surface-strong")(h), [headerRow]),
						h.tbody(streamdown("table-body", "divide-y divide-border")(h), bodyRows),
					]),
				],
			),
		TableRow: (_row, cells) => h.tr(streamdown("table-row", "border-border")(h), cells),
		TableCell: (_cell, content, _alignment, isHeader) =>
			isHeader
				? h.th(
						streamdown(
							"table-header-cell",
							"whitespace-nowrap px-4 py-2 text-left font-semibold text-sm",
						)(h),
						content,
					)
				: h.td(streamdown("table-cell", "px-4 py-2 text-sm")(h), content),
	}
	return overrides === undefined ? views : { ...views, ...overrides(views) }
}

/** The laid-out body; before the parse lands (or for a rejected or unparsed text) its paragraphs as plain text. */
export const messageResponse = <M>(
	h: HtmlBuilder<M>,
	document: Markdown.MarkdownDocument | null,
	text: string,
	className?: string,
	actions?: CodeActions<M>,
	overrides?: ViewOverrides,
): Html =>
	h.div(
		[h.Class(cn(ROOT_CLASS, className))],
		document === null
			? Arr.map(paragraphs(text), (paragraph) => h.p([], [paragraph]))
			: Markdown.viewBlocks(document, { views: viewsFor(h, actions, overrides) }),
	)
