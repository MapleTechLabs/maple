/**
 * Markdown for agent replies and investigations, laid out with Streamdown's element classes
 * (the Effect UI form of `page/kit/message-response`).
 */
import type * as Markdown from "@/kit/markdown-document"
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { IconButton } from "@maple/views/kit/IconButton"
import { cn } from "@maple/ui/lib/utils"
import { Array as Arr, Option, String as Str } from "effect"
import { defaultMdViews, type MdChild, type MdInline, type MdViews, viewBlocks } from "./markdown-fold"
import {
	CHECK_PATH,
	COPY_PATH,
	DOWNLOAD_PATH,
	LINE_CLASS,
	paragraphs,
	ROOT_CLASS,
} from "./message-response-parts"

export { CHECK_PATH, COPY_PATH, DOWNLOAD_PATH, LINE_CLASS, paragraphs, ROOT_CLASS }

const HEADING_CLASSES = {
	1: "mt-6 mb-2 font-semibold text-3xl",
	2: "mt-6 mb-2 font-semibold text-2xl",
	3: "mt-6 mb-2 font-semibold text-xl",
	4: "mt-6 mb-2 font-semibold text-lg",
	5: "mt-6 mb-2 font-semibold text-base",
	6: "mt-6 mb-2 font-semibold text-sm",
} as const

const TOKEN_CLASS =
	"text-[var(--sdm-c,inherit)] dark:text-[var(--shiki-dark,var(--sdm-c,inherit))] bg-[var(--sdm-tbg)] dark:bg-[var(--shiki-dark-bg,var(--sdm-tbg))]"

/** What a code block's two buttons ask the page for. */
export type CodeActions<M> = Readonly<{
	onCopy: (code: string) => M
	onDownload: (code: string, language: string) => M
	/** The code whose Copy shows its check. */
	copiedCode?: string | null
}>

/** A surface's own element views over Streamdown's (the chat's tables and chart fences). */
export type MdOverrides<M> = (views: MdViews<M>) => Partial<MdViews<M>>

/** Streamdown's 16px action glyph. Foldkit's also set `size="14"`, which no SVG reads and Effect UI's SVG vocabulary lacks. */
export const StreamdownGlyph = <M>(h: Html.H<M>, d: string) =>
	h.svg
		.attrs({
			"aria-hidden": "true",
			color: "currentColor",
			height: "16",
			"stroke-linejoin": "round",
			viewBox: "0 0 16 16",
			width: "16",
		})
		.children(h.path.attrs({ "clip-rule": "evenodd", d, fill: "currentColor", "fill-rule": "evenodd" }))

const codeAction = <M>(h: Html.H<M>, slot: string, label: string, d: string, onClick: M | undefined) =>
	IconButton(
		h,
		{
			label,
			size: "icon-xs",
			hasTooltip: false,
			className: "text-muted-foreground hover:text-foreground active:text-foreground",
		},
		[StreamdownGlyph(h, d)],
	)
		.attrs({ "data-streamdown": slot, title: label })
		.on("click", () => onClick)

