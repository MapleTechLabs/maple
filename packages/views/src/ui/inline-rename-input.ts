import { cn } from "@maple/ui/lib/utils"
import { pageTitleStyles } from "./page-layout.styles"
import type { Attribute, Html, HtmlBuilder } from "foldkit/html"

/** `InlineRenameInput`: the text input that stands in for a title while it is renamed, an underline with no box. */
export type InlineRenameInputOptions<M> = Readonly<{
	/** Draws the text in the page title's type, so the heading does not jump when it turns editable. */
	isPageTitle?: boolean
	className?: string
	attributes?: ReadonlyArray<Attribute<M>>
}>

export const INLINE_RENAME_BASE =
	"min-w-0 border-b border-border-strong bg-transparent outline-none placeholder:text-foreground-subtle focus-visible:border-ring"

export const inlineRenameInput = <M>(h: HtmlBuilder<M>, options: InlineRenameInputOptions<M>): Html =>
	h.input([
		...(options.attributes ?? []),
		h.Class(cn(options.isPageTitle === true && pageTitleStyles, INLINE_RENAME_BASE, options.className)),
		h.DataAttribute("slot", "inline-rename-input"),
	])
