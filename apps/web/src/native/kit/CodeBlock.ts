// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { HighlightedCode } from "@maple/views/kit/logs/HighlightedCode"
import type { Lang } from "@maple/views/lib/highlight"
import { String as Str } from "effect"

// A code block (Effect UI), as `page/kit/code-block` for the options the setup guide uses:
// language eyebrow, copy button, highlighted or plain code. The copy button owns its status.

export type CodeBlockOptions = Readonly<{
	code: string
	language?: string | undefined
	/** A file name in the header (with a file icon) in place of the language eyebrow. */
	fileName?: string | undefined
	/** The language to highlight as, when the eyebrow is a label (`docker run`). */
	lang?: Lang | undefined
	className?: string | undefined
	/** Prose, not code (a prompt for a coding agent): shown as typed, without highlighting. */
	isPlain?: boolean | undefined
	/** The header's copy button, under this key among its siblings; without one the block is read-only. */
	copyKey?: string | undefined
	/** The scrolling body's classes: a height cap for a long file keeps the copy button in view. */
	bodyClassName?: string | undefined
	/** Makes the scrolling body a focusable region with this name, so the keyboard can scroll a long file. */
	scrollLabel?: string | undefined
}>

export const CodeBlock = <M>(h: Html.H<M>, options: CodeBlockOptions) => {
	const isWrapped =
		options.isPlain === true || (options.fileName === undefined && !Str.includes("\n")(options.code))
	const hasHeader =
		options.fileName !== undefined || options.language !== undefined || options.copyKey !== undefined
	const code =
		options.isPlain === true
			? h.code.children(options.code)
			: HighlightedCode(h, options.code, options.lang ?? options.fileName ?? options.language ?? "")
	return h.div
		.class(cn("relative overflow-clip rounded-md border border-border bg-muted", options.className))
		.children(
			hasHeader
				? HStack(h, {
						align: "center",
						justify: "between",
						className: "px-3 py-1.5 text-muted-foreground",
					}).children(
						options.fileName !== undefined
							? HStack(h, { gap: "1.5", align: "center", className: "min-w-0" }).children(
									Icon(h, "FileIcon", { size: 12, className: "shrink-0" }),
									Typography(h, {
										size: "xs",
										mono: true,
										tone: "foreground",
										truncate: true,
									}).children(options.fileName),
								)
							: options.language === undefined
								? null
								: Eyebrow(h, { variant: "mono" }, [options.language]),
						options.copyKey === undefined
							? null
							: CopyButton(h, {
									key: options.copyKey,
									props: { value: options.code, label: "Code", className: "ml-auto" },
								}),
					)
				: null,
			h.div
				.attrs(
					options.scrollLabel === undefined
						? {}
						: { tabindex: "0", role: "region", "aria-label": options.scrollLabel },
				)
				.class(
					cn(
						"overflow-x-auto bg-card py-3",
						options.scrollLabel !== undefined &&
							"outline-none focus-visible:ring-2 focus-visible:ring-inset focus-visible:ring-ring",
						options.bodyClassName,
					),
				)
				.children(
					h.pre
						.class(cn("px-3 text-xs leading-relaxed", !isWrapped && "w-max min-w-full"))
						.children(isWrapped ? code.class("whitespace-pre-wrap wrap-break-word") : code),
				),
		)
}
