// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { Button } from "@maple/views/kit/Button"
import { CopyButton } from "@maple/views/kit/CopyButton"
import { Eyebrow } from "@maple/views/kit/Eyebrow"
import { Icon } from "@maple/views/kit/Icon"
import { HStack } from "@maple/views/kit/Stack"
import { Typography } from "@maple/views/kit/Typography"
import { HighlightedCode } from "@maple/views/kit/logs/HighlightedCode"
import type { Lang } from "@maple/views/lib/highlight"
import { Number as Num, Array as Arr, String as Str } from "effect"
import { REPLAY_BLOCK_CLASS } from "./replay-privacy"

// A code block (Effect UI), as `page/kit/code-block` for the options the setup guide uses:
// language eyebrow, copy button, highlighted or plain code. The copy button owns its status.

export type CodeBlockOptions<M = never> = Readonly<{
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
	/** Sent when the copy button wrote the clipboard (a page counts its copies). */
	onCopy?: M | undefined
	/** Controls in the header, before the copy button (a line count). */
	actions?: ReadonlyArray<View.Content<M>> | undefined
	/** The scrolling body's classes: a height cap for a long file. */
	bodyClassName?: string | undefined
	/** Holds a secret: session replay records the block as a placeholder. */
	secret?: boolean | undefined
	/** Makes the scrolling body a focusable region with this name, so the keyboard can scroll it. */
	scrollLabel?: string | undefined
	/** What the copy button copies when it differs from what shows (a masked key). */
	copyValue?: string | undefined
	/** A muted line under the code, not copied (a prompt's masked hand-off code). */
	maskedLine?: string | undefined
	/** A long file shows its first lines until opened; the caller holds `isOpen`. */
	fold?: Readonly<{ isOpen: boolean; lines: number; onToggle: M }> | undefined
}>

// Folding a file to save three lines or fewer only adds a click.
const FOLD_SLACK = 3

export const CodeBlock = <M>(h: Html.H<M>, options: CodeBlockOptions<M>) => {
	const { fold } = options
	const lines = Str.split("\n")(options.code)
	const isFoldable = fold !== undefined && lines.length > Num.sum(fold.lines, FOLD_SLACK)
	const shown = isFoldable && !fold.isOpen ? Arr.join(Arr.take(lines, fold.lines), "\n") : options.code
	const isWrapped =
		options.isPlain === true || (options.fileName === undefined && !Str.includes("\n")(options.code))
	const hasHeader =
		options.fileName !== undefined ||
		options.language !== undefined ||
		options.copyKey !== undefined ||
		options.actions !== undefined
	const code =
		options.isPlain === true
			? h.code.children(shown)
			: HighlightedCode(h, shown, options.lang ?? options.fileName ?? options.language ?? "")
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
						options.actions === undefined
							? null
							: HStack(h, { gap: "1", align: "center", className: "ml-auto" }).children(
									...options.actions,
								),
						options.copyKey === undefined
							? null
							: CopyButton(h, {
									key: options.copyKey,
									props: {
										value: options.copyValue ?? options.code,
										label: "Code",
										...(options.actions === undefined && { className: "ml-auto" }),
									},
									...(options.onCopy !== undefined && {
										onEmit: (event) =>
											event._tag === "Copied" ? options.onCopy : undefined,
									}),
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
						options.secret === true && REPLAY_BLOCK_CLASS,
						options.bodyClassName,
					),
				)
				.children(
					h.pre
						.class(cn("px-3 text-xs leading-relaxed", !isWrapped && "w-max min-w-full"))
						.children(isWrapped ? code.class("whitespace-pre-wrap wrap-break-word") : code),
					options.maskedLine !== undefined &&
						h.pre
							.class("px-3 text-xs leading-relaxed whitespace-pre-wrap text-muted-foreground")
							.children(options.maskedLine),
				),
			isFoldable
				? HStack(h, { align: "center", className: "border-t border-border px-1.5 py-1" }).children(
						Button(h, { variant: "ghost", size: "xs" }, [
							Icon(h, fold.isOpen ? "ChevronUpIcon" : "ChevronDownIcon", { size: 12 }),
							fold.isOpen ? "Show fewer lines" : `Show all ${lines.length} lines`,
						])
							.attr("aria-expanded", fold.isOpen ? "true" : "false")
							.on("click", fold.onToggle),
					)
				: null,
		)
}
