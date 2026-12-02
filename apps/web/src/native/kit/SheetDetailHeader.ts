// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"
import { DialogDescription, DialogHeader, DialogTitle } from "@maple/views/kit/DialogView"
import { DetailEyebrow } from "./DetailHeader"

// A detail sheet's eyebrow kind, title, screen-reader description and meta row (Effect UI), as
// `page/kit/sheet-detail-header`.

type Content<M> = View.Content<M> | string

export type SheetDetailHeaderOptions<M> = Readonly<{
	/** The sheet Dialog's id: the title and description are its `aria-labelledby`/`describedby`. */
	dialogId: string
	/** The eyebrow: one kind, or segments joined by a quiet dot. */
	kind?: string | ReadonlyArray<Content<M> | null> | undefined
	title: ReadonlyArray<Content<M>>
	/** Shown beside the title, e.g. a status badge. */
	adornment?: View.Content<M> | null | undefined
	description: string
	meta?: ReadonlyArray<View.Content<M>> | undefined
	mono?: boolean | undefined
	className?: string | undefined
}>

export const SheetDetailHeader = <M>(h: Html.H<M>, options: SheetDetailHeaderOptions<M>) => {
	const isMono = options.mono ?? true
	const eyebrow =
		options.kind === undefined
			? null
			: DetailEyebrow(h, typeof options.kind === "string" ? [options.kind] : options.kind)
	return DialogHeader(h, "sheet", cn("gap-1.5 pr-14", options.className)).children(
		eyebrow,
		DialogTitle(
			h,
			"sheet",
			options.dialogId,
			cn("flex flex-wrap items-center gap-2 text-title leading-tight", isMono && "font-mono"),
		).children(
			h.span.class(cn("min-w-0", isMono ? "break-all" : "break-words")).children(options.title),
			options.adornment ?? null,
		),
		DialogDescription(h, "sheet", options.dialogId, "sr-only").children(options.description),
		options.meta !== undefined &&
			options.meta.length > 0 &&
			h.div.class("flex flex-wrap items-center gap-1.5").children(options.meta),
	)
}
