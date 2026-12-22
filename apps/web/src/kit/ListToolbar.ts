import type { View } from "effect/ui"
import type { Html } from "effect/ui/html"
import type { Tone } from "@maple/ui/lib/tone"
import { cn } from "@maple/ui/lib/utils"
import { StatusDot } from "@maple/views/kit/StatusDot"
import { titledByText } from "@maple/views/kit/Typography"

// A list page's toolbar (Effect UI): view tabs lead, search and filters trail. With no view tabs,
// search leads. The count readout ends the row.

export type ListToolbarOptions<M> = Readonly<{
	/** View tabs or a scope picker, pinned left. */
	leading?: View.Content<M> | null | undefined
	/** Search, filters and the count readout: at the row's end after `leading`, from its start alone. */
	trailing?: ReadonlyArray<View.Content<M>> | undefined
	/** Inside a panel: a divided header row instead of a bare row above the list. */
	framed?: boolean | undefined
	className?: string | undefined
}>

export const ListToolbar = <M>(h: Html.H<M>, options: ListToolbarOptions<M>) => {
	const leading = options.leading ?? null
	return h.div
		.attrs({
			"data-slot": "list-toolbar",
			class: cn(
				"flex flex-wrap items-center justify-between gap-2 gap-y-1.5",
				options.framed === true ? "border-b border-border-subtle px-2 py-1.5" : "pb-3",
				options.className,
			),
		})
		.children(
			leading,
			h.div
				.class(cn("flex min-w-0 flex-wrap items-center gap-2", leading === null && "grow"))
				.children(options.trailing ?? []),
		)
}

/** The readout at the toolbar's end (`12 issues`); text a phone has no room for cuts, titled in full. */
export const ToolbarCount = <M>(h: Html.H<M>) =>
	h.span
		.class("max-w-full min-w-0 truncate text-xs text-muted-foreground tabular-nums last:ml-auto")
		.forward(titledByText)

/** A figure in the readout: the value in the foreground, its label muted, an optional status dot. */
export const ToolbarStat = <M>(
	h: Html.H<M>,
	options: Readonly<{ value: string; label: string; dot?: Tone | undefined }>,
) =>
	h.span.class("flex items-center gap-1.5 whitespace-nowrap text-xs tabular-nums").children(
		options.dot === undefined ? null : StatusDot(h, { tone: options.dot }),
		// One inline run, so the value and label keep their space for screen readers.
		h.span.children(
			h.span.class("font-medium text-foreground").children(options.value),
			" ",
			h.span.class("text-muted-foreground").children(options.label),
		),
	)
