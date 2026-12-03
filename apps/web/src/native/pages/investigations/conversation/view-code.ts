// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import { cn } from "@maple/ui/lib/utils"
import { COPY_PATH, DOWNLOAD_PATH, LINE_CLASS, StreamdownGlyph } from "../../../kit/MessageResponse"
import { type HighlightedCode, highlightKey } from "./code-highlight"
import { typographyClass } from "@maple/views/ui/typography.helpers"
import { Array as Arr, String as Str } from "effect"
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { styleText } from "@maple/views/kit/style-text"
import { IconButton } from "@maple/views/kit/IconButton"
import { HStack, VStack } from "@maple/views/kit/Stack"

// Streamdown's full code block, its lines coloured by `code-highlight.ts`.

export type CodeHost<M> = Readonly<{
	highlights: Readonly<Record<string, HighlightedCode>>
	onCopy: (code: string) => M
	onDownload: (code: string, language: string) => M
}>

const action = <M>(h: Html.H<M>, label: string, d: string, slot: string | null, onClick: M | null) =>
	IconButton(
		h,
		{
			label,
			size: "icon-xs",
			hasTooltip: false,
			className: typographyClass({
				tone: "muted",
				hoverTone: "foreground",
			}),
		},
		[StreamdownGlyph(h, d)],
	)
		.attrs({ "data-streamdown": !(slot === null) ? slot : undefined, title: label })
		.on("click", () => (!(onClick === null) ? onClick : undefined))

const actionsBar = <M>(h: Html.H<M>, slot: string, children: ReadonlyArray<View.Content<M>>) =>
	HStack(h, { align: "center", className: "pointer-events-none absolute top-2 right-2 z-10" }).children(
		HStack(h, {
			gap: "2",
			align: "center",
			className:
				"pointer-events-auto shrink-0 rounded-md border bg-surface-float px-1.5 py-1 backdrop-blur-sm",
		})
			.attr("data-streamdown", slot)
			.children(children),
	)

const codeLines = <M>(
	h: Html.H<M>,
	code: string,
	highlighted: HighlightedCode | null,
): ReadonlyArray<View.Content<M>> =>
	highlighted === null
		? Arr.map(Str.split("\n")(code), (line) =>
				h.span.class(LINE_CLASS).children(line === "" ? "\n" : line),
			)
		: Arr.map(highlighted.lines, (line) =>
				h.span
					.class(LINE_CLASS)
					.children(
						line.length === 0
							? ["\n"]
							: Arr.map(line, (token) =>
									h.span
										.attr("style", styleText({ color: `var(--sh-${token.slot})` }))
										.children(token.content),
								),
					),
			)

/** A fenced block: the language header, Download and Copy, numbered lines coloured. */
export const CodeBlock = <M>(h: Html.H<M>, host: CodeHost<M>, value: string, language: string) => {
	const code = Str.replace(/\n+$/, "")(value)
	const highlighted = host.highlights[highlightKey(language, value)] ?? null
	const languageClass = highlighted === null ? undefined : `language-${language}`
	return VStack(h, {
		gap: "2",
		className: "relative my-4 w-full rounded-md border border-border bg-sidebar p-2",
	})
		.attrs({ "data-language": language, "data-streamdown": "code-block", dir: "ltr" })
		.attr("style", styleText({ contentVisibility: "auto", containIntrinsicSize: "auto 200px" }))
		.children(
			HStack(h, { align: "center", className: "h-8 text-muted-foreground text-xs" })
				.attrs({ "data-language": language, "data-streamdown": "code-block-header" })
				.children(h.span.class("ml-1 font-mono lowercase").children(language)),
			actionsBar(h, "code-block-actions", [
				action(
					h,
					"Download file",
					DOWNLOAD_PATH,
					"code-block-download-button",
					host.onDownload(code, language),
				),
				action(h, "Copy Code", COPY_PATH, "code-block-copy-button", host.onCopy(code)),
			]),
			h.div
				.class(
					cn(
						languageClass,
						"overflow-y-auto overflow-x-auto rounded-md border border-border bg-background p-4 text-sm",
					),
				)
				.attrs({ "data-language": language, "data-streamdown": "code-block-body" })
				.attr("style", styleText({ maxHeight: "400px" }))
				.children(
					h.pre
						.class(cn(languageClass))
						.children(
							h.code
								.class("[counter-increment:line_0] [counter-reset:line]")
								.children(codeLines(h, code, highlighted)),
						),
				),
		)
}