/** Streamdown's code block without Shiki: the header, copy and download, numbered lines. */
const plainCodeBlock = <M>(
	h: Html.H<M>,
	value: string,
	language: string,
	actions: CodeActions<M> | undefined,
) => {
	const code = Str.replace(/\n+$/, "")(value)
	const isCopied = actions?.copiedCode === code
	return h.div
		.class("relative my-4 flex w-full flex-col gap-2 rounded-md border border-border bg-sidebar p-2")
		.attrs({ "data-language": language, "data-streamdown": "code-block", dir: "ltr" })
		.attr("style", styleText({ contentVisibility: "auto", containIntrinsicSize: "auto 200px" }))
		.children(
			language !== "" || actions !== undefined
				? h.div
						.class("flex h-8 items-center text-muted-foreground text-xs")
						.attrs({ "data-language": language, "data-streamdown": "code-block-header" })
						.children(h.span.class("ml-1 font-mono lowercase").children(language))
				: null,
			actions === undefined
				? null
				: h.div.class("pointer-events-none absolute top-2 right-2 z-10 flex items-center").children(
						h.div
							.class(
								"pointer-events-auto flex shrink-0 items-center gap-2 rounded-md border bg-surface-float px-1.5 py-1 backdrop-blur-sm",
							)
							.attr("data-streamdown", "code-block-actions")
							.children(
								codeAction(
									h,
									"code-block-download-button",
									"Download file",
									DOWNLOAD_PATH,
									actions.onDownload(code, language),
								),
								codeAction(
									h,
									"code-block-copy-button",
									"Copy Code",
									isCopied ? CHECK_PATH : COPY_PATH,
									actions.onCopy(code),
								),
								isCopied
									? h.output.attr("aria-live", "polite").class("sr-only").children("Copied")
									: null,
							),
					),
			h.div
				.class(
					"overflow-y-auto overflow-x-auto rounded-md border border-border bg-background p-4 text-sm",
				)
				.attrs({ "data-language": language, "data-streamdown": "code-block-body" })
				.attr("style", styleText({ maxHeight: "400px" }))
				.children(
					h.pre
						.class(
							"bg-[var(--sdm-bg,inherit)] dark:bg-[var(--shiki-dark-bg,var(--sdm-bg,inherit))]",
						)
						.attr("style", styleText({ "--sdm-bg": "transparent", "--sdm-fg": "inherit" }))
						.children(
							h.code.class("[counter-increment:line_0] [counter-reset:line]").children(
								Arr.map(Str.split("\n")(code), (line) =>
									h.span.class(LINE_CLASS).children(
										h.span
											.class(TOKEN_CLASS)
											.attr(
												"style",
												styleText({
													"--sdm-c": "inherit",
													"--sdm-tbg": "transparent",
												}),
											)
											.children(line),
									),
								),
							),
						),
				),
		)
}

const markdownLink = <M>(h: Html.H<M>, url: string, content: MdInline<M>) =>
	h.a
		.class("wrap-anywhere font-medium text-primary underline")
		.attrs({ "data-streamdown": "link", href: url, rel: "noopener noreferrer", target: "_blank" })
		.children(content)

const imageLabel = (url: string, alt: string): string => (Str.trim(alt) === "" ? url : alt)

const asSpan =
	<M>(h: Html.H<M>) =>
	(_node: unknown, content: MdInline<M>): MdChild<M> =>
		h.span(content)

const heading = <M>(h: Html.H<M>, level: Markdown.HeadingLevel, content: MdInline<M>) => {
	const attrs = { class: HEADING_CLASSES[level], "data-streamdown": `heading-${level}` }
	if (level === 1) return h.h1.attrs(attrs).children(content)
	if (level === 2) return h.h2.attrs(attrs).children(content)
	if (level === 3) return h.h3.attrs(attrs).children(content)
	if (level === 4) return h.h4.attrs(attrs).children(content)
	return level === 5 ? h.h5.attrs(attrs).children(content) : h.h6.attrs(attrs).children(content)
}

