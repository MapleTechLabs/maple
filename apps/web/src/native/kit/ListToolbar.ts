// Effect UI is a public preview: every API is experimental by design here.
// @effect-diagnostics experimentalApiUsage:off
import type { View } from "@effect/ui"
import type { Html } from "@effect/ui/html"
import { cn } from "@maple/ui/lib/utils"

// A list page's row of view tabs, then search, filters and the count readout (Effect UI), as
// `page/kit/list-toolbar`.

export type ListToolbarOptions<M> = Readonly<{
	/** View tabs or a scope picker, pinned left. */
	leading?: View.Content<M> | null | undefined
	/** Search, filters and the count readout, right-aligned and wrapping. */
	trailing?: ReadonlyArray<View.Content<M>> | undefined
	/** Inside a panel: a divided header row instead of a bare row above the list. */
	framed?: boolean | undefined
	className?: string | undefined
}>

export const ListToolbar = <M>(h: Html.H<M>, options: ListToolbarOptions<M>) =>
	h.div
		.attrs({
			"data-slot": "list-toolbar",
			class: cn(
				"flex flex-wrap items-center gap-2 gap-y-1.5",
				options.framed === true ? "border-b border-border-subtle px-2 py-1.5" : "pb-3",
				options.className,
			),
		})
		.children(
			options.leading ?? null,
			h.div
				.class("ml-auto flex min-w-0 flex-wrap items-center justify-end gap-2")
				.children(options.trailing ?? []),
		)

/** The readout at the toolbar's end (`12 issues`), as `page/kit/list-toolbar`'s `toolbarCount`. */
export const ToolbarCount = <M>(h: Html.H<M>) =>
	h.span.class("whitespace-nowrap text-xs text-muted-foreground tabular-nums")