/** Streamdown's views, with the caller's overrides on top. */
export const streamdownViews = <M>(
	h: Html.H<M>,
	actions?: CodeActions<M>,
	overrides?: MdOverrides<M>,
): MdViews<M> => {
	const views: MdViews<M> = {
		...defaultMdViews(h),
		InlineCode: ({ value }) =>
			h.code
				.class("rounded-sm bg-muted px-1.5 py-0.5 font-mono text-sm")
				.attr("data-streamdown", "inline-code")
				.children(value),
		Strong: (_strong, content) =>
			h.span.class("font-semibold").attr("data-streamdown", "strong").children(content),
		// Link text is re-rendered with images as plain labels, at any nesting depth, so a linked
		// image never puts an anchor inside an anchor.
		Link: (link) =>
			markdownLink(
				h,
				link.url,
				viewBlocks(
					{ blocks: [{ _tag: "Paragraph", content: link.content }] },
					{
						...streamdownViews(h, actions, overrides),
						Paragraph: asSpan(h),
						Image: ({ url, alt }) => h.span(imageLabel(url, alt)),
					},
				),
			),
		// Model output and transcripts are untrusted: an image is a link the reader opens, never a fetch.
		Image: ({ url, alt }) => markdownLink(h, url, [imageLabel(url, alt)]),
		Heading: ({ level }, content) => heading(h, level, content),
		CodeBlock: ({ value, maybeLanguage }) =>
			plainCodeBlock(
				h,
				value,
				Option.getOrElse(maybeLanguage, () => ""),
				actions,
			),
		List: ({ isOrdered, maybeStartNumber }, items) =>
			isOrdered
				? h.ol
						.class("list-inside list-decimal whitespace-normal [li_&]:pl-6")
						.attrs({
							"data-streamdown": "ordered-list",
							start: Option.getOrUndefined(
								Option.map(
									Option.filter(maybeStartNumber, (start) => start !== 1),
									String,
								),
							),
						})
						.children(items)
				: h.ul
						.class("list-inside list-disc whitespace-normal [li_&]:pl-6")
						.attr("data-streamdown", "unordered-list")
						.children(items),
		// Streamdown unwraps an item's lone paragraph; its inline content sits in a span here.
		ListItem: (item, blocks) =>
			h.li
				.class("py-1 [&>p]:inline")
				.attr("data-streamdown", "list-item")
				.children(
					item.blocks.length === 1 && item.blocks[0]?._tag === "Paragraph"
						? viewBlocks(
								{ blocks: item.blocks },
								{ ...streamdownViews(h, actions, overrides), Paragraph: asSpan(h) },
							)
						: blocks,
				),
		Blockquote: (_quote, blocks) =>
			h.blockquote
				.class("my-4 border-foreground-faint border-l-4 pl-4 text-muted-foreground italic")
				.attr("data-streamdown", "blockquote")
				.children(blocks),
		ThematicBreak: () => h.hr.class("my-6 border-border").attr("data-streamdown", "horizontal-rule"),
		Table: (_table, headerRow, bodyRows) =>
			h.div
				.attr("data-streamdown", "table-wrapper")
				.children(
					h.table
						.class("w-full border-collapse border border-border")
						.attr("data-streamdown", "table")
						.children(
							h.thead
								.class("bg-surface-strong")
								.attr("data-streamdown", "table-header")
								.children(headerRow),
							h.tbody
								.class("divide-y divide-border")
								.attr("data-streamdown", "table-body")
								.children(bodyRows),
						),
				),
		TableRow: (_row, cells) =>
			h.tr.class("border-border").attr("data-streamdown", "table-row").children(cells),
		TableCell: (_cell, content, _alignment, isHeader) =>
			isHeader
				? h.th
						.class("whitespace-nowrap px-4 py-2 text-left font-semibold text-sm")
						.attr("data-streamdown", "table-header-cell")
						.children(content)
				: h.td.class("px-4 py-2 text-sm").attr("data-streamdown", "table-cell").children(content),
	}
	return overrides === undefined ? views : { ...views, ...overrides(views) }
}

/** The laid-out body; before the parse lands (or for a rejected text) its paragraphs as plain text. */
export const MessageResponse = <M>(
	h: Html.H<M>,
	document: Markdown.MarkdownDocument | null,
	text: string,
	className?: string,
	actions?: CodeActions<M>,
	overrides?: MdOverrides<M>,
): View.Content<M> =>
	h.div
		.class(cn(ROOT_CLASS, className))
		.children(
			document === null
				? Arr.map(paragraphs(text), (paragraph) => h.p(paragraph))
				: viewBlocks(document, streamdownViews(h, actions, overrides)),
		)
